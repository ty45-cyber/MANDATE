import { useCallback, useEffect, useMemo, useState } from "react";

// Exact lovelace maths (mirrors the tested backend policy module).
import { formatAda, InvalidAmountError, parseAdaToLovelace } from "./lovelace.js";
import { connectCip30, detectedWallets } from "./cip30.js";
import { api, ApiError, type IntentRecord, type MandateStatus } from "./api.js";

const MANDATE_ID = import.meta.env.VITE_MANDATE_ID ?? "mandate-001";
const EXPLORER = "https://preprod.cardanoscan.io";

function short(addr: string): string {
  return addr.length > 22 ? `${addr.slice(0, 14)}…${addr.slice(-6)}` : addr;
}

export function App() {
  const [walletName, setWalletName] = useState<string>("");
  const [ownerAddress, setOwnerAddress] = useState<string>("");
  const [networkId, setNetworkId] = useState<number | null>(null);
  const [walletError, setWalletError] = useState("");

  const [status, setStatus] = useState<MandateStatus | null>(null);
  const [setupError, setSetupError] = useState("");
  const [intents, setIntents] = useState<IntentRecord[]>([]);

  const [recipient, setRecipient] = useState("");
  const [amountAda, setAmountAda] = useState("2");
  const [memo, setMemo] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string>("");

  const wallets = useMemo(detectedWallets, []);

  const refresh = useCallback(async () => {
    try {
      const s = await api.status(MANDATE_ID);
      setStatus(s);
      setSetupError("");
      if (!recipient && s.policy.merchantRecipients[0]) setRecipient(s.policy.merchantRecipients[0]);
      const list = await api.intents(MANDATE_ID);
      setIntents(list.intents);
    } catch (err) {
      setSetupError(err instanceof ApiError ? err.message : String(err));
      setStatus(null);
    }
  }, [recipient]);

  useEffect(() => {
    void refresh();
  }, []); // initial load only; refresh button re-runs

  async function connect() {
    setWalletError("");
    try {
      const name = walletName || wallets[0];
      if (!name) throw new Error("No CIP-30 wallet found. Install Eternl/Nami/Lace and reload.");
      const { networkId: nid, address } = await connectCip30(name);
      setNetworkId(nid);
      setOwnerAddress(address);
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : String(err));
    }
  }

  async function executeIntent() {
    setResult("");
    let lovelace: bigint;
    try {
      lovelace = parseAdaToLovelace(amountAda);
    } catch (err) {
      setResult(err instanceof InvalidAmountError ? err.message : String(err));
      return;
    }
    setSending(true);
    try {
      const record = await api.createIntent(MANDATE_ID, {
        recipientAddress: recipient,
        amountLovelace: lovelace.toString(),
        idempotencyKey,
        memo: memo || undefined,
      });
      setResult(
        `${record.status}${record.txHash ? ` — tx ${record.txHash.slice(0, 12)}…` : ""}` +
          `${record.duplicate ? " (duplicate idempotency key — not executed twice)" : ""}` +
          `${record.error ? ` — ${record.error}` : ""}`,
      );
      if (record.status === "Confirmed") setIdempotencyKey(crypto.randomUUID());
    } catch (err) {
      // Backend records preflight/on-chain rejections as 422 with the record;
      // ApiError message carries the reason.
      setResult(err instanceof ApiError ? `${err.code ? `[${err.code}] ` : ""}${err.message}` : String(err));
    } finally {
      setSending(false);
      void refresh();
    }
  }

  const periodPct = status
    ? Math.min(
        100,
        Number(
          (BigInt(status.periodSpentLovelace) * 100n) /
            BigInt(status.policy.maxPerPeriodLovelace || "1"),
        ),
      )
    : 0;

  return (
    <main className="page">
      <header className="header">
        <div>
          <h1>Mandate</h1>
          <p className="tagline">Bounded spending authority for autonomous AI agents</p>
        </div>
        <span className="badge">Cardano Preprod</span>
      </header>

      <section className="card">
        <h2>Owner wallet (CIP-30)</h2>
        {wallets.length === 0 ? (
          <p className="muted">No CIP-30 wallet detected in this browser. Owner actions use the CLI with your wallet; the dashboard still works read-only.</p>
        ) : (
          <div className="row">
            <select value={walletName || wallets[0]} onChange={(e) => setWalletName(e.target.value)}>
              {wallets.map((w) => (
                <option key={w} value={w}>{w}</option>
              ))}
            </select>
            <button onClick={() => void connect()}>Connect</button>
            {ownerAddress && <span className="mono">{short(ownerAddress)}</span>}
            {networkId !== null &&
              (networkId === 0 ? (
                <span className="ok">Preprod ✓</span>
              ) : (
                <span className="bad">Wrong network (mainnet) — Mandate MVP is Preprod-only</span>
              ))}
          </div>
        )}
        {walletError && <p className="bad">{walletError}</p>}
        <p className="muted">
          The owner key administers policy and can revoke/close. It never signs agent payments —
          the isolated agent signer does.
        </p>
      </section>

      {setupError ? (
        <section className="card warn">
          <h2>Mandate not deployed yet</h2>
          <p>{setupError}</p>
          <pre>{`just -f devnet/Justfile dev   # or set INDEXER_URL / BLOCKFROST_PROJECT_ID
just mandate-init            # launch Settings + Smart Wallet (see README)`}</pre>
        </section>
      ) : status ? (
        <>
          <section className="card">
            <h2>Mandate overview</h2>
            <div className="grid">
              <div><span>Wallet balance</span><strong>{status.balanceAda} ADA</strong><small>{status.balanceLovelace} lovelace</small></div>
              <div><span>Per-transaction max</span><strong>{status.policy.maxPerTxAda} ADA</strong><small>on-chain bound is strict &lt;</small></div>
              <div><span>Period budget</span><strong>{status.policy.maxPerPeriodAda} ADA</strong><small>per {status.policy.periodIntervalMs / 86_400_000 >= 1 ? `${status.policy.periodIntervalMs / 86_400_000}d` : `${status.policy.periodIntervalMs}ms`} fixed period</small></div>
              <div><span>Fee cap</span><strong>{formatAda(BigInt(status.policy.feeCapLovelace))} ADA</strong><small>{status.policy.feeCapLovelace} lovelace</small></div>
            </div>
            <div className="bar"><div style={{ width: `${periodPct}%` }} /></div>
            <p className="muted">
              Period spent: {formatAda(BigInt(status.periodSpentLovelace))} ADA · remaining:{" "}
              {formatAda(BigInt(status.periodRemainingLovelace))} ADA
            </p>
            <p>
              Agent authority:{" "}
              {status.agentActive ? <span className="ok">ACTIVE (1-of-1 member)</span> : <span className="bad">REVOKED</span>}
              {" "}· threshold {status.threshold} · agent key <span className="mono">{short(status.agentKeyHash)}</span>
            </p>
            <p className="muted mono">
              Wallet: <a href={`${EXPLORER}/address/${status.walletAddress}`} target="_blank" rel="noreferrer">{short(status.walletAddress)}</a>
              {" · "}Settings: <a href={`${EXPLORER}/address/${status.settingsAddress}`} target="_blank" rel="noreferrer">{short(status.settingsAddress)}</a>
            </p>
            <details>
              <summary>Who can receive payments?</summary>
              <p className="muted">Approved merchants (owner policy):</p>
              <ul>{status.policy.merchantRecipients.map((r) => <li key={r} className="mono">{r}</li>)}</ul>
              <p className="muted">
                Operational addresses the on-chain allow-list must also authorise (agent change +
                MeshJS fee-estimation placeholder — they receive no merchant payouts):
              </p>
              <ul>{status.policy.operationalRecipients.map((r) => <li key={r} className="mono">{r}</li>)}</ul>
            </details>
            <button onClick={() => void refresh()}>Refresh on-chain state</button>
          </section>

          <section className="card">
            <h2>Agent payment</h2>
            <p className="muted">
              Executes a payment intent signed <strong>only</strong> by the isolated agent key.
              Every delegated validator must approve on-chain, or the ledger rejects it.
            </p>
            <div className="row wrap">
              <select value={recipient} onChange={(e) => setRecipient(e.target.value)}>
                {status.policy.merchantRecipients.map((r) => (
                  <option key={r} value={r}>{short(r)}</option>
                ))}
                {recipient && !status.policy.merchantRecipients.includes(recipient) && (
                  <option value={recipient}>{short(recipient)} (custom)</option>
                )}
              </select>
              <input value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="addr_test1…" className="grow mono" />
              <input value={amountAda} onChange={(e) => setAmountAda(e.target.value)} placeholder="ADA" className="amount" inputMode="decimal" />
              <input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="memo (optional)" />
              <button onClick={() => void executeIntent()} disabled={sending || !recipient}>
                {sending ? "Executing…" : "Execute agent intent"}
              </button>
            </div>
            <p className="muted mono">idempotency-key: {idempotencyKey}</p>
            {result && <p className="result">{result}</p>}
          </section>

          <section className="card">
            <h2>Payment activity</h2>
            {intents.length === 0 ? (
              <p className="muted">No intents recorded yet this session. Intents submitted via the API appear here; on-chain history is authoritative.</p>
            ) : (
              <ul className="activity">
                {intents.map((i) => (
                  <li key={i.intentId}>
                    <span className={`status s-${i.status.replaceAll(" ", "-").toLowerCase()}`}>{i.status}</span>{" "}
                    <strong>{formatAda(BigInt(i.amountLovelace))} ADA</strong> → <span className="mono">{short(i.recipientAddress)}</span>{" "}
                    {i.txHash && (
                      <a href={`${EXPLORER}/transaction/${i.txHash}`} target="_blank" rel="noreferrer" className="mono">
                        {i.txHash.slice(0, 12)}…
                      </a>
                    )}
                    {i.error && <span className="bad"> — {i.error}</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : (
        <section className="card"><p>Loading mandate state…</p></section>
      )}

      <section className="card">
        <h2>Owner administration</h2>
        <p className="muted">
          Creating, funding, changing policy, revoking the agent, and emergency close require the
          owner&apos;s signature and run from the CLI — an agent must never reach them:
        </p>
        <pre>{`just mandate-init        # create + fund (owner)
just mandate-revoke      # replace agent member via Settings
just mandate-close       # emergency close (owner)
just mandate-update-policy`}</pre>
      </section>

      <footer className="muted">
        Mandate composes ContractsLibrary Smart Wallet + Settings with delegated spending limits.
        Preprod prototype — not audited, not mainnet-ready.
      </footer>
    </main>
  );
}
