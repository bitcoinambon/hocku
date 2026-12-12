import { Badge, Button } from "./ui";
import { useWallet } from "../wallet/context";
import { ONYX_CHAIN } from "../chain/manifest";

export function WalletStatus() {
  const { state, connect, refresh } = useWallet();
  const busy = state.status === "checking" || state.status === "connecting";
  const connected = state.status === "connected";
  const wrongNetwork = state.status === "wrong-network";
  const missing = state.status === "missing";
  const hint = missing ? "Adena was not detected in this browser profile."
    : state.status === "error" ? state.message
    : wrongNetwork && state.identity.chainId === ONYX_CHAIN ? "Onyx is selected with an unsupported RPC. Use the default Onyx network in Adena."
    : wrongNetwork ? "Adena is connected. Open Adena, turn on Testnet Mode, and select Onyx (onyx-1)." : "";

  return <div className="wallet-status">
    <span role="status" className="wallet-feedback">
      {hint && <Badge tone={wrongNetwork ? "warning" : "neutral"}>{hint}</Badge>}
      {connected && <Badge tone="positive">
        <span title={state.identity.address} aria-hidden="true">
          {state.identity.address.slice(0, 8)}…{state.identity.address.slice(-6)}
        </span>
        <span className="visually-hidden">Connected wallet {state.identity.address}</span>
      </Badge>}
      {busy && <span className="visually-hidden">Checking Adena wallet.</span>}
    </span>
    {missing && <a className="button button--secondary" href="https://docs.adena.app/user-guide/download" target="_blank" rel="noopener noreferrer">Install Adena</a>}
    <Button variant="tertiary" aria-disabled={busy} onClick={() => {
      if (busy) return;
      void (missing || connected || wrongNetwork || state.status === "error" ? refresh() : connect());
    }}>
      {busy ? "Checking wallet…" : missing || state.status === "error" ? "Check again" : connected || wrongNetwork ? "Refresh wallet" : "Connect Adena"}
    </Button>
  </div>;
}
