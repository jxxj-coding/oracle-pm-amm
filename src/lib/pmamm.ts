/**
 * Oracle — minimal hand-written client for the $PREDICT pm-AMM program.
 *
 * The client is built directly from the program's publicly documented
 * interface (program ID, PDA seeds, instruction account lists, Market
 * account layout, and the Paradigm pm-AMM paper formulas) using only the
 * generic Solana libraries (@solana/web3.js, @solana/spl-token).
 *
 * DEVNET ONLY. Collateral is mock USDC (mUSDC) — nothing here has real value.
 *
 * Program: GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y
 * Collateral (devnet): 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddress,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const MUSDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
export const METAPLEX_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const SYSVAR_RENT_PUBKEY = new PublicKey("SysvarRent111111111111111111111111111111111");
export const RPC_URL = "https://api.devnet.solana.com";

export const SWAP_FEE_BPS = 200;
export const USDC_DECIMALS = 6;

/** Anchor instruction discriminators: sha256("global:<name>")[0..8]. */
const DISCRIMINATORS: Record<string, number[]> = {
  initializeMarket: [35, 35, 189, 193, 155, 48, 170, 203],
  depositLiquidity: [245, 99, 59, 25, 151, 71, 233, 249],
  swap: [248, 198, 158, 145, 225, 117, 135, 200],
  resolveMarket: [155, 23, 80, 173, 46, 74, 23, 239],
  claimWinnings: [161, 215, 24, 59, 14, 236, 242, 221],
};
const MARKET_DISCRIMINATOR = Buffer.from([219, 190, 213, 55, 0, 227, 198, 154]);

// ---------------------------------------------------------------------------
// PDA helpers
// ---------------------------------------------------------------------------

const seed = (s: string) => Buffer.from(s, "utf8");

function u64LE(n: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

export function marketPda(marketId: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([seed("market"), u64LE(marketId)], PROGRAM_ID)[0];
}
export function yesMint(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([seed("yes_mint"), market.toBuffer()], PROGRAM_ID)[0];
}
export function noMint(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([seed("no_mint"), market.toBuffer()], PROGRAM_ID)[0];
}
export function marketVault(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([seed("vault"), market.toBuffer()], PROGRAM_ID)[0];
}
export function lpPosition(market: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [seed("lp"), market.toBuffer(), owner.toBuffer()],
    PROGRAM_ID,
  )[0];
}
export function metadataPda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [seed("metadata"), METAPLEX_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    METAPLEX_PROGRAM_ID,
  )[0];
}

// ---------------------------------------------------------------------------
// Market account decoding (443-byte layout, see state.rs)
// ---------------------------------------------------------------------------

export interface MarketInfo {
  pda: PublicKey;
  authority: PublicKey;
  marketId: bigint;
  collateralMint: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  startTs: number;
  endTs: number;
  /** L_0, Q64.64 fixed point, as a float (token units). */
  lZero: number;
  reserveYes: number;
  reserveNo: number;
  lastAccrualTs: number;
  totalLpShares: number;
  resolved: boolean;
  /** 0 = unresolved, 1 = YES, 2 = NO */
  winningSide: number;
  name: string;
  initialPriceBps: number;
  group: PublicKey;
}

/** Convert a Q64.64 (u128 bits) value to a float. Reserves are non-negative. */
export function i80f48ToNumber(bits: bigint): number {
  const hi = bits >> 64n;
  const lo = bits & ((1n << 64n) - 1n);
  return Number(hi) + Number(lo) / 18446744073709551616;
}

