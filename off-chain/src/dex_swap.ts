/**
 * Preprod DEX swap — Minswap V2 pools + batcher orders (Relay-style multi-venue quotes).
 *
 * `@minswap/sdk` cannot load against Lucid Evolution (missing `Addresses` export), so this
 * module reimplements the Minswap V2 swap-exact-in path with Mesh + Blockfrost HTTP.
 */

import { sha3_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { addressToData } from "@contracts-library/meshjs";
import {
  BlockfrostProvider,
  type Data,
  deserializeDatum,
  mConStr0,
  mConStr1,
  MeshWallet,
  metadata,
  output,
  resolvePaymentKeyHash,
  TxBuilder,
} from "@meshsdk/core";

import {
  inspectTxMetrics,
  type PreparedTransfer,
} from "./cetone.js";
import {
  PREPROD_STABLECOINS,
  findPreprodStable,
} from "./preprod_market.js";

/** Venue ids shown in the Relay-style DEX picker. */
export type DexVenueId = "auto" | "minswap-v2";

export type DexToken = {
  unit: string;
  policyId: string;
  assetNameHex: string;
  ticker: string;
  name: string;
  decimals: number;
  venues: Array<Exclude<DexVenueId, "auto">>;
};

export type DexRoute = {
  venue: Exclude<DexVenueId, "auto">;
  venueLabel: string;
  amountOut: bigint;
  minAmountOut: bigint;
  priceImpactBps: number;
  feeLovelace: bigint;
  lpAssetUnit: string;
  direction: 0 | 1;
  reserveIn: bigint;
  reserveOut: bigint;
  tradingFeeNumerator: bigint;
};

export type DexQuote = {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  slippageBps: number;
  preferredDex: DexVenueId;
  best: DexRoute | null;
  routes: DexRoute[];
};

const LOVELACE = "lovelace";
const FIXED_DEPOSIT_ADA = 2_000_000n;
const BATCHER_FEE_SWAP_EXACT_IN = 2_000_000n;
const TRADING_FEE_DENOMINATOR = 10_000n;
const DEFAULT_SLIPPAGE_BPS = 100; // 1%

/** Minswap V2 Preprod (NetworkId.TESTNET) constants from @minswap/sdk. */
const MINSWAP_V2_PREPROD = {
  poolAuthenAsset:
    "d6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b4d5350",
  lpPolicyId: "d6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b",
  poolScriptHashBech32:
    "script166afkagfatyxv2y075rj62scypdv2mm5f0yzmnvq3ju0uqqmszv",
  orderScriptHash: "da9525463841173ad1230b1d5a1b5d0a3116bbdeb4412327148a1b7a",
  orderEnterpriseAddress:
    "addr_test1wrdf2f2x8pq3wwk3yv936ksmt59rz94mm66yzge8zj9pk7s0kjph3",
} as const;

const METADATA_SWAP_EXACT_IN = "SDK Minswap: Swap Exact In Order";

export type BlockfrostGetter = (path: string) => Promise<unknown>;

type PoolSnapshot = {
  assetA: string;
  assetB: string;
  reserveA: bigint;
  reserveB: bigint;
  feeANumerator: bigint;
  feeBNumerator: bigint;
  lpAssetUnit: string;
};

type AssetMeta = {
  decimals: number;
  ticker: string;
  name: string;
};

let poolCache: { at: number; pools: PoolSnapshot[] } | null = null;
const POOL_CACHE_MS = 45_000;
const metaCache = new Map<string, AssetMeta>();

function sha3Hex(hex: string): string {
  return bytesToHex(sha3_256(hexToBytes(hex)));
}

function assetFromUnit(unit: string): { policyId: string; tokenName: string } {
  if (!unit || unit === LOVELACE) return { policyId: "", tokenName: "" };
  return { policyId: unit.slice(0, 56), tokenName: unit.slice(56) };
}

function unitFromParts(policyId: string, tokenName: string): string {
  if (!policyId && !tokenName) return LOVELACE;
  return policyId + tokenName;
}

function normalizePair(a: string, b: string): [string, string] {
  if (a === LOVELACE) return [a, b];
  if (b === LOVELACE) return [b, a];
  return a.localeCompare(b) <= 0 ? [a, b] : [b, a];
}

function computeLpTokenName(assetA: string, assetB: string): string {
  const [nA, nB] = normalizePair(assetA, assetB);
  const a = assetFromUnit(nA);
  const b = assetFromUnit(nB);
  const k1 = sha3Hex(a.policyId + a.tokenName);
  const k2 = sha3Hex(b.policyId + b.tokenName);
  return sha3Hex(k1 + k2);
}

function fieldBytes(field: unknown): string {
  if (field && typeof field === "object" && "bytes" in field) {
    return String((field as { bytes: string }).bytes ?? "");
  }
  return "";
}

function fieldInt(field: unknown): bigint {
  if (field && typeof field === "object" && "int" in field) {
    return BigInt((field as { int: string | number | bigint }).int);
  }
  if (typeof field === "bigint" || typeof field === "number") {
    return BigInt(field);
  }
  return 0n;
}

function parsePoolDatum(inlineDatum: string): Omit<
  PoolSnapshot,
  "lpAssetUnit"
> | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = deserializeDatum(inlineDatum) as any;
    if (!d || Number(d.constructor) !== 0 || !Array.isArray(d.fields)) {
      return null;
    }
    const assetAField = d.fields[1];
    const assetBField = d.fields[2];
    if (
      !assetAField?.fields ||
      !assetBField?.fields ||
      Number(assetAField.constructor) !== 0
    ) {
      return null;
    }
    const assetA = unitFromParts(
      fieldBytes(assetAField.fields[0]),
      fieldBytes(assetAField.fields[1]),
    );
    const assetB = unitFromParts(
      fieldBytes(assetBField.fields[0]),
      fieldBytes(assetBField.fields[1]),
    );
    return {
      assetA,
      assetB,
      reserveA: fieldInt(d.fields[4]),
      reserveB: fieldInt(d.fields[5]),
      feeANumerator: fieldInt(d.fields[6]),
      feeBNumerator: fieldInt(d.fields[7]),
    };
  } catch {
    return null;
  }
}

