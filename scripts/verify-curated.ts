import { Connection, PublicKey } from "@solana/web3.js";
import { fetchMarket, marketPrice } from "../src/lib/pmamm.js";
import fs from "node:fs";

const conn = new Connection("https://api.devnet.solana.com", "confirmed");
const curated = JSON.parse(fs.readFileSync("src/curated-markets.json", "utf8"));
const now = Math.floor(Date.now() / 1000);
for (const c of curated) {
  const m = await fetchMarket(conn, new PublicKey(c.pda));
  console.log(
    c.name.slice(0, 45),
    "| exists:", !!m,
    "| price:", m ? marketPrice(m, now).toFixed(3) : "-",
    "| ends:", m ? new Date(m.endTs * 1000).toISOString() : "-",
    "| winningSide:", m ? m.winningSide : "-",
  );
}
