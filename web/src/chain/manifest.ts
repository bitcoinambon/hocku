export const ONYX_CHAIN = "onyx-1";
export const ONYX_RPC = "https://onyx.rpc.onbloc.xyz";

export interface Deployment {
  readonly key: string;
  readonly chainId: typeof ONYX_CHAIN;
  readonly rpcUrl: typeof ONYX_RPC;
  readonly realmPath: string;
  readonly realmAddress: string;
  readonly asset: "ugnot";
  readonly strategyId: string;
  readonly strategyMode: "external" | "simulation" | "hocku-credit" | "unconfigured";
  readonly creditOperator?: string;
  readonly revision: string;
  readonly explorerTxTemplate: string;
}

// Populate from a reviewed release. Never take deployment metadata from a URL,
// browser storage, or an extension response.
const reserveTest = import.meta.env?.DEV && import.meta.env.MODE === "reserve-test";
const deployments: readonly Deployment[] = import.meta.env?.DEV && (import.meta.env.MODE === "invoice-test" || reserveTest) &&
  isAddress(import.meta.env.VITE_INVOICE_TEST_REALM_ADDRESS) ? [{
  key: reserveTest ? "reserve-test" : "invoice-test",
  chainId: ONYX_CHAIN,
  rpcUrl: ONYX_RPC,
  realmPath: "gno.land/r/demo/hocku",
  realmAddress: import.meta.env.VITE_INVOICE_TEST_REALM_ADDRESS,
  asset: "ugnot",
  strategyId: reserveTest ? "local-strategy-test" : "unconfigured",
  strategyMode: reserveTest ? "external" : "unconfigured",
  revision: "local-development",
  explorerTxTemplate: "https://explorer.example/tx/{hash}",
}] : [{
  key: "onyx",
  chainId: ONYX_CHAIN,
  rpcUrl: ONYX_RPC,
  realmPath: "gno.land/r/g1ephear6dy5qel6pvse67fv25tnvxfv390su0zj/hocku",
  realmAddress: "g1wxgkxkmn7dwevcmt3ms4ns2q3ymr5mhzrdmse7",
  asset: "ugnot",
  strategyId: "unconfigured",
  strategyMode: "unconfigured",
  revision: "c0aacd7d0f30c8fa57c8b284b7ddb924d38a24b6",
  explorerTxTemplate: "https://gnoscan.io/transactions/details?chainId=onyx-1&txhash={hash}",
}, {
  key: "onyx-sim",
  chainId: ONYX_CHAIN,
  rpcUrl: ONYX_RPC,
  realmPath: "gno.land/r/g1ephear6dy5qel6pvse67fv25tnvxfv390su0zj/hocku_sim",
  realmAddress: "g10xt5hm6pe8x5fxv9s8p0l6pr0jakt9xe7p9j63",
  asset: "ugnot",
  strategyId: "onyx-fixture-v1",
  strategyMode: "simulation",
  revision: "575a2e370f1ea6709913ff2f82f972abeb2ce5aa",
  explorerTxTemplate: "https://gnoscan.io/transactions/details?chainId=onyx-1&txhash={hash}",
}];

export function resolveDeployment(key: string | undefined): Deployment | undefined {
  return deployments.find((entry) => entry.key === key);
}

export function defaultDeployment(): Deployment | undefined {
  return deployments[0];
}

export function isAddress(value: unknown): value is string {
  return typeof value === "string" && /^g1[023456789acdefghjklmnpqrstuvwxyz]{38}$/.test(value);
}

export function isResourceId(value: string | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function explorerTransaction(deployment: Deployment, hash: string): string {
  if (!/^[A-F0-9]{64}$/.test(hash)) throw new Error("Invalid transaction hash.");
  const base = deployment.explorerTxTemplate;
  if (!base.includes("{hash}") || base.split("{hash}").length !== 2) throw new Error("Invalid explorer template.");
  const url = new URL(base.replace("{hash}", hash));
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid explorer URL.");
  return url.href;
}
