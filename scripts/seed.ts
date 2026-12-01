/**
 * Seed Oracle's curated markets on devnet: create binary markets + deposit
 * 50 mUSDC liquidity each, then write src/curated-markets.json for the UI.
 *
 * Idempotent: markets whose PDA already exists are skipped.
 * DEVNET ONLY.
 */
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import {
  MUSDC_MINT,
  RPC_URL,
  buildDepositLiquidity,
  buildInitializeMarket,
  ensureTokenAccounts,
  fetchMarket,
  fromMicro,
  marketPda,
  sendTx,
  solscanAccount,
  solscanTx,
  toMicro,
  withComputeBudget,
} from "../src/lib/pmamm.js";

const BUILDER_PATH = path.join(process.cwd(), ".keys", "builder.json");
const OUT_PATH = path.join(process.cwd(), "src", "curated-markets.json");

// Market IDs must be unique program-wide. Base = 20261201000 + index.
const BASE_ID = 20261201000n;

interface MarketSpec {
  name: string;
  /** ISO end time (UTC). */
  end: string;
  seedBps: number;
  liquidityUsdc: number;
}

const MARKETS: MarketSpec[] = [
  { name: "Will SOL close above $150 on Dec 8, 2026?", end: "2026-12-08T21:00:00Z", seedBps: 5000, liquidityUsdc: 50 },
  { name: "Will BTC close above $95,000 on Dec 8, 2026?", end: "2026-12-08T21:00:00Z", seedBps: 5000, liquidityUsdc: 50 },
  { name: "Will ETH outperform SOL over the next 7 days?", end: "2026-12-08T21:00:00Z", seedBps: 5000, liquidityUsdc: 50 },
  { name: "Will the Solana hackathon get 100+ submissions?", end: "2026-12-08T21:00:00Z", seedBps: 5000, liquidityUsdc: 50 },
  { name: "Will a prediction market top the hackathon?", end: "2026-12-08T21:00:00Z", seedBps: 5000, liquidityUsdc: 50 },
];

async function main() {
  const builder = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(BUILDER_PATH, "utf8"))),
  );
  const connection = new Connection(RPC_URL, "confirmed");
  console.log("Builder:", builder.publicKey.toBase58());

  const ata = await getAssociatedTokenAddress(MUSDC_MINT, builder.publicKey);
  const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
  console.log("Builder mUSDC:", bal ? fromMicro(BigInt(bal.value.amount)) : 0);

  const out: { marketId: string; pda: string; name: string; endTs: number; seedBps: number }[] = [];

  for (let i = 0; i < MARKETS.length; i++) {
    const spec = MARKETS[i];
    const marketId = BASE_ID + BigInt(i + 1);
    const pda = marketPda(marketId);
    const endTs = Math.floor(new Date(spec.end).getTime() / 1000);
    const existing = await fetchMarket(connection, pda);
    if (existing) {
      console.log(`[${i + 1}] EXISTS ${spec.name} -> ${pda.toBase58()}`);
      out.push({ marketId: marketId.toString(), pda: pda.toBase58(), name: spec.name, endTs, seedBps: spec.seedBps });
      continue;
    }
    console.log(`[${i + 1}] Creating market ${marketId}: ${spec.name}`);
    const initIx = buildInitializeMarket({
      authority: builder.publicKey,
      marketId,
      endTs,
      name: spec.name,
      initialPriceBps: spec.seedBps,
    });
    const sig1 = await sendTx(connection, withComputeBudget([initIx], 1_400_000), [builder]);
    console.log("  init tx:", solscanTx(sig1));

    // Deposit bootstrap liquidity (also creates the builder's LP position).
    const depIxs = await ensureTokenAccounts(connection, builder.publicKey, [
      { mint: MUSDC_MINT, owner: builder.publicKey },
    ]);
    depIxs.push(
      buildDepositLiquidity({
        signer: builder.publicKey,
        market: pda,
        amountMicro: toMicro(spec.liquidityUsdc),
      }),
    );
    const sig2 = await sendTx(connection, withComputeBudget(depIxs, 1_400_000), [builder]);
    console.log("  deposit tx:", solscanTx(sig2));
    console.log("  market:", solscanAccount(pda.toBase58()));
    out.push({ marketId: marketId.toString(), pda: pda.toBase58(), name: spec.name, endTs, seedBps: spec.seedBps });
  }

  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log("Wrote", OUT_PATH);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
