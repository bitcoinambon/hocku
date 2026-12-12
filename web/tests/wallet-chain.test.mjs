import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { explorerTransaction, resolveDeployment, ONYX_CHAIN, ONYX_RPC } from "../src/chain/manifest.ts";
import { formatGnot, OnyxRpc, ugnot } from "../src/chain/rpc.ts";
import { Transactions } from "../src/chain/transactions.ts";
import { connectWallet, prepareCall, readWallet } from "../src/wallet/adena.ts";

const alice = `g1${"a".repeat(38)}`;
const bob = `g1${"c".repeat(38)}`;
const identity = { address: alice, chainId: ONYX_CHAIN, rpcUrl: ONYX_RPC };
const deployment = Object.freeze({
  key: "fixture", chainId: ONYX_CHAIN, rpcUrl: ONYX_RPC,
  realmPath: "gno.land/r/demo/hocku", realmAddress: bob, asset: "ugnot",
  strategyId: "fixture", strategyMode: "external", revision: "fixture-revision",
  explorerTxTemplate: "https://explorer.example/tx/{hash}",
});
const invoice = { id: "demo-001", payee: bob, asset: "ugnot", amount: "100000000", reserveBps: 2000, status: "open" };
const action = { deploymentKey: deployment.key, owner: alice, method: "PayInvoice", resourceId: invoice.id };
const call = { args: [invoice.id], attachedUgnot: invoice.amount };
const hash = "A".repeat(64);

function wallet(active = identity, reply = { code: 0, data: { hash, height: "21" } }) {
  const requests = [];
  return {
    requests,
    AddEstablish: async () => ({ code: 4001, type: "ALREADY_CONNECTED" }),
    GetAccount: async () => ({ code: 0, data: active }),
    GetNetwork: async () => ({ code: 0, data: active }),
    DoContract: async (request) => { requests.push(request); return reply; },
  };
}

function mockRpc({ chain = ONYX_CHAIN, address = bob, currentInvoice = invoice } = {}) {
  return new OnyxRpc(async (url) => {
    if (url.pathname === "/status") return Response.json({ result: {
      node_info: { network: chain }, sync_info: { latest_block_height: "20", catching_up: false },
    } });
    const query = Buffer.from(url.searchParams.get("data").slice(2), "hex").toString();
    const value = query.endsWith("DeploymentIdentityJSON()")
      ? { ...deployment, address } : currentInvoice;
    return Response.json({ result: { response: { ResponseBase: { Error: null,
      Data: Buffer.from(`(${JSON.stringify(JSON.stringify(value))} string)\n`).toString("base64"),
    } } } });
  });
}

test("untrusted route keys cannot select a deployment and reads verify chain and realm independently of a wallet", async () => {
  for (const key of ["onyx-1", "__proto__", deployment.realmPath, "https://attacker.example"]) assert.equal(resolveDeployment(key), undefined);
  assert.equal(resolveDeployment("onyx")?.strategyMode, "unconfigured");
  assert.deepEqual(await mockRpc().readInvoice(deployment, invoice.id), invoice);
  await assert.rejects(mockRpc({ chain: "gnoland-1" }).readInvoice(deployment, invoice.id), /unexpected network/);
  await assert.rejects(mockRpc({ address: alice }).readInvoice(deployment, invoice.id), /manifest/);
  await assert.rejects(mockRpc().readInvoice(deployment, '"); Malicious()'), /Invalid invoice/);
  await assert.rejects(new OnyxRpc(async () => { throw new Error("offline"); }).readInvoice(deployment, invoice.id), /offline/);
  await assert.rejects(new OnyxRpc(async () => { throw new DOMException("signal timed out", "TimeoutError"); }).height(),
    /Onyx RPC did not respond in time/);
  assert.equal(explorerTransaction(deployment, hash), `https://explorer.example/tx/${hash}`);
  assert.throws(() => explorerTransaction({ ...deployment, explorerTxTemplate: "javascript:{hash}" }, hash));
});

test("ugnot stays exact beyond JS integer precision", () => {
  assert.equal(ugnot("9223372036854775807"), 9223372036854775807n);
  assert.equal(formatGnot("100000001"), "100.000001 GNOT");
  for (const amount of [1, "-1", "01", "0.1", "9223372036854775808"]) assert.throws(() => ugnot(amount));
});