export function decodeMarket(pda: PublicKey, data: Buffer): MarketInfo | null {
  if (data.length < 443) return null;
  if (!data.subarray(0, 8).equals(MARKET_DISCRIMINATOR)) return null;
  let o = 8;
  const pk = () => {
    const v = new PublicKey(data.subarray(o, o + 32));
    o += 32;
    return v;
  };
  const u64 = () => {
    const v = data.readBigUInt64LE(o);
    o += 8;
    return v;
  };
  const i64 = () => {
    const v = Number(data.readBigInt64LE(o));
    o += 8;
    return v;
  };
  const u128 = () => {
    const v = data.readBigUInt64LE(o) | (data.readBigUInt64LE(o + 8) << 64n);
    o += 16;
    return v;
  };
  const u8 = () => data[o++];
  const u16 = () => {
    const v = data.readUInt16LE(o);
    o += 2;
    return v;
  };

  const authority = pk();
  const marketId = u64();
  const collateralMint = pk();
  const yesMintPk = pk();
  const noMintPk = pk();
  const vault = pk();
  const startTs = i64();
  const endTs = i64();
  const lZero = i80f48ToNumber(u128());
  const reserveYes = i80f48ToNumber(u128());
  const reserveNo = i80f48ToNumber(u128());
  const lastAccrualTs = i64();
  u128(); // cum_yes_per_share
  u128(); // cum_no_per_share
  u64(); // total_yes_distributed
  u64(); // total_no_distributed
  const totalLpShares = i80f48ToNumber(u128());
  const resolved = u8() === 1;
  const winningSide = u8();
  u8(); // bump
  const nameBytes = data.subarray(o, o + 64);
  o += 64;
  const name = Buffer.from(nameBytes).toString("utf8").replace(/\0.*$/s, "");
  const initialPriceBps = u16();
  const group = pk();
  // unclaimed_excess_yes/no (u64 x2) + 14 padding bytes follow; not needed.

  return {
    pda,
    authority,
    marketId,
    collateralMint,
    yesMint: yesMintPk,
    noMint: noMintPk,
    vault,
    startTs,
    endTs,
    lZero,
    reserveYes,
    reserveNo,
    lastAccrualTs,
    totalLpShares,
    resolved,
    winningSide,
    name,
    initialPriceBps,
    group,
  };
}

/** Fetch every Market account on devnet (dataSize 443 filter). */
export async function fetchAllMarkets(connection: Connection): Promise<MarketInfo[]> {
  const accounts = await connection.getProgramAccounts(PROGRAM_ID, {
    filters: [{ dataSize: 443 }],
  });
  const out: MarketInfo[] = [];
  for (const a of accounts) {
    const m = decodeMarket(a.pubkey, a.account.data as Buffer);
    if (m) out.push(m);
  }
  return out;
}

export async function fetchMarket(
  connection: Connection,
  pda: PublicKey,
): Promise<MarketInfo | null> {
  const info = await connection.getAccountInfo(pda);
  if (!info) return null;
  return decodeMarket(pda, info.data as Buffer);
}

// ---------------------------------------------------------------------------
// pm-AMM math (float64 port of the Paradigm paper formulas)
// ---------------------------------------------------------------------------

const SQRT_2PI = Math.sqrt(2 * Math.PI);

export function phi(z: number): number {
  return Math.exp((-z * z) / 2) / SQRT_2PI;
}

