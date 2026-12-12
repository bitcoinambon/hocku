import { isAddress, isResourceId, ONYX_CHAIN, ONYX_RPC, type Deployment } from "./manifest.ts";
import type { Attempt, OperationProof } from "./transactions.ts";

type Fetch = typeof globalThis.fetch;
const INT64_MAX = 9_223_372_036_854_775_807n;

export function ugnot(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,18})$/.test(value)) throw new Error("Invalid ugnot amount.");
  const parsed = BigInt(value);
  if (parsed > INT64_MAX) throw new Error("Invalid ugnot amount.");
  return parsed;
}

export function formatGnot(value: string): string {
  const amount = ugnot(value);
  const fraction = (amount % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${amount / 1_000_000n}.${fraction} GNOT` : `${amount / 1_000_000n} GNOT`;
}

export function normalizeHash(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  if (/^[a-f0-9]{64}$/i.test(value)) return value.toUpperCase();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return;
  const bytes = atob(value);
  return Array.from(bytes, (byte) => byte.charCodeAt(0).toString(16).padStart(2, "0")).join("").toUpperCase();
}

export function validHeight(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
}

export type InvoiceStatus = "open" | "paid" | "canceled" | "expired" | "defaulted";

export interface InvoiceCredit {
  financed: boolean;
  advance: string;
  advanceBps: number;
  financedHeight: string;
  defaultedHeight: string;
}

export interface InvoicePayment {
  height: string;
  spendable: string;
  reserve: string;
  financed: boolean;
  advance: string;
  poolProceeds: string;
}

export interface InvoiceView {
  id: string;
  payee: string;
  asset: "ugnot";
  amount: string;
  reserveBps: number;
  status: InvoiceStatus;
  payment?: InvoicePayment;
  credit?: InvoiceCredit;
}

export interface CreditPool {
  operator: string;
  asset: "ugnot";
  totalShares: string;
  seniorAssets: string;
  cash: string;
  junior: string;
  receivables: string;
  realizedYield: string;
  realizedLoss: string;
  financedTotal: string;
  defaultedTotal: string;
  coverageBps: number;
  availableLiquidity: string;
}

export interface ReserveAccount {
  owner: string;
  asset: "ugnot";
  idleReserve: string;
  goalBalance: string;
  totalSwept: string;
  deployedBasis: string;
  positionVersion: string;
}

export interface ReserveQuote {
  status: "no_position" | "unavailable" | "available";
  height: string;
  netUgnot: string | null;
  eligible: string | null;
}

export interface ReserveSnapshot {
  account: ReserveAccount;
  quote: ReserveQuote;
  creditPool?: CreditPool;
  height: string;
  observedAt: number;
}

function positionVersion(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n;
}

function validZeroOrHeight(value: unknown): value is string {
  return value === "0" || validHeight(value);
}

function creditView(value: unknown): InvoiceCredit | undefined {
  if (value == null) return undefined; // Invoices from the pre-credit realm.
  if (typeof value !== "object") throw new Error("Invalid invoice credit.");
  const credit = value as Record<string, unknown>;
  if (typeof credit.financed !== "boolean" || typeof credit.advanceBps !== "number" ||
      !Number.isInteger(credit.advanceBps) || credit.advanceBps < 0 || credit.advanceBps > 9_000 ||
      typeof credit.advance !== "string" || typeof credit.financedHeight !== "string" ||
      typeof credit.defaultedHeight !== "string" ||
      !validZeroOrHeight(credit.financedHeight) || !validZeroOrHeight(credit.defaultedHeight)) {
    throw new Error("Invalid invoice credit.");
  }
  const advance = ugnot(credit.advance);
  if (!credit.financed) {
    if (advance !== 0n || credit.advanceBps !== 0 || credit.financedHeight !== "0" || credit.defaultedHeight !== "0") {
      throw new Error("Invalid invoice credit.");
    }
  } else if (advance === 0n || credit.advanceBps === 0 || !validHeight(credit.financedHeight)) {
    throw new Error("Invalid invoice credit.");
  }
  return {
    financed: credit.financed,
    advance: credit.advance,
    advanceBps: credit.advanceBps,
    financedHeight: credit.financedHeight,
    defaultedHeight: credit.defaultedHeight,
  };
}

function paymentView(value: unknown, amount: string, reserveBps: number, credit?: InvoiceCredit): InvoicePayment {
  if (!value || typeof value !== "object") throw new Error("Invalid payment receipt.");
  const payment = value as Record<string, unknown>;
  if (typeof payment.height !== "string" || !validHeight(payment.height) ||
      typeof payment.spendable !== "string" || typeof payment.reserve !== "string" ||
      typeof payment.financed !== "undefined" && typeof payment.financed !== "boolean" ||
      typeof payment.advance !== "undefined" && typeof payment.advance !== "string" ||
      typeof payment.poolProceeds !== "undefined" && typeof payment.poolProceeds !== "string") {
    throw new Error("Invalid payment receipt.");
  }
  const gross = ugnot(amount);
  const spendable = ugnot(payment.spendable);
  const reserve = ugnot(payment.reserve);
  if (reserve !== gross * BigInt(reserveBps) / 10_000n) throw new Error("Invalid payment receipt.");
  const financed = payment.financed === true;
  const advance = payment.advance ?? "0";
  const poolProceeds = payment.poolProceeds ?? "0";
  const advanceAmount = ugnot(advance);
  const proceeds = ugnot(poolProceeds);
  if (financed) {
    if (!credit?.financed || credit.advance !== advance || spendable !== 0n ||
        proceeds === 0n || advanceAmount > proceeds || proceeds + reserve !== gross) {
      throw new Error("Invalid financed payment receipt.");
    }
  } else if (credit?.financed || advanceAmount !== 0n || proceeds !== 0n || spendable + reserve !== gross) {
    throw new Error("Invalid payment receipt.");
  }
  return {
    height: payment.height,
    spendable: payment.spendable,
    reserve: payment.reserve,
    financed,
    advance,
    poolProceeds,
  };
}

function invoiceView(value: InvoiceView | null, expectedId?: string): InvoiceView {
  if (!value || !isResourceId(value.id) || (expectedId !== undefined && value.id !== expectedId) ||
      !isAddress(value.payee) || value.asset !== "ugnot" || ugnot(value.amount) === 0n ||
      !Number.isInteger(value.reserveBps) || value.reserveBps < 0 || value.reserveBps > 10_000 ||
      !["open", "paid", "canceled", "expired", "defaulted"].includes(value.status)) {
    throw new Error("Invalid invoice response.");
  }
  const credit = creditView(value.credit);
  const view: InvoiceView = { id: value.id, payee: value.payee, asset: value.asset, amount: value.amount,
    reserveBps: value.reserveBps, status: value.status };
  if (credit) view.credit = credit;
  if (value.status === "defaulted") {
    if (!credit?.financed || !validHeight(credit.defaultedHeight)) throw new Error("Invalid defaulted invoice.");
    return view;
  }
  if (value.status !== "paid") return view;
  view.payment = paymentView(value.payment, value.amount, value.reserveBps, credit);
  return view;
}

function creditPoolView(value: unknown): CreditPool {
  if (!value || typeof value !== "object") throw new Error("Invalid credit pool.");
  const pool = value as Record<string, unknown>;
  if (!isAddress(pool.operator) || pool.asset !== "ugnot" ||
      typeof pool.coverageBps !== "string" || !/^(0|[1-9]\d{0,4})$/.test(pool.coverageBps)) {
    throw new Error("Invalid credit pool.");
  }
  const amounts = ["totalShares", "seniorAssets", "cash", "junior", "receivables", "realizedYield",
    "realizedLoss", "financedTotal", "defaultedTotal", "availableLiquidity"] as const;
  for (const key of amounts) {
    if (typeof pool[key] !== "string") throw new Error("Invalid credit pool.");
    ugnot(pool[key]);
  }
  const cash = ugnot(pool.cash);
  const junior = ugnot(pool.junior);
  const receivables = ugnot(pool.receivables);
  const seniorCash = cash - junior;
  if (seniorCash < 0n || ugnot(pool.availableLiquidity) !== seniorCash ||
      ugnot(pool.seniorAssets) !== seniorCash + receivables) {
    throw new Error("Invalid credit pool accounting.");
  }
  const coverage = Number(pool.coverageBps);
  const expectedCoverage = receivables === 0n || junior >= receivables
    ? 10_000 : Number(junior * 10_000n / receivables);
  if (coverage !== expectedCoverage) throw new Error("Invalid credit coverage.");
  return {
    operator: pool.operator,
    asset: "ugnot",
    totalShares: pool.totalShares as string,
    seniorAssets: pool.seniorAssets as string,
    cash: pool.cash as string,
    junior: pool.junior as string,
    receivables: pool.receivables as string,
    realizedYield: pool.realizedYield as string,
    realizedLoss: pool.realizedLoss as string,
    financedTotal: pool.financedTotal as string,
    defaultedTotal: pool.defaultedTotal as string,
    coverageBps: coverage,
    availableLiquidity: pool.availableLiquidity as string,
  };
}

export class OnyxRpc {
  private readonly request: Fetch;

  constructor(request: Fetch = globalThis.fetch.bind(globalThis)) {
    this.request = request;
  }

  private async get(endpoint: string, parameters: Record<string, string> = {}) {
    const url = new URL(endpoint, ONYX_RPC + "/");
    url.search = new URLSearchParams(parameters).toString();
    const signal = AbortSignal.timeout(8_000);
    try {
      const response = await this.request(url, { signal, cache: "no-store" });
      if (!response.ok) throw new Error("Onyx RPC is unavailable.");
      const payload = await response.json();
      if (!payload.result || payload.error) throw new Error("Onyx RPC could not complete the request.");
      return payload.result;
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        throw new Error("Onyx RPC did not respond in time. Check the transaction status.");
      }
      throw error;
    }
  }

  async height(): Promise<string> {
    const status = await this.get("status");
    const height = status.sync_info?.latest_block_height;
    if (status.node_info?.network !== ONYX_CHAIN || status.sync_info?.catching_up !== false || !validHeight(height)) {
      throw new Error("Onyx RPC returned an unexpected network or state.");
    }
    return height;
  }

  private async evalJSON(deployment: Deployment, expression: string): Promise<unknown> {
    const input = new TextEncoder().encode(`${deployment.realmPath}.${expression}`);
    const data = "0x" + Array.from(input, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const result = await this.get("abci_query", { path: '"vm/qeval"', data });
    const base = result.response?.ResponseBase;
    if (base?.Error !== null || typeof base.Data !== "string") throw new Error("Realm read is unavailable.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(base.Data), (c) => c.charCodeAt(0)));
    // qeval renders a Gno string as ("<escaped value>" string).
    const encoded = /^\(("(?:[^"\\]|\\.)*") string\)\s*$/.exec(text)?.[1];
    if (!encoded) throw new Error("Realm returned an unexpected value.");
    return JSON.parse(JSON.parse(encoded));
  }

  async verifyDeployment(deployment: Deployment): Promise<string> {
    if (deployment.chainId !== ONYX_CHAIN || deployment.rpcUrl !== ONYX_RPC || deployment.asset !== "ugnot" ||
        !/^gno\.land\/r\/[a-z0-9_]+(?:\/[a-z0-9_]+)+$/.test(deployment.realmPath) ||
        !isAddress(deployment.realmAddress)) throw new Error("Invalid deployment configuration.");
    await this.height();
    const identity = await this.evalJSON(deployment, "DeploymentIdentityJSON()") as Record<string, unknown> | null;
    if (identity?.address !== deployment.realmAddress || identity.revision !== deployment.revision ||
        identity.strategyId !== deployment.strategyId || identity.strategyMode !== deployment.strategyMode ||
        identity.asset !== deployment.asset ||
        (deployment.creditOperator !== undefined && identity.creditOperator !== deployment.creditOperator)) {
      throw new Error("The deployed realm does not match its manifest.");
    }
    return this.height();
  }

  async readInvoice(deployment: Deployment, id: string): Promise<InvoiceView | null> {
    if (!isResourceId(id)) throw new Error("Invalid invoice link.");
    await this.verifyDeployment(deployment);
    const value = await this.evalJSON(deployment, `GetInvoiceJSON(${JSON.stringify(id)})`) as InvoiceView | null;
    return value === null ? null : invoiceView(value, id);
  }

  async readOwnerInvoices(deployment: Deployment, owner: string, offset: number, limit: number): Promise<InvoiceView[]> {
    if (!isAddress(owner) || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid invoice page.");
    await this.verifyDeployment(deployment);
    const value = await this.evalJSON(deployment, `ListInvoicesJSON(address(${JSON.stringify(owner)}),${offset},${limit})`);
    if (!Array.isArray(value) || value.length > limit) throw new Error("Invalid invoice page.");
    return value.map((item) => {
      const invoice = invoiceView(item);
      if (invoice.payee !== owner) throw new Error("Invoice page belongs to another account.");
      return invoice;
    });
  }

  async readReserve(deployment: Deployment, owner: string): Promise<ReserveSnapshot> {
    if (!isAddress(owner)) throw new Error("Invalid owner.");
    await this.verifyDeployment(deployment);
    const address = `address(${JSON.stringify(owner)})`;
    const account = await this.evalJSON(deployment, `GetAccountJSON(${address})`) as ReserveAccount | null;
    if (!account || account.owner !== owner || account.asset !== "ugnot" || !positionVersion(account.positionVersion)) {
      throw new Error("Invalid reserve account.");
    }
    const basis = ugnot(account.deployedBasis);
    ugnot(account.idleReserve); ugnot(account.goalBalance); ugnot(account.totalSwept);
    if ((basis === 0n) !== (account.positionVersion === "0")) throw new Error("Invalid reserve position.");

    const height = await this.height();
    let quote: ReserveQuote = { status: account.positionVersion === "0" ? "no_position" : "unavailable",
      height, netUgnot: null, eligible: null };
    if (account.positionVersion !== "0") {
      try {
        const result = await this.evalJSON(deployment, `QuoteSweepJSON(${address})`) as
          (ReserveQuote & { asset: string; basis: string; version: string }) | null;
        if (result?.status === "available" && result.asset === "ugnot" && validHeight(result.height) &&
            result.basis === account.deployedBasis && result.version === account.positionVersion) {
          const net = ugnot(result.netUgnot);
          if (ugnot(result.eligible) === (net > basis ? net - basis : 0n)) {
            quote = { status: "available", height: result.height, netUgnot: result.netUgnot, eligible: result.eligible };
          }
        }
      } catch { /* Cash and the owned position are independent of the quote. */ }
    }
    let creditPool: CreditPool | undefined;
    if (deployment.strategyMode === "hocku-credit") {
      creditPool = await this.creditPoolValue(deployment);
    }
    return { account, quote, creditPool, height, observedAt: Date.now() };
  }

  async readCreditPool(deployment: Deployment): Promise<CreditPool> {
    await this.verifyDeployment(deployment);
    return this.creditPoolValue(deployment);
  }

  private async creditPoolValue(deployment: Deployment): Promise<CreditPool> {
    return creditPoolView(await this.evalJSON(deployment, "GetCreditPoolJSON()"));
  }

  async createdInvoice(deployment: Deployment, attempt: Attempt): Promise<InvoiceView | null> {
    if (attempt.status !== "confirmed" || !validHeight(attempt.height) || !attempt.hash) return null;
    const events = await this.findCommittedEvents(attempt.height, deployment, (events) =>
      matchesOperationEvent(events, attempt, deployment) && events.some((event) =>
        event.kind === "InvoiceCreated" && event.fields.get("payee") === attempt.owner),
    );
    if (!events || events.hash !== attempt.hash) return null;
    const created = events.events.filter((event) => event.kind === "InvoiceCreated" && event.fields.get("payee") === attempt.owner);
    const id = created.length === 1 ? created[0].fields.get("invoice_id") : undefined;
    if (!isResourceId(id)) return null;
    const invoice = await this.readInvoice(deployment, id);
    return invoice?.payee === attempt.owner ? invoice : null;
  }

  async readPublicReceipt(deployment: Deployment, id: string): Promise<{ invoice: InvoiceView; hash: string } | null> {
    const invoice = await this.readInvoice(deployment, id);
    const payment = invoice?.payment;
    if (!invoice || !payment) return null;
    const expected: Record<string, string> = {
      invoice_id: id, payee: invoice.payee, asset: invoice.asset, amount: invoice.amount,
      spendable: payment.spendable, reserve: payment.reserve,
    };
    if (payment.financed) {
      expected.financed = "true";
      expected.advance = payment.advance;
      expected.pool_proceeds = payment.poolProceeds;
    }
    const matched = await this.findCommittedEvents(payment.height, deployment, (events) =>
      events.some((event) => event.kind === "InvoicePaid" && attributesMatch(event, expected)),
    );
    return matched ? { invoice, hash: matched.hash } : null;
  }

  async readOperationProof(attempt: Attempt, deployment: Deployment): Promise<OperationProof | undefined> {
    if (!isAddress(attempt.owner) || !/^hocku:[0-9a-f-]{36}$/.test(attempt.memo)) {
      throw new Error("Invalid operation identifier.");
    }
    // The realm records the committed height even when the wallet loses its
    // reply or supplies a stale height. Attribute the operation there.
    const height = await this.evalJSON(deployment,
      `GetOperationHeightJSON(address(${JSON.stringify(attempt.owner)}),${JSON.stringify(attempt.memo)})`);
    if (height === null) return;
    if (!validHeight(height)) throw new Error("Invalid operation receipt height.");
    const match = await this.findCommittedEvents(height, deployment, (events) =>
      matchesOperationEvent(events, attempt, deployment) &&
      (!reserveReceiptFields.has(attempt.method) || reserveReceiptAmount(events, attempt) !== undefined));
    if (match) return {
        deploymentKey: deployment.key, chainId: deployment.chainId, realmPath: deployment.realmPath,
        revision: deployment.revision, method: attempt.method, owner: attempt.owner,
        resourceId: attempt.resourceId, memo: attempt.memo, height, hash: match.hash,
        receiptAmount: reserveReceiptAmount(match.events, attempt),
    };
  }

  private async findCommittedEvents(height: string, deployment: Deployment, matches: (events: RealmEvent[]) => boolean) {
    const block = await this.blockExecutions(height);
    if (!block) return;
    let match: { hash: string; events: RealmEvent[] } | undefined;
    for (const [index, delivery] of block.deliveries.entries()) {
      if (executionSuccess(delivery) !== true) continue;
      const events = realmEvents(delivery.ResponseBase?.Events, deployment.realmPath);
      if (!matches(events)) continue;
      if (match) throw new Error("Ambiguous operation receipt.");
      match = { hash: await hashTransaction(block.transactions[index]), events };
    }
    return match;
  }

  async execution(hash: string, height?: string): Promise<{ height: string; success: boolean } | undefined> {
    if (!/^[A-F0-9]{64}$/.test(hash)) throw new Error("Invalid transaction hash.");
    await this.height();
    const indexed = await this.get("tx", { hash: `0x${hash}` }).catch(() => undefined);
    if (normalizeHash(indexed?.hash) === hash && validHeight(indexed.height)) {
      const success = executionSuccess(indexed.tx_result ?? indexed.TxResult);
      if (success !== undefined) return { height: indexed.height, success };
    }
    if (!validHeight(height)) return;
    // Onyx's public RPC may have indexing disabled. Use block order to match
    // the exact hash to its DeliverTx result.
    const block = await this.blockExecutions(height);
    if (!block) return;
    for (const [index, transaction] of block.transactions.entries()) {
      if (await hashTransaction(transaction) !== hash) continue;
      const success = executionSuccess(block.deliveries[index]);
      if (success !== undefined) return { height, success };
    }
  }

  private async blockExecutions(height: string): Promise<{
    transactions: string[];
    deliveries: { ResponseBase?: { Events?: unknown } }[];
  } | undefined> {
    const [block, results] = await Promise.all([this.get("block", { height }), this.get("block_results", { height })]);
    const transactions = block.block?.data?.txs;
    const deliveries = results.results?.deliver_tx ?? results.txs_results;
    if (block.block?.header?.height !== height || results.height !== height ||
        !Array.isArray(transactions) || !Array.isArray(deliveries) || transactions.length !== deliveries.length) return;
    return { transactions, deliveries };
  }
}

async function hashTransaction(transaction: string): Promise<string> {
  const bytes = Uint8Array.from(atob(transaction), (char) => char.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

interface RealmEvent { kind: string; fields: Map<string, string> }

function realmEvents(events: unknown, path: string): RealmEvent[] {
  if (!Array.isArray(events)) return [];
  return events.flatMap((event) => {
    if (event?.pkg_path !== path || typeof event.type !== "string" || !Array.isArray(event.attrs)) return [];
    const fields = new Map<string, string>();
    for (const attribute of event.attrs) {
      if (typeof attribute?.key !== "string" || typeof attribute.value !== "string" || fields.has(attribute.key)) return [];
      fields.set(attribute.key, attribute.value);
    }
    return [{ kind: event.type, fields }];
  });
}

function attributesMatch(event: RealmEvent, expected: Record<string, string>) {
  return Object.entries(expected).every(([key, value]) => event.fields.get(key) === value);
}

function matchesOperationEvent(events: RealmEvent[], attempt: Attempt, deployment: Deployment): boolean {
  return attempt.realmPath === deployment.realmPath && events.some((event) => event.kind === "HockuOperation" &&
    attributesMatch(event, { request_id: attempt.memo, caller: attempt.owner, method: attempt.method, resource_id: attempt.resourceId }));
}

const reserveReceiptFields = new Map([
  ["DeployReserve", ["ReserveDeployed", "basis"]],
  ["SweepEarnings", ["EarningsSwept", "received"]],
  ["ExitStrategy", ["StrategyExited", "received"]],
  ["WithdrawIdle", ["IdleWithdrawn", "amount"]],
  ["WithdrawGoal", ["GoalWithdrawn", "amount"]],
]);

function reserveReceiptAmount(events: RealmEvent[], attempt: Attempt): string | undefined {
  const fields = reserveReceiptFields.get(attempt.method);
  if (!fields) return;
  const [kind, field] = fields;
  const matches = events.filter((event) => event.kind === kind &&
    attributesMatch(event, { owner: attempt.owner, asset: "ugnot" }));
  if (matches.length !== 1 || events.filter((event) => event.kind === "HockuOperation").length !== 1) return;
  const amount = matches[0].fields.get(field);
  try {
    if (ugnot(amount) > 0n || attempt.method === "ExitStrategy") return amount;
  } catch { /* Invalid event data cannot produce a receipt. */ }
}

function executionSuccess(delivery: unknown): boolean | undefined {
  if (!delivery || typeof delivery !== "object") return;
  const result = delivery as Record<string, unknown>;
  const base = result.ResponseBase ?? result.response_base;
  if (base && typeof base === "object" && Object.hasOwn(base, "Error")) {
    return (base as { Error: unknown }).Error === null;
  }
  if (Object.hasOwn(result, "Error")) return result.Error === null;
  if (typeof result.code === "number" || typeof result.code === "string" && /^\d+$/.test(result.code)) {
    return Number(result.code) === 0;
  }
}
