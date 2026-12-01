/**
 * Resolve a curated market: `npm run resolve -- <marketPda> <yes|no>`
 * Signer is the builder (market authority). DEVNET ONLY.
 */
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  RPC_URL,
  buildResolveMarket,
  fetchMarket,
  sendTx,
  solscanTx,
  withComputeBudget,
} from "../src/lib/pmamm.js";

async function main() {
  const [pdaStr, side] = process.argv.slice(2);
  if (!pdaStr || (side !== "yes" && side !== "no")) {
    console.log("usage: npm run resolve -- <marketPda> <yes|no>");
    process.exit(1);
  }
  const builder = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(path.join(process.cwd(), ".keys", "builder.json"), "utf8"))),
  );
  const connection = new Connection(RPC_URL, "confirmed");
  const pda = new PublicKey(pdaStr);
  const m = await fetchMarket(connection, pda);
  if (!m) {
    console.log("market not found:", pdaStr);
    process.exit(1);
  }
  console.log("Resolving:", m.name, "->", side.toUpperCase());
  const ix = buildResolveMarket({ signer: builder.publicKey, market: pda, side });
  const sig = await sendTx(connection, withComputeBudget([ix], 400_000), [builder]);
  console.log("resolve tx:", solscanTx(sig));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