/** Standard normal CDF via the Abramowitz–Stegun erf approximation. */
export function capitalPhi(z: number): number {
  // erf(x) approximation, |ε| < 1.5e-7
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

/** Inverse standard normal CDF (Acklam's algorithm, ~1e-9 accuracy). */
export function capitalPhiInv(p: number): number {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239e0];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let q: number;
  let r: number;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p > pHigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return (
      -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  q = p - 0.5;
  r = q * q;
  return (
    (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

export function lEffective(lZero: number, timeRemainingSecs: number): number {
  return lZero * Math.sqrt(Math.max(timeRemainingSecs, 0));
}

/** Reserves from price: paper eq. (5) & (6). */
export function reservesFromPrice(price: number, lEff: number): [number, number] {
  const u = capitalPhiInv(price);
  const base = u * price + phi(u);
  return [lEff * (base - u), lEff * base];
}

export function priceFromReserves(x: number, y: number, lEff: number): number {
  if (lEff <= 0) return 0.5;
  return capitalPhi((y - x) / lEff);
}

function xyFromU(u: number, lEff: number): [number, number] {
  const base = u * capitalPhi(u) + phi(u);
  return [lEff * (base - u), lEff * base];
}

function findXFromY(yTarget: number, lEff: number): number {
  let lo = -10;
  let hi = 10;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const [, yMid] = xyFromU(mid, lEff);
    if (yMid < yTarget) lo = mid;
    else hi = mid;
  }
  const [x] = xyFromU((lo + hi) / 2, lEff);
  return x;
}

function findYFromX(xTarget: number, lEff: number): number {
  let lo = -10;
  let hi = 10;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const [xMid] = xyFromU(mid, lEff);
    // x decreases in u
    if (xMid > xTarget) lo = mid;
    else hi = mid;
  }
  const [, y] = xyFromU((lo + hi) / 2, lEff);
  return y;
}

export type SwapDirection =
  | "usdcToYes"
  | "usdcToNo"
  | "yesToUsdc"
  | "noToUsdc"
  | "yesToNo"
  | "noToYes";

const DIRECTION_INDEX: Record<SwapDirection, number> = {
  usdcToYes: 0,
  usdcToNo: 1,
  yesToUsdc: 2,
  noToUsdc: 3,
  yesToNo: 4,
  noToYes: 5,
};

/**
 * Apply the dC_t accrual to stored reserves (price unchanged, reserves scale
 * with L_eff). Mirrors compute_accrual in accrual.rs.
 */
export function accruedReserves(m: MarketInfo, nowSecs: number): [number, number] {
  if (m.resolved || m.lZero <= 0 || m.totalLpShares <= 0) return [m.reserveYes, m.reserveNo];
  const clampedNow = Math.min(nowSecs, m.endTs);
  const dt = clampedNow - m.lastAccrualTs;
  if (dt <= 0) return [m.reserveYes, m.reserveNo];
  const tRemNew = m.endTs - clampedNow;
  if (tRemNew <= 0) return [0, 0];
  const lEffOld = lEffective(m.lZero, m.endTs - m.lastAccrualTs);
  const lEffNew = lEffective(m.lZero, tRemNew);
  const rawPrice = priceFromReserves(m.reserveYes, m.reserveNo, lEffOld);
  const price = Math.min(0.999, Math.max(0.001, rawPrice));
  return reservesFromPrice(price, lEffNew);
}

/** Current YES price of a market (accrual-aware). */
export function marketPrice(m: MarketInfo, nowSecs: number): number {
  if (m.lZero <= 0 || m.totalLpShares <= 0) {
    return m.initialPriceBps > 0 ? m.initialPriceBps / 10000 : 0.5;
  }
  const [x, y] = accruedReserves(m, nowSecs);
  const lEff = lEffective(m.lZero, Math.max(m.endTs - nowSecs, 1));
  return priceFromReserves(x, y, lEff);
}

export interface SwapQuote {
  /** Gross output in raw micro-units of the output token. */
  output: number;
  /** What the user actually receives after the 2% USDC-leg fee. */
  userReceives: number;
  /** Fee charged, raw micro-units. */
  fee: number;
  /** New YES price after the trade. */
  priceNew: number;
}

/**
 * Off-chain swap quote. `amountInMicro` is raw 6-decimal units of the input
 * token. Mirrors compute_swap_output + the 2% USDC-leg fee.
 */
export function quoteSwap(
  m: MarketInfo,
  direction: SwapDirection,
  amountInMicro: number,
  nowSecs: number,
): SwapQuote {
  const [x, y] = accruedReserves(m, nowSecs);
  const lEff = lEffective(m.lZero, Math.max(m.endTs - nowSecs, 1));
  const isUsdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const isUsdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = isUsdcIn ? Math.floor((amountInMicro * SWAP_FEE_BPS) / 10000) : 0;
  const delta = amountInMicro - feeIn; // net input that trades on the curve

  let output = 0;
  let priceNew = marketPrice(m, nowSecs);
  if (lEff > 0 && delta > 0) {
    let xNew = x;
    let yNew = y;
    switch (direction) {
      case "usdcToYes": {
        const yn = y + delta;
        const xn = findXFromY(yn, lEff);
        output = delta + (x - xn);
        xNew = xn;
        yNew = yn;
        break;
      }
      case "usdcToNo": {
        const xn = x + delta;
        const yn = findYFromX(xn, lEff);
        output = delta + (y - yn);
        xNew = xn;
        yNew = yn;
        break;
      }
      case "yesToUsdc": {
        const z = Math.min(5.9, Math.max(-5.9, (y - x - delta) / lEff));
        [xNew, yNew] = xyFromU(z, lEff);
        output = y - yNew;
        break;
      }
      case "noToUsdc": {
        const z = Math.min(5.9, Math.max(-5.9, (y - x + delta) / lEff));
        [xNew, yNew] = xyFromU(z, lEff);
        output = x - xNew;
        break;
      }
      case "yesToNo": {
        const xn = x + delta;
        const yn = findYFromX(xn, lEff);
        output = y - yn;
        xNew = xn;
        yNew = yn;
        break;
      }
      case "noToYes": {
        const yn = y + delta;
        const xn = findXFromY(yn, lEff);
        output = x - xn;
        xNew = xn;
        yNew = yn;
        break;
      }
    }
    output = Math.max(0, Math.floor(output));
    priceNew = priceFromReserves(xNew, yNew, lEff);
  }
  const feeOut = isUsdcOut ? Math.floor((output * SWAP_FEE_BPS) / 10000) : 0;
  const fee = feeIn + feeOut;
  return { output, userReceives: Math.max(0, output - feeOut), fee, priceNew };
}

// ---------------------------------------------------------------------------
// Instruction builders (Borsh args + Anchor discriminators)
// ---------------------------------------------------------------------------

function disc(name: keyof typeof DISCRIMINATORS): Buffer {
  return Buffer.from(DISCRIMINATORS[name]);
}

function borshU64(n: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}
function borshI64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n));
  return b;
}
function borshU16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function borshString(s: string): Buffer {
  const body = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
}

