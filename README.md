# Oracle — Prediction Markets on Solana Devnet

**Live demo:** https://jxxj-coding.github.io/oracle-pm-amm/
**Built for:** Solana Foundation — Perps and Prediction Markets hackathon (Dec 2026)
**Tracks:** Main track + PREDICT Spark bounty (best use of the pm-AMM)

A minimal prediction-market web app built on the **$PREDICT pm-AMM** (Paradigm pm-AMM
paper) for the Solana Foundation **Perps and Prediction Markets** hackathon.
Trade YES / NO on real questions with test money, priced by an on-chain automated
market maker. **Devnet only — nothing here has real value.**

## What works

- **Live devnet market list** — reads all pm-AMM `Market` accounts on devnet, decodes
  them, shows the current YES/NO price (pm-AMM math with time-decay accrual), time
  left, and resolution state. If curated markets have been seeded, those are shown
  first; otherwise live devnet markets are shown.
- **Burner wallet** — one-tap throwaway devnet wallet stored in localStorage, no
  install, no sign-up. "Get test funds" claims 1,000 test mUSDC from the public
  pm-AMM faucet (`POST https://pm-amm-devnet.vercel.app/api/faucet`).
- **Trading** — buy YES / NO with a live quote (expected tokens, fee, new price),
  3% slippage protection, and a Solscan devnet link for every trade. Sell back to
  mUSDC, and claim 1 mUSDC per winning token after resolution.
- **Manual resolution** — the market creator can resolve an expired market from the
  UI (button appears only for the market authority); `scripts/resolve.ts` does the
  same from the CLI.
- **Full client + math** — hand-written TypeScript client in `src/lib/pmamm.ts`:
  PDA derivation, market decoding, pm-AMM pricing/quote math (Φ / Φ⁻¹, accrual),
  and Anchor instruction builders for `initialize_market`, `deposit_liquidity`,
  `swap`, `resolve_market`, `claim_winnings`. No `@pm-amm/sdk` dependency
  (deliberate — see "Notes").

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # production build (tsc + vite)
```

## Operator scripts (seed markets, test the full lifecycle)

```bash
npm run setup      # load/create builder keypair, airdrop SOL, claim mUSDC
npm run seed       # create 5 curated markets + 50 mUSDC liquidity each
npm run lifecycle  # full create → deposit → trade → resolve → claim cycle (6-min market)
npm run resolve -- <marketPda> <yes|no>
```

`scripts/validate.ts` runs read-only + simulation checks against live devnet data
(all 2,031 markets decode, PDAs verify, init+deposit+swap simulate clean).

## Key facts

- Program ID: `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (devnet)
- Collateral: mock USDC `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` (6 decimals)
- Swap fee 2% on the USDC leg (50% to the market creator, 50% to the $PREDICT DAO);
  YES↔NO swaps are fee-free. 1 winning token = 1 mUSDC at claim.
- Resolution is manual by the market authority after the market's end time.
  No oracle yet.

## What doesn't work / known limitations

- **Needs devnet SOL to seed markets or trade.** The builder wallet
  (`EZnSfoMAoqxe1D5zhsRD2pF9MD3Y3VmZC2Ss3v83nWpB`) currently has 0 SOL:
  the public RPC airdrop is closed (410 — use https://faucet.solana.com) and the
  pm-AMM faucet's SOL drip is paused because its mint authority holds ~1 SOL,
  below its 2 SOL reserve. Until ~1–2 SOL is claimed for the builder, `npm run
  seed` / `npm run lifecycle` cannot run and the curated markets list is empty
  (the UI falls back to live devnet markets). The same faucet reserve issue means
  new visitors may get mUSDC but no SOL for fees — the UI tells them to claim SOL
  at faucet.solana.com.
- **No `@pm-amm/sdk`.** The hand-written client was validated against live devnet
  data (simulation + account decoding), but the official SDK was not installed.
  Swapping to the SDK later is a small, contained change (`src/lib/pmamm.ts`).
- Devnet only, by design. No mainnet, no real SOL/USDC, no card, no sign-ups.
- Market list polling is 20 s; prices are quotes, not guarantees — on-chain output
  can differ on shallow pools (see `scripts/validate.ts` notes).

## Files

- `src/lib/pmamm.ts` — pm-AMM client (PDAs, decode, math, quotes, instructions)
- `src/lib/burner.ts` — burner wallet + faucet + balances
- `src/App.tsx` — market list, trade panel, positions, resolve
- `scripts/` — `setup.ts`, `seed.ts`, `lifecycle-test.ts`, `resolve.ts`, `validate.ts`
- `src/curated-markets.json` — seeded market PDAs (written by `npm run seed`)
- `.keys/` — devnet-only test keypairs (0600, never committed, never shared)
