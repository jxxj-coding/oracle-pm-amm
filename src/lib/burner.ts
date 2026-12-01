/**
 * Burner wallet for demo trading: a throwaway devnet-only keypair stored in
 * localStorage, funded with test mUSDC from the public pm-AMM faucet
 * (documented in the repo's DEVNET.md). Nothing here has real value.
 */
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import { MUSDC_MINT, fromMicro, noMint, yesMint } from "./pmamm";

const STORAGE_KEY = "oracle-burner-v1";
const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

export interface FaucetResult {
  ok: boolean;
  message: string;
}

export function loadOrCreateBurner(): Keypair {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const secret = Uint8Array.from(JSON.parse(raw) as number[]);
      if (secret.length === 64) return Keypair.fromSecretKey(secret);
    }
  } catch {
    // corrupted storage — fall through and generate a fresh wallet
  }
  const kp = Keypair.generate();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...kp.secretKey]));
  } catch {
    // storage unavailable (private mode) — wallet lives only for this session
  }
  return kp;
}

export function resetBurner(): Keypair {
  localStorage.removeItem(STORAGE_KEY);
  return loadOrCreateBurner();
}

/** Claim 1,000 test mUSDC (+ a SOL drip when the faucet has reserve). */
export async function claimFaucet(wallet: PublicKey): Promise<FaucetResult> {
  const res = await fetch(FAUCET_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: wallet.toBase58(), role: "player" }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg = typeof body.error === "string" ? body.error : `Faucet refused (${res.status}).`;
    return { ok: false, message: msg };
  }
  const sol = typeof body.sol === "number" ? body.sol : 0;
  return {
    ok: true,
    message: `Received 1,000 test mUSDC${sol > 0 ? ` + ${sol} SOL for fees` : " (no SOL drip — faucet reserve low, get SOL from faucet.solana.com)"}.`,
  };
}

export interface WalletBalances {
  sol: number;
  musdc: number;
  yes: number;
  no: number;
}

export async function fetchBalances(
  connection: Connection,
  owner: PublicKey,
  marketPda?: PublicKey,
): Promise<WalletBalances> {
  const sol = (await connection.getBalance(owner)) / LAMPORTS_PER_SOL;
  const tokenBal = async (mint: PublicKey): Promise<number> => {
    const ata = await getAssociatedTokenAddress(mint, owner);
    const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
    return bal ? fromMicro(BigInt(bal.value.amount)) : 0;
  };
  const musdc = await tokenBal(MUSDC_MINT);
  let yes = 0;
  let no = 0;
  if (marketPda) {
    yes = await tokenBal(yesMint(marketPda));
    no = await tokenBal(noMint(marketPda));
  }
  return { sol, musdc, yes, no };
}