export function buildInitializeMarket(args: {
  authority: PublicKey;
  marketId: bigint;
  endTs: number;
  name: string;
  initialPriceBps: number;
  collateralMint?: PublicKey;
}): TransactionInstruction {
  const market = marketPda(args.marketId);
  const ym = yesMint(market);
  const nm = noMint(market);
  const collateralMint = args.collateralMint ?? MUSDC_MINT;
  const data = Buffer.concat([
    disc("initializeMarket"),
    borshU64(args.marketId),
    borshI64(args.endTs),
    borshString(args.name),
    borshU16(args.initialPriceBps),
  ]);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: args.authority, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: collateralMint, isSigner: false, isWritable: false },
      { pubkey: ym, isSigner: false, isWritable: true },
      { pubkey: nm, isSigner: false, isWritable: true },
      { pubkey: marketVault(market), isSigner: false, isWritable: true },
      { pubkey: metadataPda(ym), isSigner: false, isWritable: true },
      { pubkey: metadataPda(nm), isSigner: false, isWritable: true },
      { pubkey: METAPLEX_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildDepositLiquidity(args: {
  signer: PublicKey;
  market: PublicKey;
  /** Raw micro-units of collateral (6 decimals). */
  amountMicro: bigint | number;
}): TransactionInstruction {
  const data = Buffer.concat([disc("depositLiquidity"), borshU64(args.amountMicro)]);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: args.signer, isSigner: true, isWritable: true },
      { pubkey: args.market, isSigner: false, isWritable: true },
      { pubkey: MUSDC_MINT, isSigner: false, isWritable: false },
      { pubkey: marketVault(args.market), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(MUSDC_MINT, args.signer), isSigner: false, isWritable: true },
      { pubkey: lpPosition(args.market, args.signer), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildSwap(args: {
  signer: PublicKey;
  market: PublicKey;
  direction: SwapDirection;
  amountInMicro: bigint | number;
  minOutputMicro: bigint | number;
  /** Market authority (fee receiver). Defaults to the market's authority. */
  creatorAuthority: PublicKey;
}): TransactionInstruction {
  const ym = yesMint(args.market);
  const nm = noMint(args.market);
  const data = Buffer.concat([
    disc("swap"),
    Buffer.from([DIRECTION_INDEX[args.direction]]),
    borshU64(args.amountInMicro),
    borshU64(args.minOutputMicro),
  ]);
  // creator_usdc: omitted (program id placeholder) when the swapper IS the
  // creator, otherwise the creator's collateral ATA.
  const creatorUsdc = args.creatorAuthority.equals(args.signer)
    ? PROGRAM_ID
    : getAssociatedTokenAddressSync(MUSDC_MINT, args.creatorAuthority, true);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: args.signer, isSigner: true, isWritable: true },
      { pubkey: args.market, isSigner: false, isWritable: true },
      { pubkey: MUSDC_MINT, isSigner: false, isWritable: false },
      { pubkey: ym, isSigner: false, isWritable: true },
      { pubkey: nm, isSigner: false, isWritable: true },
      { pubkey: marketVault(args.market), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(MUSDC_MINT, args.signer), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(ym, args.signer), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(nm, args.signer), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(MUSDC_MINT, PROTOCOL_DAO, true), isSigner: false, isWritable: true },
      { pubkey: creatorUsdc, isSigner: false, isWritable: creatorUsdc !== PROGRAM_ID },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildResolveMarket(args: {
  signer: PublicKey;
  market: PublicKey;
  side: "yes" | "no";
}): TransactionInstruction {
  const data = Buffer.concat([
    disc("resolveMarket"),
    Buffer.from([args.side === "yes" ? 0 : 1]),
  ]);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: args.signer, isSigner: true, isWritable: false },
      { pubkey: args.market, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function buildClaimWinnings(args: {
  signer: PublicKey;
  market: PublicKey;
}): TransactionInstruction {
  const ym = yesMint(args.market);
  const nm = noMint(args.market);
  const data = Buffer.concat([disc("claimWinnings"), borshU64(1)]);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: args.signer, isSigner: true, isWritable: true },
      { pubkey: args.market, isSigner: false, isWritable: false },
      { pubkey: MUSDC_MINT, isSigner: false, isWritable: false },
      { pubkey: ym, isSigner: false, isWritable: true },
      { pubkey: nm, isSigner: false, isWritable: true },
      { pubkey: marketVault(args.market), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(ym, args.signer), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(nm, args.signer), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(MUSDC_MINT, args.signer), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// ---------------------------------------------------------------------------
// Transaction helpers
// ---------------------------------------------------------------------------

export function withComputeBudget(
  ixs: TransactionInstruction[],
  units: number,
): TransactionInstruction[] {
  return [ComputeBudgetProgram.setComputeUnitLimit({ units }), ...ixs];
}

/** Prepend create-ATA instructions for any of the given (mint, owner) pairs that don't exist yet. */
export async function ensureTokenAccounts(
  connection: Connection,
  payer: PublicKey,
  pairs: { mint: PublicKey; owner: PublicKey; allowOffCurve?: boolean }[],
): Promise<TransactionInstruction[]> {
  const ixs: TransactionInstruction[] = [];
  for (const p of pairs) {
    const ata = getAssociatedTokenAddressSync(p.mint, p.owner, p.allowOffCurve ?? false);
    const info = await connection.getAccountInfo(ata);
    if (!info) {
      ixs.push(
        createAssociatedTokenAccountInstruction(payer, ata, p.owner, p.mint),
      );
    }
  }
  return ixs;
}

export async function sendTx(
  connection: Connection,
  ixs: TransactionInstruction[],
  signers: Keypair[],
): Promise<string> {
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction();
  tx.add(...ixs);
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const raw = tx.serialize();
  const sig = await connection.sendRawTransaction(raw, {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });
  // Confirm by HTTP polling, not websocket subscription: on some networks
  // the RPC websocket is unreliable, and ws-based confirmation can report
  // a transaction that actually landed as "expired". Poll the signature
  // status, rebroadcast while the blockhash is still valid, and fail early
  // once it can never land.
  const deadline = Date.now() + 180_000;
  let lastRebroadcast = Date.now();
  for (;;) {
    const { value } = await connection.getSignatureStatus(sig);
    if (value) {
      if (value.err) {
        throw new Error(
          `tx ${sig} failed on-chain: ${JSON.stringify(value.err)}`,
        );
      }
      if (
        value.confirmationStatus === "confirmed" ||
        value.confirmationStatus === "finalized"
      ) {
        return sig;
      }
    }
    if (Date.now() > deadline) {
      throw new Error(`tx ${sig} not confirmed within 180s`);
    }
    if (Date.now() - lastRebroadcast > 15_000) {
      lastRebroadcast = Date.now();
      const height = await connection.getBlockHeight("confirmed");
      if (height > lastValidBlockHeight) {
        throw new Error(
          `tx ${sig} expired: block height ${height} passed last valid ${lastValidBlockHeight} without landing`,
        );
      }
      await connection
        .sendRawTransaction(raw, { skipPreflight: true })
        .catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export function solscanTx(sig: string): string {
  return `https://solscan.io/tx/${sig}?cluster=devnet`;
}
export function solscanAccount(addr: string): string {
  return `https://solscan.io/account/${addr}?cluster=devnet`;
}

/** Human USDC -> raw micro-units. */
export function toMicro(usdc: number): bigint {
  return BigInt(Math.round(usdc * 1_000_000));
}
/** Raw micro-units -> human USDC. */
export function fromMicro(micro: number | bigint): number {
  return Number(micro) / 1_000_000;
}
