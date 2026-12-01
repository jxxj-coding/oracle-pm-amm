import { useCallback, useEffect, useMemo, useState } from "react";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import curated from "./curated-markets.json";
import {
  MUSDC_MINT,
  RPC_URL,
  buildClaimWinnings,
  buildResolveMarket,
  buildSwap,
  ensureTokenAccounts,
  fetchAllMarkets,
  fetchMarket,
  fromMicro,
  marketPrice,
  noMint,
  quoteSwap,
  sendTx,
  solscanAccount,
  solscanTx,
  toMicro,
  withComputeBudget,
  yesMint,
  type MarketInfo,
  type SwapDirection,
} from "./lib/pmamm";
import {
  claimFaucet,
  fetchBalances,
  loadOrCreateBurner,
  resetBurner,
  type WalletBalances,
} from "./lib/burner";

interface CuratedEntry {
  marketId: string;
  pda: string;
  name: string;
  endTs: number;
  seedBps: number;
}

const connection = new Connection(RPC_URL, "confirmed");

function timeLeft(endTs: number, now: number): string {
  const s = endTs - now;
  if (s <= 0) return "Expired";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h left`;
  if (h > 0) return `${h}h ${m}m left`;
  return `${m}m left`;
}

function shortAddr(a: string): string {
  return `${a.slice(0, 4)}…${a.slice(-4)}`;
}

export default function App() {
  const [burner, setBurner] = useState<Keypair>(() => loadOrCreateBurner());
  const [balances, setBalances] = useState<WalletBalances>({ sol: 0, musdc: 0, yes: 0, no: 0 });
  const [markets, setMarkets] = useState<MarketInfo[]>([]);
  const [selectedPda, setSelectedPda] = useState<string | null>(null);
  const [amount, setAmount] = useState("5");
  const [busy, setBusy] = useState(false);
  const [funding, setFunding] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "err" | "info"; text: string; link?: string } | null>(null);

  const nowSecs = Math.floor(Date.now() / 1000);
  const selected = useMemo(
    () => markets.find((m) => m.pda.toBase58() === selectedPda) ?? null,
    [markets, selectedPda],
  );

  const loadMarkets = useCallback(async () => {
    try {
      const entries = curated as CuratedEntry[];
      if (entries.length > 0) {
        const list: MarketInfo[] = [];
        for (const e of entries) {
          const m = await fetchMarket(connection, new PublicKey(e.pda));
          if (m) list.push(m);
        }
        setMarkets(list);
        if (!selectedPda && list.length > 0) setSelectedPda(list[0].pda.toBase58());
        return;
      }
      // No curated markets seeded yet — show live devnet markets instead.
      const all = await fetchAllMarkets(connection);
      const live = all
        .filter((m) => m.collateralMint.equals(MUSDC_MINT) && !m.resolved && m.endTs > nowSecs && m.lZero > 0)
        .sort((a, b) => a.endTs - b.endTs)
        .slice(0, 12);
      setMarkets(live);
      if (!selectedPda && live.length > 0) setSelectedPda(live[0].pda.toBase58());
    } catch (e) {
      setStatus({ kind: "err", text: `Failed to load markets: ${(e as Error).message}` });
    }
  }, [selectedPda]);

  const loadBalances = useCallback(async () => {
    const b = await fetchBalances(
      connection,
      burner.publicKey,
      selected ? selected.pda : undefined,
    );
    setBalances(b);
  }, [burner, selected]);

  useEffect(() => {
    loadMarkets();
    const t = setInterval(loadMarkets, 20000);
    return () => clearInterval(t);
  }, [loadMarkets]);

  useEffect(() => {
    loadBalances();
  }, [loadBalances]);

  const onFund = async () => {
    setFunding(true);
    setStatus({ kind: "info", text: "Asking the faucet for test funds…" });
    const r = await claimFaucet(burner.publicKey);
    setStatus({ kind: r.ok ? "ok" : "err", text: r.message });
    setFunding(false);
    if (r.ok) {
      await new Promise((res) => setTimeout(res, 4000));
      await loadBalances();
    }
  };

  const onNewWallet = () => {
    setBurner(resetBurner());
    setStatus({ kind: "info", text: "New burner wallet created. Claim test funds to start trading." });
  };

  const runTx = async (label: string, build: () => Promise<{ ixs: Parameters<typeof sendTx>[1]; signers: Keypair[] }>) => {
    setBusy(true);
    setStatus({ kind: "info", text: `${label} — sending transaction…` });
    try {
      const { ixs, signers } = await build();
      const sig = await sendTx(connection, withComputeBudget(ixs, 1_400_000), signers);
      setStatus({ kind: "ok", text: `${label} confirmed.`, link: solscanTx(sig) });
      await loadMarkets();
      await loadBalances();
    } catch (e) {
      setStatus({ kind: "err", text: `${label} failed: ${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const trade = async (direction: SwapDirection) => {
    if (!selected) return;
    const amt = parseFloat(amount);
    if (!amt || amt <= 0) {
      setStatus({ kind: "err", text: "Enter an amount greater than 0." });
      return;
    }
    if (balances.sol < 0.001) {
      setStatus({ kind: "err", text: "No devnet SOL for fees — claim test funds first (faucet SOL drip may be low; see footer)." });
      return;
    }
    const amountMicro = toMicro(amt);
    const q = quoteSwap(selected, direction, Number(amountMicro), Math.floor(Date.now() / 1000));
    if (q.userReceives <= 0) {
      setStatus({ kind: "err", text: "Quote is zero — try a smaller amount." });
      return;
    }
    await runTx(`Buy ${direction === "usdcToYes" ? "YES" : "NO"}`, async () => {
      const prep = await ensureTokenAccounts(connection, burner.publicKey, [
        { mint: MUSDC_MINT, owner: burner.publicKey },
        { mint: yesMint(selected.pda), owner: burner.publicKey },
        { mint: noMint(selected.pda), owner: burner.publicKey },
        { mint: MUSDC_MINT, owner: selected.authority, allowOffCurve: true },
      ]);
      const ix = buildSwap({
        signer: burner.publicKey,
        market: selected.pda,
        direction,
        amountInMicro: amountMicro,
        minOutputMicro: BigInt(Math.max(0, Math.floor(q.userReceives * 0.97))),
        creatorAuthority: selected.authority,
      });
      return { ixs: [...prep, ix], signers: [burner] };
    });
  };

  const sell = async (side: "yes" | "no") => {
    if (!selected) return;
    const bal = side === "yes" ? balances.yes : balances.no;
    if (bal <= 0) return;
    const direction: SwapDirection = side === "yes" ? "yesToUsdc" : "noToUsdc";
    const amountMicro = toMicro(bal);
    const q = quoteSwap(selected, direction, Number(amountMicro), Math.floor(Date.now() / 1000));
    await runTx(`Sell ${side.toUpperCase()}`, async () => {
      const ix = buildSwap({
        signer: burner.publicKey,
        market: selected.pda,
        direction,
        amountInMicro: amountMicro,
        minOutputMicro: BigInt(Math.max(0, Math.floor(q.userReceives * 0.97))),
        creatorAuthority: selected.authority,
      });
      return { ixs: [ix], signers: [burner] };
    });
  };

  const claim = async () => {
    if (!selected) return;
    await runTx("Claim winnings", async () => {
      const ix = buildClaimWinnings({ signer: burner.publicKey, market: selected.pda });
      return { ixs: [ix], signers: [burner] };
    });
  };

  const resolve = async (side: "yes" | "no") => {
    if (!selected) return;
    await runTx(`Resolve ${side.toUpperCase()}`, async () => {
      const ix = buildResolveMarket({ signer: burner.publicKey, market: selected.pda, side });
      return { ixs: [ix], signers: [burner] };
    });
  };

  const price = selected ? marketPrice(selected, nowSecs) : 0.5;
  const quoteYes = selected
    ? quoteSwap(selected, "usdcToYes", Number(toMicro(parseFloat(amount) || 0)), nowSecs)
    : null;
  const quoteNo = selected
    ? quoteSwap(selected, "usdcToNo", Number(toMicro(parseFloat(amount) || 0)), nowSecs)
    : null;
  const isAuthority = selected?.authority.equals(burner.publicKey) ?? false;
  const expired = selected ? selected.endTs <= nowSecs : false;

  return (
    <div className="app">
      <header>
        <div>
          <h1>
            Oracle <span>— prediction markets</span>
          </h1>
          <p>
            Trade YES / NO on real questions, priced by the $PREDICT pm-AMM on Solana devnet.
            Test money only — nothing here has real value. Built for the Solana Perps &amp;
            Prediction Markets hackathon.
          </p>
        </div>
        <span className="badge">SOLANA DEVNET · TEST FUNDS</span>
      </header>

      <div className="wallet">
        <span className="addr" title={burner.publicKey.toBase58()}>
          Wallet {shortAddr(burner.publicKey.toBase58())}
        </span>
        <span className="bal">
          <b>{balances.musdc.toFixed(2)}</b> test mUSDC
        </span>
        <span className="bal">
          <b>{balances.sol.toFixed(3)}</b> SOL
        </span>
        <button className="btn primary" onClick={onFund} disabled={funding}>
          {funding ? "Claiming…" : "Get test funds"}
        </button>
        <button className="btn" onClick={onNewWallet}>
          New wallet
        </button>
        <span className="note">
          One-tap burner wallet — no install, no sign-up. Funds come from the public pm-AMM faucet.
        </span>
      </div>

      <div className="layout">
        <div>
          <div className="market-list">
            {markets.length === 0 && (
              <div className="card">
                <h2>No markets yet</h2>
                <p style={{ color: "var(--muted)" }}>
                  Curated markets are seeded by the operator. Live devnet markets will appear here
                  automatically once any exist.
                </p>
              </div>
            )}
            {markets.map((m) => {
              const p = marketPrice(m, nowSecs);
              return (
                <button
                  key={m.pda.toBase58()}
                  className={`market-item${selected?.pda.equals(m.pda) ? " selected" : ""}`}
                  onClick={() => setSelectedPda(m.pda.toBase58())}
                >
                  <div className="q">{m.name}</div>
                  <div className="meta">
                    <span>
                      YES <span className="price-yes">{(p * 100).toFixed(1)}%</span>
                    </span>
                    <span>
                      NO <span className="price-no">{((1 - p) * 100).toFixed(1)}%</span>
                    </span>
                    <span>{m.resolved ? `Resolved: ${m.winningSide === 1 ? "YES" : "NO"}` : timeLeft(m.endTs, nowSecs)}</span>
                    <span>
                      <a
                        href={solscanAccount(m.pda.toBase58())}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                      >
                        Solscan
                      </a>
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          {selected && (
            <div className="card trade">
              <h2>{selected.name}</h2>
              <div className="price-bar">
                <div className="yes-fill" style={{ width: `${price * 100}%` }} />
              </div>
              <div className="price-labels">
                <span>
                  YES <span className="price-yes">{(price * 100).toFixed(1)}%</span>
                </span>
                <span>
                  NO <span className="price-no">{((1 - price) * 100).toFixed(1)}%</span>
                </span>
              </div>
              <p style={{ color: "var(--muted)", fontSize: 13, margin: "8px 0 0" }}>
                {selected.resolved
                  ? `Resolved: ${selected.winningSide === 1 ? "YES" : "NO"} won. Winners claim 1 test mUSDC per winning token.`
                  : `${timeLeft(selected.endTs, nowSecs)} · 2% swap fee (50% to the market creator, 50% to the $PREDICT DAO)`}
              </p>

              {!selected.resolved && !expired && (
                <>
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="Amount in test mUSDC"
                  />
                  <div className="row">
                    <button className="btn yes" onClick={() => trade("usdcToYes")} disabled={busy}>
                      Buy YES
                    </button>
                    <button className="btn no" onClick={() => trade("usdcToNo")} disabled={busy}>
                      Buy NO
                    </button>
                  </div>
                  {quoteYes && quoteNo && parseFloat(amount) > 0 && (
                    <div className="quote">
                      {parseFloat(amount)} mUSDC → <b>{fromMicro(quoteYes.userReceives).toFixed(4)} YES</b> (price →{" "}
                      {(quoteYes.priceNew * 100).toFixed(1)}%) or{" "}
                      <b>{fromMicro(quoteNo.userReceives).toFixed(4)} NO</b> (price →{" "}
                      {(quoteNo.priceNew * 100).toFixed(1)}%). Fee{" "}
                      {fromMicro(quoteYes.fee).toFixed(4)} mUSDC.
                    </div>
                  )}
                </>
              )}

              <div className="positions">
                <h3>Your position</h3>
                <div className="row">
                  <span>
                    YES <b>{balances.yes.toFixed(4)}</b>
                  </span>
                  <button className="btn small" onClick={() => sell("yes")} disabled={busy || balances.yes <= 0 || selected.resolved}>
                    Sell all
                  </button>
                </div>
                <div className="row">
                  <span>
                    NO <b>{balances.no.toFixed(4)}</b>
                  </span>
                  <button className="btn small" onClick={() => sell("no")} disabled={busy || balances.no <= 0 || selected.resolved}>
                    Sell all
                  </button>
                </div>
                {selected.resolved && (balances.yes > 0 || balances.no > 0) && (
                  <div className="row">
                    <span>Market resolved — claim your winnings.</span>
                    <button className="btn primary small" onClick={claim} disabled={busy}>
                      Claim
                    </button>
                  </div>
                )}
                {expired && !selected.resolved && isAuthority && (
                  <div className="row">
                    <span>You created this market — resolve it.</span>
                    <span>
                      <button className="btn small yes" onClick={() => resolve("yes")} disabled={busy}>
                        YES won
                      </button>{" "}
                      <button className="btn small no" onClick={() => resolve("no")} disabled={busy}>
                        NO won
                      </button>
                    </span>
                  </div>
                )}
              </div>

              {status && (
                <div className={`status ${status.kind}`}>
                  {status.text}{" "}
                  {status.link && (
                    <a href={status.link} target="_blank" rel="noreferrer">
                      View on Solscan
                    </a>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <footer>
        <p>
          How it works: every market is an on-chain pm-AMM pool (Paradigm pm-AMM paper — uniform
          loss-vs-rebalancing). Prices move with trades; 1 winning token = 1 test mUSDC at
          resolution. Resolution is manual by the market creator — no oracle yet.
        </p>
        <p>
          Program <code>GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y</code> · Collateral: mock USDC{" "}
          <code>3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ</code> · Devnet only. If the faucet
          gives no SOL, claim devnet SOL at faucet.solana.com.
        </p>
      </footer>
    </div>
  );
}
