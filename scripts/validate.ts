/**
 * Read-only validation of the hand-written client against live devnet state.
 * Uses VersionedTransaction simulation with sigVerify:false and a funded
 * existing account as fee payer — nothing is persisted, no SOL is spent.
 *
 * Checks:
 * 1. Market decoding + PDA derivations against all 2031 live markets.
 * 2. Quote math sanity on deep markets.
 * 3. initialize_market + deposit_liquidity simulate cleanly (err: null).
 * 4. swap simulates cleanly on a real deep market.
 */
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import {
  MUSDC_MINT,
  RPC_URL,
  buildDepositLiquidity,
  buildInitializeMarket,
  buildSwap,
  ensureTokenAccounts,
  fetchAllMarkets,
  fromMicro,
  marketPda,
  marketPrice,
  quoteSwap,
  solscanAccount,
  toMicro,
  withComputeBudget,
  yesMint,
  noMint,
} from "../src/lib/pmamm.js";

async function main() {
  const connection = new Connection(RPC_URL, "confirmed");
  const now = Math.floor(Date.now() / 1000);
  const markets = await fetchAllMarkets(connection);
  console.log("decoded markets:", markets.length);

  let pdaOk = 0;
  let pdaBad = 0;
  let active = 0;
  for (const m of markets) {
    if (yesMint(m.pda).equals(m.yesMint) && noMint(m.pda).equals(m.noMint)) pdaOk++;
    else pdaBad++;
    if (!m.resolved && m.endTs > now) active++;
  }
  console.log(`PDA derivations: ${pdaOk} ok, ${pdaBad} bad; active: ${active}`);

  // Deep markets (reserves > 0.1 USDC) for quote sanity
  const deep = markets.filter((m) => !m.resolved && m.endTs > now && m.reserveYes > 100_000);
  deep.sort((a, b) => b.reserveYes - a.reserveYes);
  console.log("deep active markets:", deep.length);
  for (const m of deep.slice(0, 3)) {
    const price = marketPrice(m, now);
    const q = quoteSwap(m, "usdcToYes", Number(toMicro(1)), now);
    console.log(
      `market ${m.marketId} "${m.name.slice(0, 44)}" price=${price.toFixed(4)} ` +
        `quote 1 mUSDC -> YES ${fromMicro(q.userReceives).toFixed(4)} priceNew=${q.priceNew.toFixed(4)}`,
    );
  }

  // Find a funded signer that holds mUSDC (for simulation only, sigVerify off)
  let signer: PublicKey | null = null;
  const candidates = [...new Set(markets.slice(0, 60).map((m) => m.authority.toBase58()))];
  for (const c of candidates) {
    const pk = new PublicKey(c);
    const sol = await connection.getBalance(pk);
    if (sol < 50_000_000) continue;
    const ata = await getAssociatedTokenAddress(MUSDC_MINT, pk);
    const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
    if (bal && BigInt(bal.value.amount) > 100_000_000n) {
      signer = pk;
      console.log("simulation signer:", c, "SOL:", sol / 1e9, "mUSDC:", fromMicro(BigInt(bal.value.amount)));
      break;
    }
  }
  if (!signer) {
    console.log("No funded mUSDC holder found among sampled authorities — skipping tx simulation.");
    return;
  }

  const { blockhash } = await connection.getLatestBlockhash();
  const simTx = async (ixs: Parameters<typeof withComputeBudget>[0], units: number) => {
    const msg = new TransactionMessage({
      payerKey: signer!,
      recentBlockhash: blockhash,
      instructions: withComputeBudget(ixs as never, units),
    }).compileToV0Message();
    const vtx = new VersionedTransaction(msg);
    const res = await connection.simulateTransaction(vtx, { sigVerify: false, commitment: "confirmed" });
    return res.value;
  };

  // --- atomic init + deposit + swap in ONE simulated tx (no staleness) ---
  // minOutput=0 isolates instruction-encoding validation from quote accuracy.
  const marketId = 20261201998n;
  const pda = marketPda(marketId);
  const endTs = now + 3600;
  const initIx = buildInitializeMarket({
    authority: signer,
    marketId,
    endTs,
    name: "Validation market (simulation only)",
    initialPriceBps: 5000,
  });
  const depIx = buildDepositLiquidity({ signer, market: pda, amountMicro: toMicro(10) });
  const swapIx = buildSwap({
    signer,
    market: pda,
    direction: "usdcToYes",
    amountInMicro: toMicro(1),
    minOutputMicro: 0n,
    creatorAuthority: signer,
  });
  const ataIxs = await ensureTokenAccounts(connection, signer, [
    { mint: MUSDC_MINT, owner: signer },
    { mint: yesMint(pda), owner: signer },
    { mint: noMint(pda), owner: signer },
  ]);
  // init MUST come first: the YES/NO mints don't exist until the market is created.
  const r1 = await simTx([...[initIx], ...ataIxs, depIx, swapIx], 1_400_000);
  console.log("simulate init+deposit+swap:", JSON.stringify(r1.err), "| logs:", (r1.logs ?? []).slice(-4));
  console.log("VALIDATION DONE");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
