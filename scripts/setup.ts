/**
 * Operator setup: create/load the builder keypair, fund it with devnet SOL
 * (public airdrop) and mock USDC (public pm-AMM faucet, documented in the
 * repo's DEVNET.md), and make sure the DAO fee ATA exists.
 *
 * DEVNET ONLY. The keypair is a throwaway test key — never use it on mainnet.
 */
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import {
  MUSDC_MINT,
  PROTOCOL_DAO,
  RPC_URL,
  ensureTokenAccounts,
  fromMicro,
  marketVault,
  solscanAccount,
} from "../src/lib/pmamm.js";

const KEYS_DIR = path.join(process.cwd(), ".keys");
const BUILDER_PATH = path.join(KEYS_DIR, "builder.json");
const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

async function main() {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  let builder: Keypair;
  if (fs.existsSync(BUILDER_PATH)) {
    builder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(BUILDER_PATH, "utf8"))));
    console.log("Loaded existing builder keypair");
  } else {
    builder = Keypair.generate();
    fs.writeFileSync(BUILDER_PATH, JSON.stringify([...builder.secretKey]), { mode: 0o600 });
    console.log("Generated new builder keypair (stored 0600 at .keys/builder.json)");
  }
  const connection = new Connection(RPC_URL, "confirmed");
  console.log("Builder:", builder.publicKey.toBase58());
  console.log("Explorer:", solscanAccount(builder.publicKey.toBase58()));

  // --- devnet SOL via public airdrop ---
  let sol = (await connection.getBalance(builder.publicKey)) / LAMPORTS_PER_SOL;
  console.log("SOL balance:", sol);
  if (sol < 0.5) {
    try {
      const sig = await connection.requestAirdrop(builder.publicKey, 1 * LAMPORTS_PER_SOL);
      await connection.confirmTransaction(sig, "confirmed");
      sol = (await connection.getBalance(builder.publicKey)) / LAMPORTS_PER_SOL;
      console.log("Airdropped 1 SOL. Balance now:", sol);
    } catch (e) {
      console.log("Airdrop failed (rate-limited?):", (e as Error).message);
    }
  }

  // --- mock USDC via the public pm-AMM faucet (DEVNET.md) ---
  const ata = await getAssociatedTokenAddress(MUSDC_MINT, builder.publicKey);
  let musdc = 0;
  try {
    const bal = await connection.getTokenAccountBalance(ata);
    musdc = fromMicro(BigInt(bal.value.amount));
  } catch {
    musdc = 0;
  }
  console.log("mUSDC balance:", musdc);
  if (musdc < 500) {
    const res = await fetch(FAUCET_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: builder.publicKey.toBase58() }),
    });
    const body = await res.json().catch(() => ({}));
    console.log("Faucet response:", res.status, JSON.stringify(body));
    if (!res.ok) {
      console.log("Faucet claim failed — wait out the rate limit (1/wallet/hour) and re-run.");
    } else {
      await new Promise((r) => setTimeout(r, 5000));
      try {
        const bal = await connection.getTokenAccountBalance(ata);
        console.log("mUSDC balance now:", fromMicro(BigInt(bal.value.amount)));
      } catch {
        console.log("mUSDC ATA not found after faucet — check the faucet response above.");
      }
    }
  }

  // --- DAO fee ATA must exist or every swap fails ---
  const daoAta = await getAssociatedTokenAddress(MUSDC_MINT, PROTOCOL_DAO, true);
  const daoInfo = await connection.getAccountInfo(daoAta);
  console.log("DAO mUSDC ATA:", daoAta.toBase58(), "exists:", !!daoInfo);
  if (!daoInfo) {
    const ixs = await ensureTokenAccounts(connection, builder.publicKey, [
      { mint: MUSDC_MINT, owner: PROTOCOL_DAO, allowOffCurve: true },
    ]);
    if (ixs.length > 0) {
      const { sendTx } = await import("../src/lib/pmamm.js");
      const sig = await sendTx(connection, ixs, [builder]);
      console.log("Created DAO ATA. tx:", sig);
    }
  }

  console.log("Setup done.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