function defaultBlockfrostGet(projectId: string): BlockfrostGetter {
  const base = "https://cardano-preprod.blockfrost.io/api/v0";
  return async (path: string) => {
    const url = path.startsWith("http")
      ? path
      : `${base}/${path.replace(/^\//, "")}`;
    const res = await fetch(url, {
      headers: { project_id: projectId },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Blockfrost ${res.status}: ${body.slice(0, 200)}`);
    }
    return res.json();
  };
}

function resolveGetter(
  projectIdOrGetter: string | BlockfrostGetter,
): BlockfrostGetter {
  return typeof projectIdOrGetter === "function"
    ? projectIdOrGetter
    : defaultBlockfrostGet(projectIdOrGetter);
}

function asciiFromAssetNameHex(assetNameHex: string): string {
  if (!assetNameHex || assetNameHex.length % 2 !== 0) return "";
  try {
    const bytes = hexToBytes(assetNameHex);
    const ascii = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return /^[\x20-\x7E]+$/.test(ascii) ? ascii.trim() : "";
  } catch {
    return "";
  }
}

/** Strip CIP-68 / weird prefixes so "0014df10tUSDM" → "tUSDM". */
function cleanAsciiTicker(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  const m = s.match(/([A-Za-z][A-Za-z0-9._-]{1,15})$/);
  return m?.[1] ?? s;
}

function knownMetaForUnit(unit: string): AssetMeta | null {
  const known = PREPROD_STABLECOINS.find(
    (s) => s.policyId + s.assetNameHex === unit,
  );
  if (known) {
    return { decimals: known.decimals, ticker: known.ticker, name: known.name };
  }
  const byTicker = findPreprodStable(unit);
  if (byTicker && byTicker.policyId + byTicker.assetNameHex === unit) {
    return {
      decimals: byTicker.decimals,
      ticker: byTicker.ticker,
      name: byTicker.name,
    };
  }
  return null;
}

async function fetchAssetMeta(
  get: BlockfrostGetter,
  unit: string,
): Promise<AssetMeta> {
  if (unit === LOVELACE) {
    return { decimals: 6, ticker: "ADA", name: "Cardano" };
  }
  const known = knownMetaForUnit(unit);
  if (known) {
    metaCache.set(unit, known);
    return known;
  }
  const cached = metaCache.get(unit);
  if (cached) return cached;
  const assetNameHex = unit.slice(56);
  const ascii = cleanAsciiTicker(asciiFromAssetNameHex(assetNameHex));
  try {
    const info = (await get(`assets/${unit}`)) as {
      metadata?: {
        decimals?: number | null;
        ticker?: string | null;
        name?: string | null;
      } | null;
    };
    const metaTicker = (info.metadata?.ticker ?? "").trim();
    const metaName = (info.metadata?.name ?? "").trim();
    const ticker = cleanAsciiTicker(metaTicker) || ascii;
    const decimals =
      typeof info.metadata?.decimals === "number" && info.metadata.decimals >= 0
        ? info.metadata.decimals
        : /usd|djed|iusd|usdm/i.test(ticker)
          ? 6
          : 0;
    const meta: AssetMeta = {
      decimals,
      ticker: ticker || `${unit.slice(0, 8)}…`,
      name: metaName || ascii || ticker || unit.slice(0, 16),
    };
    metaCache.set(unit, meta);
    return meta;
  } catch {
    const fallback: AssetMeta = {
      decimals: /usd|djed|iusd|usdm/i.test(ascii) ? 6 : 0,
      ticker: ascii || `${unit.slice(0, 8)}…`,
      name: ascii || unit.slice(0, 16),
    };
    metaCache.set(unit, fallback);
    return fallback;
  }
}

async function loadMinswapV2Pools(
  get: BlockfrostGetter,
  force = false,
): Promise<PoolSnapshot[]> {
  if (
    !force &&
    poolCache &&
    Date.now() - poolCache.at < POOL_CACHE_MS &&
    poolCache.pools.length > 0
  ) {
    return poolCache.pools;
  }
  const pools: PoolSnapshot[] = [];
  // Preprod has a modest set of V2 pools; a few pages is enough for UX.
  for (let page = 1; page <= 5; page++) {
    const utxos = (await get(
      `addresses/${MINSWAP_V2_PREPROD.poolScriptHashBech32}/utxos/${MINSWAP_V2_PREPROD.poolAuthenAsset}?count=100&page=${page}&order=desc`,
    )) as Array<{
      inline_datum?: string | null;
      amount?: Array<{ unit: string; quantity: string }>;
    }>;
    if (!Array.isArray(utxos) || utxos.length === 0) break;
    for (const utxo of utxos) {
      if (!utxo.inline_datum) continue;
      const parsed = parsePoolDatum(utxo.inline_datum);
      if (!parsed) continue;
      if (parsed.reserveA <= 0n || parsed.reserveB <= 0n) continue;
      const lpName = computeLpTokenName(parsed.assetA, parsed.assetB);
      pools.push({
        ...parsed,
        lpAssetUnit: MINSWAP_V2_PREPROD.lpPolicyId + lpName,
      });
    }
    if (utxos.length < 100) break;
  }
  pools.sort((a, b) => {
    const la = a.assetA === LOVELACE ? a.reserveA : 0n;
    const lb = b.assetA === LOVELACE ? b.reserveA : 0n;
    return la === lb ? 0 : la > lb ? -1 : 1;
  });
  poolCache = { at: Date.now(), pools };
  return pools;
}

function looksLikeJunkTicker(ticker: string): boolean {
  const t = ticker.trim();
  if (!t) return true;
  if (/[<>${}`]/.test(t)) return true;
  if (/curl|http|dnslog|requestrepo/i.test(t)) return true;
  if (t.includes("…")) return true;
  if (/^[0-9a-fA-F]{8,}$/.test(t)) return true;
  if (!/[A-Za-z]/.test(t)) return true;
  if (t.length > 16) return true;
  return false;
}

/** True for test USD-ish assets we can price ≈ $1 on Preprod. */
export function isLikelyUsdStable(ticker: string): boolean {
  return /^(t?usd[a-z0-9]*|usdcx?|djed|iusd|ousd|usdr|usdm)$/i.test(
    ticker.trim(),
  );
}

function calculateAmountOut(params: {
  reserveIn: bigint;
  reserveOut: bigint;
  amountIn: bigint;
  tradingFeeNumerator: bigint;
}): bigint {
  const { reserveIn, reserveOut, amountIn, tradingFeeNumerator } = params;
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const diff = TRADING_FEE_DENOMINATOR - tradingFeeNumerator;
  const inWithFee = diff * amountIn;
  const numerator = inWithFee * reserveOut;
  const denominator = TRADING_FEE_DENOMINATOR * reserveIn + inWithFee;
  if (denominator === 0n) return 0n;
  return numerator / denominator;
}

function applySlippageDown(amount: bigint, slippageBps: number): bigint {
  if (amount <= 0n) return 0n;
  const bps = BigInt(Math.max(0, Math.min(5_000, Math.floor(slippageBps))));
  return (amount * (10_000n - bps)) / 10_000n;
}

function priceImpactBps(
  amountIn: bigint,
  amountOut: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
): number {
  if (amountIn <= 0n || amountOut <= 0n || reserveIn <= 0n || reserveOut <= 0n) {
    return 0;
  }
  const spot = Number(reserveOut) / Number(reserveIn);
  const exec = Number(amountOut) / Number(amountIn);
  if (!Number.isFinite(spot) || spot <= 0 || !Number.isFinite(exec)) return 0;
  return Math.max(0, Math.round((1 - exec / spot) * 10_000));
}

function quoteMinswapV2Pool(
  pool: PoolSnapshot,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  slippageBps: number,
): DexRoute | null {
  let direction: 0 | 1;
  let reserveIn: bigint;
  let reserveOut: bigint;
  let tradingFeeNumerator: bigint;

  if (pool.assetA === tokenIn && pool.assetB === tokenOut) {
    direction = 1; // A_TO_B
    reserveIn = pool.reserveA;
    reserveOut = pool.reserveB;
    tradingFeeNumerator = pool.feeANumerator;
  } else if (pool.assetB === tokenIn && pool.assetA === tokenOut) {
    direction = 0; // B_TO_A
    reserveIn = pool.reserveB;
    reserveOut = pool.reserveA;
    tradingFeeNumerator = pool.feeBNumerator;
  } else {
    return null;
  }

  const amountOut = calculateAmountOut({
    reserveIn,
    reserveOut,
    amountIn,
    tradingFeeNumerator,
  });
  if (amountOut <= 0n) return null;
  const minAmountOut = applySlippageDown(amountOut, slippageBps);
  if (minAmountOut <= 0n) return null;

  return {
    venue: "minswap-v2",
    venueLabel: "Minswap V2",
    amountOut,
    minAmountOut,
    priceImpactBps: priceImpactBps(amountIn, amountOut, reserveIn, reserveOut),
    feeLovelace: BATCHER_FEE_SWAP_EXACT_IN,
    lpAssetUnit: pool.lpAssetUnit,
    direction,
    reserveIn,
    reserveOut,
    tradingFeeNumerator,
  };
}

function encodeSwapExactInStep(
  direction: 0 | 1,
  amountIn: bigint,
  minimumReceived: bigint,
  killOnFailed = false,
): Data {
  return mConStr0([
    direction === 0 ? mConStr0([]) : mConStr1([]),
    mConStr0([amountIn]),
    minimumReceived,
    killOnFailed ? mConStr1([]) : mConStr0([]),
  ]);
}

function encodeOrderDatum(params: {
  cancellerHash: string;
  receiver: string;
  lpAssetUnit: string;
  direction: 0 | 1;
  amountIn: bigint;
  minimumReceived: bigint;
  maxBatcherFee: bigint;
}): Data {
  const noDatum = mConStr0([]);
  const canceller = mConStr0([params.cancellerHash]);
  const receiverData = addressToData(params.receiver);
  const lp = assetFromUnit(params.lpAssetUnit);
  return mConStr0([
    canceller,
    receiverData,
    noDatum,
    receiverData,
    noDatum,
    mConStr0([lp.policyId, lp.tokenName]),
    encodeSwapExactInStep(
      params.direction,
      params.amountIn,
      params.minimumReceived,
    ),
    params.maxBatcherFee,
    mConStr1([]), // no expiry
  ]);
}

/**
 * Minswap accepts enterprise order addresses. Stake-keyed base addresses are
 * nicer but need Lucid WASM (breaks Vite); enterprise is the SDK fallback.
 */
function buildOrderAddress(_sender: string): string {
  void _sender;
  return MINSWAP_V2_PREPROD.orderEnterpriseAddress;
}

function orderValueAssets(
  tokenIn: string,
  amountIn: bigint,
): { lovelace: bigint } & Record<string, bigint> {
  const depositAndFee = FIXED_DEPOSIT_ADA + BATCHER_FEE_SWAP_EXACT_IN;
  if (tokenIn === LOVELACE) {
    return { lovelace: amountIn + depositAndFee };
  }
  return {
    lovelace: depositAndFee,
    [tokenIn]: amountIn,
  };
}

/**
 * List human-readable tokens from Minswap V2 Preprod ADA pools.
 * Skips hex/junk assets so the Swap UI stays usable for normal users.
 */
export async function listDexTokens(params: {
  blockfrost: string | BlockfrostGetter;
  query?: string;
  limit?: number;
}): Promise<DexToken[]> {
  const get = resolveGetter(params.blockfrost);
  const pools = await loadMinswapV2Pools(get);
  const adaPaired = new Map<string, bigint>();
  for (const pool of pools) {
    if (pool.assetA === LOVELACE) {
      const prev = adaPaired.get(pool.assetB) ?? 0n;
      if (pool.reserveA > prev) adaPaired.set(pool.assetB, pool.reserveA);
    } else if (pool.assetB === LOVELACE) {
      const prev = adaPaired.get(pool.assetA) ?? 0n;
      if (pool.reserveB > prev) adaPaired.set(pool.assetA, pool.reserveB);
    }
  }

  const rankedUnits = [...adaPaired.entries()]
    .sort((a, b) => (a[1] === b[1] ? 0 : a[1] > b[1] ? -1 : 1))
    .map(([unit]) => unit);

  const q = (params.query ?? "").trim().toLowerCase();
  const limit = Math.max(1, Math.min(params.limit ?? 40, 80));
  const preferredKnown = PREPROD_STABLECOINS.map(
    (s) => s.policyId + s.assetNameHex,
  ).filter((u) => adaPaired.has(u));
  const candidateUnits = [
    LOVELACE,
    ...preferredKnown,
    ...rankedUnits.filter((u) => !preferredKnown.includes(u)),
  ].slice(0, Math.max(limit * 3, 50));

  const metas = await Promise.all(
    candidateUnits.map(async (unit) => ({
      unit,
      meta: await fetchAssetMeta(get, unit),
    })),
  );

  const seenTicker = new Set<string>();
  const tokens: DexToken[] = [];
  for (const { unit, meta } of metas) {
    if (unit !== LOVELACE && looksLikeJunkTicker(meta.ticker)) continue;
    const tickerKey = meta.ticker.toLowerCase();
    if (unit !== LOVELACE && seenTicker.has(tickerKey)) continue;
    if (unit !== LOVELACE) seenTicker.add(tickerKey);
    const parts = assetFromUnit(unit);
    const token: DexToken = {
      unit,
      policyId: parts.policyId,
      assetNameHex: parts.tokenName,
      ticker: meta.ticker,
      name: meta.name,
      decimals: meta.decimals,
      venues: ["minswap-v2"],
    };
    if (
      !q ||
      token.ticker.toLowerCase().includes(q) ||
      token.name.toLowerCase().includes(q)
    ) {
      tokens.push(token);
    }
  }

  const priority = (t: DexToken): number => {
    const k = t.ticker.toLowerCase();
    if (k === "tusdm") return 0;
    if (k === "usdcx") return 1;
    if (isLikelyUsdStable(t.ticker)) return 2;
    if (k === "min") return 3;
    return 10;
  };

  tokens.sort((a, b) => {
    if (a.unit === LOVELACE) return -1;
    if (b.unit === LOVELACE) return 1;
    const pa = priority(a);
    const pb = priority(b);
    if (pa !== pb) return pa - pb;
    const ra = adaPaired.get(a.unit) ?? 0n;
    const rb = adaPaired.get(b.unit) ?? 0n;
    if (ra !== rb) return ra > rb ? -1 : 1;
    return a.ticker.localeCompare(b.ticker);
  });
  return tokens.slice(0, limit);
}

/**
 * Resolve a ticker to a Minswap-paired unit on Preprod.
 * Prefers live pool inventory so hardcoded stable IDs that lost liquidity still work
 * when another policy with the same ticker is listed.
 */
export async function resolveDexTokenByTicker(params: {
  blockfrost: string | BlockfrostGetter;
  ticker: string;
}): Promise<DexToken | null> {
  const key = params.ticker.trim().toLowerCase();
  if (!key || key === "ada" || key === "lovelace") {
    return {
      unit: LOVELACE,
      policyId: "",
      assetNameHex: "",
      ticker: "ADA",
      name: "ADA",
      decimals: 6,
      venues: ["minswap-v2"],
    };
  }
  const known = findPreprodStable(params.ticker);
  const tokens = await listDexTokens({
    blockfrost: params.blockfrost,
    query: params.ticker,
    limit: 80,
  });
  const byTicker = tokens.find(
    (t) => t.unit !== LOVELACE && t.ticker.toLowerCase() === key,
  );
  if (byTicker) return byTicker;
  if (known) {
    const unit = known.policyId + known.assetNameHex;
    const exact = tokens.find((t) => t.unit === unit);
    if (exact) return exact;
  }
  return null;
}

/**
 * Quote a swap across supported Preprod venues. `preferredDex: "auto"` picks best out.
 */
export async function quoteSwap(params: {
  blockfrost: string | BlockfrostGetter;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  slippageBps?: number;
  preferredDex?: DexVenueId;
}): Promise<DexQuote> {
  const get = resolveGetter(params.blockfrost);
  const tokenIn = params.tokenIn || LOVELACE;
  const tokenOut = params.tokenOut;
  const amountIn = params.amountIn;
  const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const preferredDex = params.preferredDex ?? "auto";

  if (!tokenOut) {
    throw new Error("tokenOut is required");
  }
  if (tokenIn === tokenOut) {
    throw new Error("tokenIn and tokenOut must differ");
  }
  if (amountIn <= 0n) {
    throw new Error("amountIn must be positive");
  }

  const pools = await loadMinswapV2Pools(get);
  const routes: DexRoute[] = [];

  for (const pool of pools) {
    const route = quoteMinswapV2Pool(
      pool,
      tokenIn,
      tokenOut,
      amountIn,
      slippageBps,
    );
    if (route) routes.push(route);
  }

  routes.sort((a, b) => (a.amountOut === b.amountOut ? 0 : a.amountOut > b.amountOut ? -1 : 1));

  let best: DexRoute | null = null;
  if (preferredDex === "auto") {
    best = routes[0] ?? null;
  } else {
    best = routes.find((r) => r.venue === preferredDex) ?? null;
  }

  return {
    tokenIn,
    tokenOut,
    amountIn,
    slippageBps,
    preferredDex,
    best,
    routes,
  };
}

/**
 * Build + prepare a Minswap V2 swap-exact-in order funded from Everyday.
 * Returns a `PreparedTransfer` compatible with the existing confirm sheet.
 */
export async function prepareDexSwap(params: {
  blockfrostProjectId: string;
  everydayWords: string[];
  sender: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  slippageBps?: number;
  preferredDex?: DexVenueId;
  /** Optional precomputed quote; refreshed if omitted. */
  quote?: DexQuote;
}): Promise<{
  prepared: PreparedTransfer;
  quote: DexQuote;
  route: DexRoute;
}> {
  if (params.everydayWords.length < 12) {
    throw new Error("Everyday mnemonic is required for DEX swap.");
  }

  const get = defaultBlockfrostGet(params.blockfrostProjectId);
  const quote =
    params.quote ??
    (await quoteSwap({
      blockfrost: get,
      tokenIn: params.tokenIn,
      tokenOut: params.tokenOut,
      amountIn: params.amountIn,
      slippageBps: params.slippageBps,
      preferredDex: params.preferredDex,
    }));

  const route = quote.best;
  if (!route) {
    throw new Error(
      "No Preprod Minswap V2 pool found for this pair. Try USDCx or another token listed under Swap.",
    );
  }

  const provider = new BlockfrostProvider(params.blockfrostProjectId);
  const everydayWallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: params.everydayWords },
  });
  await everydayWallet.init();

  const sender =
    params.sender || (await everydayWallet.getChangeAddress());
  const cancellerHash = resolvePaymentKeyHash(sender);
  const orderAddress = buildOrderAddress(sender);
  const datum = encodeOrderDatum({
    cancellerHash,
    receiver: sender,
    lpAssetUnit: route.lpAssetUnit,
    direction: route.direction,
    amountIn: params.amountIn,
    minimumReceived: route.minAmountOut,
    maxBatcherFee: BATCHER_FEE_SWAP_EXACT_IN,
  });

  const value = orderValueAssets(params.tokenIn || LOVELACE, params.amountIn);
  const builder = new TxBuilder({
    network: "preprod",
    provider,
  });

  const built = await builder.build(
    [
      output({
        address: orderAddress,
        value,
        datum: { type: "inline", data: datum },
      }),
      metadata({
        metadataLabel: 674,
        value: { msg: [METADATA_SWAP_EXACT_IN] },
      }),
    ],
    { payer: everydayWallet },
  );

  const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
  const actionLabel = `Swap via ${route.venueLabel}`;

  const prepared: PreparedTransfer = {
    kind: "everyday",
    balanceLabel: "Spending",
    actionLabel,
    recipient: orderAddress,
    amountLovelace:
      params.tokenIn === LOVELACE || !params.tokenIn
        ? params.amountIn
        : value.lovelace,
    feeLovelace,
    sizeBytes,
    signAndSubmit: async (onProgress) => {
      onProgress?.("Signing Minswap order with Everyday Ed25519 key...");
      await new Promise((r) => setTimeout(r, 20));
      await built.sign();
      onProgress?.("Submitting order to Cardano Preprod...");
      await built.submit();
      return { txHash: built.txHash, feeLovelace, sizeBytes };
    },
  };

  return { prepared, quote, route };
}

/** Format a base-unit amount with token decimals for UI. */
export function formatDexAmount(
  amount: bigint,
  decimals: number,
  maxFrac = 6,
): string {
  if (decimals <= 0) return amount.toString();
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = abs % base;
  if (frac === 0n) return `${neg ? "-" : ""}${whole}`;
  const fracStr = frac
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "")
    .slice(0, maxFrac);
  return `${neg ? "-" : ""}${whole}.${fracStr}`;
}

export function parseDexAmountToBase(
  human: string,
  decimals: number,
): bigint {
  const trimmed = human.trim();
  if (!trimmed || !/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error("Enter a valid amount");
  }
  const [w, f = ""] = trimmed.split(".");
  const frac = (f + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt(frac || "0");
}

export const DEX_VENUES: Array<{
  id: Exclude<DexVenueId, "auto">;
  label: string;
}> = [{ id: "minswap-v2", label: "Minswap V2" }];

export { LOVELACE as DEX_ADA_UNIT, BATCHER_FEE_SWAP_EXACT_IN, FIXED_DEPOSIT_ADA };
