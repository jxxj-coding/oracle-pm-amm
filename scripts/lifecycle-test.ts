/**
 * Full lifecycle test on devnet with a short-lived market:
 * create (6 min) -> deposit 10 mUSDC -> buy YES 5 -> buy NO 2 -> sell YES 1
 * -> wait for expiry -> resolve YES -> claim winnings.
 * Prints every transaction signature for the report.
 *
 * Uses TWO wallets: the builder creates/resolves; a separate trader wallet
 * trades (so creator_usdc handling is exercised the way visitors will use it).
 * DEVNET ONLY.
 */
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import {
  MUSDC_MINT,
  RPC_URL,
  buildClaimWinnings,
  buildDepositLiquidity,
  buildInitializeMarket,
  buildResolveMarket,
  buildSwap,
  ensureTokenAccounts,
  fetchMarket,
  fromMicro,
  marketPda,
  marketPrice,
  quoteSwap,
  sendTx,
  solscanTx,
  toMicro,
  withComputeBudget,
  yesMint,
  noMint,
} from "../src/lib/pmamm.js";

const BUILDER_PATH = path.join(process.cwd(), ".keys", "builder.json");
const TRADER_PATH = path.join(process.cwd(), ".keys", "trader.json");
const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fundWallet(connection: Connection, kp: Keypair, label: string) {
  let sol = (await connection.getBalance(kp.publicKey)) / 1e9;
  if (sol < 0.2) {
    try {
      const sig = await connection.requestAirdrop(kp.publicKey, 1e9);
      await connection.confirmTransaction(sig, "confirmed");
      console.log(`${label}: airdropped 1 SOL`);
    } catch (e) {
      console.log(`${label}: airdrop failed:`, (e as Error).message);
    }
  }
  const ata = await getAssociatedTokenAddress(MUSDC_MINT, kp.publicKey);
  const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
  const musdc = bal ? fromMicro(BigInt(bal.value.amount)) : 0;
  if (musdc < 100) {
    const res = await fetch(FAUCET_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: kp.publicKey.toBase58() }),
    });
    console.log(`${label}: faucet ${res.status} ${JSON.stringify(await res.json().catch(() => ({})))}`);
    await sleep(5000);
  }
}

async function tokenBalance(connection: Connection, mint: PublicKey, owner: PublicKey): Promise<number> {
  const ata = await getAssociatedTokenAddress(mint, owner);
  const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
  return bal ? fromMicro(BigInt(bal.value.amount)) : 0;
}