test("Adena reconnects and signs only for the current account on the pinned network", async () => {
  const extension = wallet();
  await connectWallet(extension);
  assert.deepEqual(await readWallet(extension), identity);
  const intent = { ...call, method: action.method, memo: "hocku:test" };
  const officialWithPort = wallet({ ...identity, rpcUrl: "https://rpc.onyx.testnets.gno.land:443/" });
  await (await prepareCall(officialWithPort, identity, deployment, intent, () => true))();
  assert.equal(officialWithPort.requests.length, 1);
  const adenaIdentity = { ...identity, rpcUrl: "https://onyx.rpc.onbloc.xyz" };
  const adenaDefault = wallet(adenaIdentity);
  await (await prepareCall(adenaDefault, adenaIdentity, deployment, intent, () => true))();
  assert.equal(adenaDefault.requests.length, 1);
  for (const changed of [{ ...identity, address: bob }, { ...identity, chainId: "gnoland-1" }, { ...identity, rpcUrl: "https://other.example" }]) {
    const other = wallet(changed);
    await assert.rejects(prepareCall(other, identity, deployment, intent, () => true), /changed/);
    assert.equal(other.requests.length, 0);
  }
  let current = true;
  const stale = await prepareCall(extension, identity, deployment, intent, () => current);
  current = false;
  assert.throws(stale, /changed/);
  assert.equal(extension.requests.length, 0);
  await (await prepareCall(extension, identity, deployment, intent, () => true))();
  assert.deepEqual(extension.requests, [{ memo: "hocku:test", messages: [{ type: "/vm.m_call", value: {
    caller: alice, send: "100000000ugnot", pkg_path: deployment.realmPath, func: "PayInvoice", args: [invoice.id],
  } }] }]);
});

function transactionHarness() {
  const records = new Map();
  const storage = { getItem: (key) => records.get(key) ?? null, setItem: (key, value) => records.set(key, value),
    removeItem: (key) => records.delete(key) };
  const rpc = { verifyDeployment: async () => "20", execution: async () => undefined };
  const make = () => new Transactions(storage, rpc, (_key, work) => work(),
    (key) => key === deployment.key ? deployment : undefined);
  return { make, rpc, records };
}

function proof(attempt, overrides = {}) {
  return { ...attempt, hash, height: "21", ...overrides };
}

test("wallet response stays pending; reload and reconciliation require matching operation and execution", async () => {
  const { make, rpc, records } = transactionHarness();
  const extension = wallet();
  const seen = [];
  const attempt = await make().submit(action, call, extension, identity, () => true, (next) => {
    assert.equal(JSON.parse([...records.values()][0]).status, next.status);
    seen.push(next.status);
  });
  assert.deepEqual(seen, ["signing", "pending"]);
  assert.deepEqual(extension.requests[0].messages[0].value.args, [invoice.id, attempt.memo]);
  assert.equal(make().restore(action).memo, attempt.memo);
  assert.equal(make().restore({ ...action, owner: bob }), undefined);
  assert.equal(make().restore({ ...action, deploymentKey: "other" }), undefined);
  await assert.rejects(make().submit(action, call, extension, identity, () => true), /previous transaction/);
  assert.equal((await make().reconcile(action, async () => undefined)).status, "pending");
  rpc.execution = async () => ({ height: "21", success: true });
  assert.equal((await make().reconcile(action, async (prior) => proof(prior, { owner: bob }))).status, "unknown");
  assert.equal((await make().reconcile(action, async (prior) => proof(prior))).status, "confirmed");
  assert.equal(make().restore(action).status, "pending");
  assert.equal(extension.requests.length, 1);
});

test("rejection and preflight failure are distinguishable from unknown broadcast", async () => {
  const { make, rpc } = transactionHarness();
  const declined = wallet(identity, { code: 4000, type: "TRANSACTION_REJECTED" });
  assert.equal((await make().submit(action, call, declined, identity, () => true)).status, "rejected");
  const lost = wallet();
  lost.DoContract = async () => { throw new Error("Adena response lost"); };
  assert.equal((await make().submit(action, call, lost, identity, () => true)).status, "unknown");
  assert.equal(make().restore(action).hash, undefined);
  await assert.rejects(make().submit(action, call, declined, identity, () => true), /previous transaction/);
  rpc.execution = async () => ({ height: "21", success: true });
  assert.equal((await make().reconcile(action, async (prior) => proof(prior))).status, "confirmed");
  await assert.rejects(make().submit({ ...action, deploymentKey: "invalid" }, call, declined, identity, () => true), /trusted deployment/);
  assert.equal(declined.requests.length, 1);
});

