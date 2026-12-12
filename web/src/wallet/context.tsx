import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { connectWallet, getAdena, onOnyx, readWallet, watchAdena, type Adena, type WalletIdentity } from "./adena.ts";

type WalletState =
  | { status: "checking" | "connecting" | "missing" | "disconnected" }
  | { status: "connected" | "wrong-network"; identity: WalletIdentity }
  | { status: "error"; message: string };

const WalletContext = createContext<{
  state: WalletState;
  connect: () => Promise<void>;
  refresh: () => Promise<void>;
  isCurrent: (identity: WalletIdentity) => boolean;
} | undefined>(undefined);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WalletState>({ status: "checking" });
  const current = useRef<WalletIdentity | undefined>(undefined);
  const generation = useRef(0);
  const connecting = useRef(false);
  const reading = useRef(false);
  const subscribed = useRef<Adena | undefined>(undefined);
  const unsubscribe = useRef<(() => void) | undefined>(undefined);

  const read = useCallback(async function update(mode: "prompt" | "refresh" | "focus" | "changed") {
    if (mode === "focus" && (connecting.current || reading.current)) return;
    const revision = ++generation.current;
    const wallet = getAdena();
    if (wallet !== subscribed.current) {
      unsubscribe.current?.();
      subscribed.current = wallet;
      unsubscribe.current = wallet && watchAdena(wallet, () => {
        current.current = undefined;
        void update("changed");
      });
      current.current = undefined;
    }
    if (!wallet) {
      reading.current = false;
      setState({ status: "missing" });
      return;
    }
    const prompt = mode === "prompt";
    if (prompt) setState({ status: "connecting" });
    reading.current = true;
    try {
      if (prompt) await connectWallet(wallet);
      const identity = await readWallet(wallet);
      if (generation.current !== revision) return;
      const previous = current.current;
      if (identity && previous?.address === identity.address && previous.chainId === identity.chainId &&
          previous.rpcUrl === identity.rpcUrl) return;
      current.current = identity;
      setState(identity ? { status: onOnyx(identity) ? "connected" : "wrong-network", identity } : { status: "disconnected" });
    } catch (error) {
      // GetAccount depends on Adena's RPC. A transient failure on focus
      // should not tear down the form; prepareCall still checks live identity.
      if (generation.current === revision && (mode !== "focus" || !current.current)) {
        current.current = undefined;
        setState({ status: "error", message: error instanceof Error ? error.message : "Adena is unavailable." });
      }
    } finally {
      if (generation.current === revision) reading.current = false;
    }
  }, []);

  const connect = useCallback(async () => {
    if (connecting.current) return;
    connecting.current = true;
    try { await read("prompt"); } finally { connecting.current = false; }
  }, [read]);

  useEffect(() => {
    const focus = () => { void read("focus"); };
    const deadline = Date.now() + 2_000;
    let timer: number | undefined;
    const discover = () => {
      if (getAdena() || Date.now() >= deadline) focus();
      else timer = window.setTimeout(discover, 100);
    };
    discover();
    window.addEventListener("focus", focus);
    return () => {
      window.clearTimeout(timer);
      ++generation.current;
      current.current = undefined;
      reading.current = false;
      unsubscribe.current?.();
      subscribed.current = undefined;
      unsubscribe.current = undefined;
      window.removeEventListener("focus", focus);
    };
  }, [read]);

  return <WalletContext.Provider value={{
    state, connect,
    refresh: () => read("refresh"),
    isCurrent: (identity) => identity === current.current && getAdena() === subscribed.current,
  }}>{children}</WalletContext.Provider>;
}

export function useWallet() {
  const wallet = useContext(WalletContext);
  if (!wallet) throw new Error("WalletProvider is missing.");
  return wallet;
}
