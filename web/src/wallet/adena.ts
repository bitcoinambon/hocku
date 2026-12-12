import { isAddress, ONYX_CHAIN, ONYX_RPC, type Deployment } from "../chain/manifest.ts";
import { ugnot } from "../chain/rpc.ts";

interface Reply {
  code: number;
  type?: string;
  data?: Record<string, unknown>;
}

type WalletEvent = "changedAccount" | "changedNetwork";
export interface Adena {
  AddEstablish(name: string): Promise<Reply>;
  GetAccount(): Promise<Reply>;
  GetNetwork(): Promise<Reply>;
  DoContract(request: { messages: { type: "/vm.m_call"; value: {
    caller: string; send: string; pkg_path: string; func: string; args: string[];
  } }[]; memo?: string }): Promise<Reply>;
  On?(event: WalletEvent, handler: () => void): void;
  Off?(event: WalletEvent, handler: () => void): void;
}

declare global {
  interface Window { adena?: Adena }
}

export interface WalletIdentity { address: string; chainId: string; rpcUrl: string }

export function getAdena(): Adena | undefined {
  const wallet = window.adena;
  if (typeof wallet?.GetAccount === "function" && typeof wallet.GetNetwork === "function" &&
      typeof wallet.AddEstablish === "function" && typeof wallet.DoContract === "function") return wallet;
}

export function watchAdena(wallet: Adena, changed: () => void): () => void {
  if (wallet.On && wallet.Off) {
    wallet.On("changedAccount", changed);
    wallet.On("changedNetwork", changed);
    return () => {
      wallet.Off?.("changedAccount", changed);
      wallet.Off?.("changedNetwork", changed);
    };
  }
  // Adena's injected On API wraps listeners and currently has no Off.
  window.addEventListener("ADENA_CHANGED_ACCOUNT", changed, true);
  window.addEventListener("ADENA_CHANGED_NETWORK", changed, true);
  return () => {
    window.removeEventListener("ADENA_CHANGED_ACCOUNT", changed, true);
    window.removeEventListener("ADENA_CHANGED_NETWORK", changed, true);
  };
}

const OFFICIAL_ONYX_RPC = "https://rpc.onyx.testnets.gno.land/";

export function onOnyx(identity: WalletIdentity): boolean {
  if (identity.chainId !== ONYX_CHAIN) return false;
  try {
    // URL canonicalizes the default HTTPS port Adena may include.
    const rpc = new URL(identity.rpcUrl).href;
    return rpc === new URL(ONYX_RPC).href || rpc === OFFICIAL_ONYX_RPC;
  } catch {
    return false;
  }
}

export async function readWallet(wallet: Adena): Promise<WalletIdentity | undefined> {
  const [account, network] = await Promise.all([wallet.GetAccount(), wallet.GetNetwork()]);
  if (account.type === "WALLET_LOCKED" || network.type === "WALLET_LOCKED") {
    throw new Error("Unlock Adena, then check the wallet again.");
  }
  if (account.code === 1000 || network.code === 1000) return;
  if (account.code !== 0 || network.code !== 0 || !isAddress(account.data?.address) ||
      typeof network.data?.chainId !== "string" || typeof network.data.rpcUrl !== "string" ||
      account.data.chainId !== network.data.chainId) throw new Error("Adena account or network is unavailable.");
  return { address: account.data.address, chainId: network.data.chainId, rpcUrl: network.data.rpcUrl };
}

export async function connectWallet(wallet: Adena): Promise<void> {
  const response = await wallet.AddEstablish("Hocku");
  if (response.code !== 0 && response.type !== "ALREADY_CONNECTED") {
    throw new Error(response.type === "CONNECTION_REJECTED" ? "Connection declined." : "Adena could not connect.");
  }
}

export interface Call {
  method: string;
  args: readonly string[];
  attachedUgnot: string;
  memo: string;
}

export async function prepareCall(
  wallet: Adena, expected: WalletIdentity, deployment: Deployment, call: Call, isCurrent: () => boolean,
): Promise<() => Promise<Reply>> {
  if (!onOnyx(expected) || deployment.chainId !== ONYX_CHAIN || deployment.rpcUrl !== ONYX_RPC) {
    throw new Error("Select Onyx testnet with a supported RPC in Adena before signing.");
  }
  if (!/^[A-Z][A-Za-z0-9]*$/.test(call.method)) throw new Error("Invalid realm operation.");
  const attached = ugnot(call.attachedUgnot);
  const args = [...call.args];
  const active = await readWallet(wallet);
  if (!active || !onOnyx(active) || active.address !== expected.address || !isCurrent()) {
    throw new Error("Wallet account or network changed. Review the operation again.");
  }
  return () => {
    if (!isCurrent()) throw new Error("Wallet account or network changed. Review the operation again.");
    // DoContract estimates fees separately. Do not pass networkInfo: doing
    // so could ask Adena to silently switch networks before the prompt.
    return wallet.DoContract({ memo: call.memo, messages: [{ type: "/vm.m_call", value: {
      caller: active.address, send: attached === 0n ? "" : `${attached}ugnot`,
      pkg_path: deployment.realmPath, func: call.method, args,
    } }] });
  };
}