test("a lost sweep remains bound to its original version, even after unrelated balance changes", async () => {
  const { make, rpc, records } = transactionHarness();
  const sweep = { ...action, method: "SweepEarnings", resourceId: "1" };
  const next = { ...sweep, resourceId: "2" };
  const draft = { args: ["1000000", "1000000", "1", "30"], attachedUgnot: "0" };
  const extension = wallet(identity, { code: 4001 });
  const attempt = await make().submit({ ...sweep, contact: "test@example.invalid",
    description: "fixture-only description", privateKey: "fixture-only secret" }, draft, extension, identity, () => true);
  assert.equal(attempt.status, "unknown");
  assert.equal(make().restorePrevious(next).memo, attempt.memo);
  await assert.rejects(make().submit(next, draft, extension, identity, () => true), /previous transaction/);
  rpc.execution = async () => ({ height: "21", success: true });
  for (const stale of [{ resourceId: "2" }, { memo: "hocku:other" }, { chainId: "dev" },
    { realmPath: "gno.land/r/other/hocku" }]) {
    assert.equal((await make().reconcile(sweep, async (prior) => proof(prior, stale))).status, "unknown");
  }
  const confirmed = await make().reconcile(sweep, async (prior) => proof(prior, { receiptAmount: "1000000" }));
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.receiptAmount, "1000000");
  assert.equal(make().restorePrevious(next).receiptAmount, undefined);
  assert.doesNotMatch([...records.values()].join(" "), /receiptAmount|contact|description|password|privateKey/);
  assert.equal(extension.requests.length, 1);
});

test("when indexing is off, RPC verifies the exact hash and its ordered delivery result", async () => {
  const bytes = Buffer.from("serialized transaction");
  const expectedHash = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  const rpc = new OnyxRpc(async (url) => {
    const fixtures = {
      "/status": { result: { node_info: { network: ONYX_CHAIN }, sync_info: { latest_block_height: "21", catching_up: false } } },
      "/tx": { error: { message: "indexing is disabled" } },
      "/block": { result: { block: { header: { height: "21" }, data: { txs: [bytes.toString("base64")] } } } },
      "/block_results": { result: { height: "21", results: { deliver_tx: [{ ResponseBase: { Error: null } }] } } },
    };
    return Response.json(fixtures[url.pathname]);
  });
  assert.deepEqual(await rpc.execution(expectedHash, "21"), { height: "21", success: true });
  assert.equal(await rpc.execution(hash, "21"), undefined);
});

test("a lost hash can be recovered from a receipt height and a unique committed realm event", async () => {
  const bytes = Buffer.from("Hocku signed transaction fixture");
  const expectedHash = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  const memo = "hocku:12345678-1234-1234-1234-123456789012";
  const attempt = { ...action, chainId: ONYX_CHAIN, realmPath: deployment.realmPath, revision: deployment.revision,
    memo, status: "unknown", submittedAfterHeight: "20", submittedAt: Date.now() };
  const event = { pkg_path: deployment.realmPath, type: "HockuOperation",
    attrs: Object.entries({ request_id: memo, caller: alice, method: "PayInvoice", resource_id: invoice.id })
      .map(([key, value]) => ({ key, value })),
  };
  const events = [event];
  const rpc = new OnyxRpc(async (url) => {
    if (url.pathname === "/abci_query") {
      const expression = Buffer.from(url.searchParams.get("data").slice(2), "hex").toString();
      assert.equal(expression, `${deployment.realmPath}.GetOperationHeightJSON(address("${alice}"),"${memo}")`);
    }
    const fixtures = {
      "/abci_query": { result: { response: { ResponseBase: { Error: null, Data: Buffer.from('("\\"21\\"" string)').toString("base64") } } } },
      "/block": { result: { block: { header: { height: "21" }, data: { txs: [bytes.toString("base64")] } } } },
      "/block_results": { result: { height: "21", results: { deliver_tx: [{ ResponseBase: { Error: null, Events: events } }] } } },
    };
    return Response.json(fixtures[url.pathname]);
  });
  const matched = await rpc.readOperationProof(attempt, deployment);
  assert.equal(matched.hash, expectedHash);
  assert.equal(matched.owner, alice);
  assert.deepEqual(await rpc.readOperationProof({ ...attempt, hash: expectedHash, height: "20" }, deployment), matched);
  event.pkg_path = "gno.land/r/other/hocku";
  assert.equal(await rpc.readOperationProof(attempt, deployment), undefined);
  event.pkg_path = deployment.realmPath;
  event.attrs.find(({ key }) => key === "method").value = "WithdrawGoal";
  event.attrs.find(({ key }) => key === "resource_id").value = "goal";
  const withdrawal = { ...attempt, method: "WithdrawGoal", resourceId: "goal" };
  const receipt = { pkg_path: deployment.realmPath, type: "GoalWithdrawn",
    attrs: [{ key: "owner", value: bob }, { key: "asset", value: "ugnot" }, { key: "amount", value: "999999" }] };
  events.push(receipt);
  assert.equal(await rpc.readOperationProof(withdrawal, deployment), undefined);
  receipt.attrs[0].value = alice;
  assert.equal((await rpc.readOperationProof(withdrawal, deployment)).receiptAmount, "999999");
  events.push(receipt);
  assert.equal(await rpc.readOperationProof(withdrawal, deployment), undefined);
});