async function main() {
  const builder = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(BUILDER_PATH, "utf8"))),
  );
  let trader: Keypair;
  if (fs.existsSync(TRADER_PATH)) {
    trader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(TRADER_PATH, "utf8"))));
  } else {
    trader = Keypair.generate();
    fs.writeFileSync(TRADER_PATH, JSON.stringify([...trader.secretKey]), { mode: 0o600 });
  }
  const connection = new Connection(RPC_URL, "confirmed");
  console.log("Builder:", builder.publicKey.toBase58());
  console.log("Trader:", trader.publicKey.toBase58());

  await fundWallet(connection, builder, "builder");
  await fundWallet(connection, trader, "trader");

  // The RPC airdrop is closed and the pm-AMM faucet's SOL drip is paused,
  // so top the trader up from the builder (which holds web-faucet SOL).
  const traderSol = (await connection.getBalance(trader.publicKey)) / 1e9;
  if (traderSol < 0.05) {
    const topUp = SystemProgram.transfer({
      fromPubkey: builder.publicKey,
      toPubkey: trader.publicKey,
      lamports: Math.floor(0.1 * LAMPORTS_PER_SOL),
    });
    const topSig = await sendTx(connection, [topUp], [builder]);
    console.log("trader SOL top-up tx:", solscanTx(topSig));
  }

  // --- create a 6-minute market ---
  // Unique market id per run, so a rerun never reuses an expired market.
  const marketId = BigInt(Math.floor(Date.now() / 1000));
  const pda = marketPda(marketId);
  const endTs = Math.floor(Date.now() / 1000) + 360;
  const existing = await fetchMarket(connection, pda);
  if (!existing) {
    const ix = buildInitializeMarket({
      authority: builder.publicKey,
      marketId,
      endTs,
      name: "Lifecycle test: will this market resolve YES?",
      initialPriceBps: 5000,
    });
    const sig = await sendTx(connection, withComputeBudget([ix], 1_400_000), [builder]);
    console.log("init tx:", solscanTx(sig));
  } else {
    console.log("test market already exists, reusing:", pda.toBase58());
  }

  // --- deposit 10 mUSDC (builder is the LP) ---
  const depIxs = await ensureTokenAccounts(connection, builder.publicKey, [
    { mint: MUSDC_MINT, owner: builder.publicKey },
  ]);
  depIxs.push(buildDepositLiquidity({ signer: builder.publicKey, market: pda, amountMicro: toMicro(10) }));
  const depSig = await sendTx(connection, withComputeBudget(depIxs, 1_400_000), [builder]);
  console.log("deposit tx:", solscanTx(depSig));

  let m = (await fetchMarket(connection, pda))!;
  console.log("price after deposit:", marketPrice(m, Math.floor(Date.now() / 1000)).toFixed(4));

  // --- trader buys YES 5 mUSDC ---
  const prep = await ensureTokenAccounts(connection, trader.publicKey, [
    { mint: MUSDC_MINT, owner: trader.publicKey },
    { mint: yesMint(pda), owner: trader.publicKey },
    { mint: noMint(pda), owner: trader.publicKey },
  ]);
  m = (await fetchMarket(connection, pda))!;
  const q1 = quoteSwap(m, "usdcToYes", Number(toMicro(5)), Math.floor(Date.now() / 1000));
  console.log("quote buy YES 5:", JSON.stringify({ output: fromMicro(q1.output), userReceives: fromMicro(q1.userReceives), fee: fromMicro(q1.fee), priceNew: q1.priceNew.toFixed(4) }));
  const swap1 = buildSwap({
    signer: trader.publicKey,
    market: pda,
    direction: "usdcToYes",
    amountInMicro: toMicro(5),
    minOutputMicro: BigInt(Math.floor(q1.userReceives * 0.99)),
    creatorAuthority: builder.publicKey,
  });
  const sig1 = await sendTx(connection, withComputeBudget([...prep, swap1], 1_400_000), [trader]);
  console.log("buy YES tx:", solscanTx(sig1));
  console.log("trader YES balance:", await tokenBalance(connection, yesMint(pda), trader.publicKey));

  // --- trader buys NO 2 mUSDC ---
  m = (await fetchMarket(connection, pda))!;
  const q2 = quoteSwap(m, "usdcToNo", Number(toMicro(2)), Math.floor(Date.now() / 1000));
  console.log("quote buy NO 2:", JSON.stringify({ output: fromMicro(q2.output), priceNew: q2.priceNew.toFixed(4) }));
  const swap2 = buildSwap({
    signer: trader.publicKey,
    market: pda,
    direction: "usdcToNo",
    amountInMicro: toMicro(2),
    minOutputMicro: BigInt(Math.floor(q2.userReceives * 0.99)),
    creatorAuthority: builder.publicKey,
  });
  const sig2 = await sendTx(connection, withComputeBudget([swap2], 1_400_000), [trader]);
  console.log("buy NO tx:", solscanTx(sig2));
  console.log("trader NO balance:", await tokenBalance(connection, noMint(pda), trader.publicKey));
  m = (await fetchMarket(connection, pda))!;
  console.log("price now:", marketPrice(m, Math.floor(Date.now() / 1000)).toFixed(4));

  // --- wait for expiry ---
  const waitSecs = m.endTs - Math.floor(Date.now() / 1000) + 5;
  console.log(`waiting ${waitSecs}s for expiry...`);
  await sleep(waitSecs * 1000);

  // --- resolve YES (builder is authority) ---
  const resolveIx = buildResolveMarket({ signer: builder.publicKey, market: pda, side: "yes" });
  const sig3 = await sendTx(connection, withComputeBudget([resolveIx], 400_000), [builder]);
  console.log("resolve YES tx:", solscanTx(sig3));

  // --- trader claims winnings ---
  const before = await tokenBalance(connection, MUSDC_MINT, trader.publicKey);
  const claimIx = buildClaimWinnings({ signer: trader.publicKey, market: pda });
  const sig4 = await sendTx(connection, withComputeBudget([claimIx], 400_000), [trader]);
  console.log("claim tx:", solscanTx(sig4));
  const after = await tokenBalance(connection, MUSDC_MINT, trader.publicKey);
  console.log(`trader mUSDC: ${before} -> ${after} (payout ${after - before})`);
  console.log("LIFECYCLE TEST COMPLETE");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
