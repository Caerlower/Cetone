/**
 * Cetone Preprod markets — real testnet stablecoins (same assets Hyperfluid /
 * Masumi use on Preprod), not a homemade mint.
 *
 * Primary swap pair: ADA → tUSDM (Moneta test USD, 6 decimals).
 * Streams can vest ADA or any listed Preprod stable.
 */

export interface PreprodStablecoin {
  ticker: string;
  /** Human label for UI */
  name: string;
  policyId: string;
  assetNameHex: string;
  decimals: number;
  /** Optional faucet for testnet inventory */
  faucetUrl?: string;
}

/** Moneta Preprod tUSDM — claim at https://tusdm.moneta.global/ */
export const PREPROD_TUSDM: PreprodStablecoin = {
  ticker: "tUSDM",
  name: "tUSDM (Moneta test USD)",
  policyId: "16a55b2a349361ff88c03788f93e1e966e5d689605d044fef722ddde",
  assetNameHex: "0014df10745553444d",
  decimals: 6,
  faucetUrl: "https://tusdm.moneta.global/",
};

/**
 * USDCx on Preprod with a live Minswap V2 ADA pool.
 * (Older Circle xReserve policy e9a5… has no V2 liquidity on Preprod.)
 */
export const PREPROD_USDCX: PreprodStablecoin = {
  ticker: "USDCx",
  name: "USDCx (Preprod)",
  policyId: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66",
  assetNameHex: "5553444378",
  decimals: 6,
};

export const PREPROD_STABLECOINS: readonly PreprodStablecoin[] = [
  PREPROD_TUSDM,
  PREPROD_USDCX,
];

export const PREPROD_MARKET_TOKEN_NAME = PREPROD_TUSDM.ticker;
export const PREPROD_MARKET_TOKEN_NAME_HEX = PREPROD_TUSDM.assetNameHex;
export const PREPROD_MARKET_POLICY_ID = PREPROD_TUSDM.policyId;
export const PREPROD_MARKET_DECIMALS = PREPROD_TUSDM.decimals;
export const PREPROD_MARKET_UNIT =
  PREPROD_MARKET_POLICY_ID + PREPROD_MARKET_TOKEN_NAME_HEX;
export const PREPROD_MARKET_FAUCET_URL = PREPROD_TUSDM.faucetUrl!;

/**
 * Fallback micro-stable units paid per 1 ADA when live price is unavailable.
 * ~$0.40 ADA → 400_000 micro-tUSDM (0.40 tUSDM) per ADA.
 */
export const PREPROD_MARKET_FALLBACK_MICRO_PER_ADA = 400_000n;

export interface PreprodSwapMarket {
  token: PreprodStablecoin;
  tokenName: string;
  tokenNameHex: string;
  policyId: string;
  unit: string;
  decimals: number;
  /** Base units of the stablecoin paid per 1 ADA */
  microPerAda: bigint;
  rateLabel: string;
  faucetUrl?: string;
}

export function findPreprodStable(
  tickerOrUnit: string,
): PreprodStablecoin | undefined {
  const key = tickerOrUnit.trim();
  const upper = key.toUpperCase();
  return PREPROD_STABLECOINS.find(
    (t) =>
      t.ticker.toUpperCase() === upper ||
      t.policyId + t.assetNameHex === key.toLowerCase() ||
      t.policyId === key.toLowerCase(),
  );
}

export function stableUnit(token: PreprodStablecoin): string {
  return token.policyId + token.assetNameHex;
}

export function formatStableAmount(
  baseUnits: bigint,
  decimals: number,
  ticker: string,
): string {
  const neg = baseUnits < 0n;
  const abs = neg ? -baseUnits : baseUnits;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fracRaw = (abs % scale).toString().padStart(decimals, "0");
  const frac = fracRaw.replace(/0+$/, "");
  const amount =
    frac.length === 0
      ? whole.toLocaleString()
      : `${whole.toLocaleString()}.${frac}`;
  return `${neg ? "-" : ""}${amount} ${ticker}`;
}

export function parseStableToBaseUnits(
  input: string,
  decimals: number,
): bigint {
  const trimmed = input.trim();
  if (!new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`).test(trimmed)) {
    throw new Error(
      `Enter a valid amount (up to ${decimals} decimal places).`,
    );
  }
  const [wholeStr, fracStr = ""] = trimmed.split(".");
  return (
    BigInt(wholeStr!) * 10n ** BigInt(decimals) +
    BigInt(fracStr.padEnd(decimals, "0"))
  );
}

/** Build market config; `microPerAda` overrides fallback / env. */
export function getPreprodSwapMarket(
  env: Record<string, string | undefined> = {},
  microPerAdaOverride?: bigint,
): PreprodSwapMarket {
  const ticker =
    env.CETONE_MARKET_TOKEN?.trim() ||
    env.CETONE_MARKET_TOKEN_NAME?.trim() ||
    PREPROD_TUSDM.ticker;
  const known = findPreprodStable(ticker) ?? PREPROD_TUSDM;
  const policyId = (
    env.CETONE_MARKET_POLICY_ID?.trim() || known.policyId
  ).toLowerCase();
  const assetNameHex = (
    env.CETONE_MARKET_ASSET_NAME_HEX?.trim() || known.assetNameHex
  ).toLowerCase();
  const decimals = known.decimals;

  let microPerAda = microPerAdaOverride ?? PREPROD_MARKET_FALLBACK_MICRO_PER_ADA;
  const rateEnv = env.CETONE_MARKET_MICRO_PER_ADA?.trim();
  if (!microPerAdaOverride && rateEnv && /^[1-9][0-9]*$/.test(rateEnv)) {
    microPerAda = BigInt(rateEnv);
  }

  const human = Number(microPerAda) / 10 ** decimals;
  const rateLabel = `1 ADA → ~${human.toFixed(human >= 1 ? 2 : 4)} ${known.ticker}`;

  return {
    token: { ...known, policyId, assetNameHex },
    tokenName: known.ticker,
    tokenNameHex: assetNameHex,
    policyId,
    unit: policyId + assetNameHex,
    decimals,
    microPerAda,
    rateLabel,
    faucetUrl: known.faucetUrl,
  };
}

/**
 * Suggested minimum received in **base units** (6-decimal micro for tUSDM)
 * for an ADA offer at `microPerAda`.
 */
export function suggestedMinReceived(
  offerAda: string | number,
  microPerAda: bigint = PREPROD_MARKET_FALLBACK_MICRO_PER_ADA,
): bigint {
  const n =
    typeof offerAda === "number"
      ? offerAda
      : Number.parseFloat(String(offerAda).trim());
  if (!Number.isFinite(n) || n <= 0) return 0n;
  const lovelace = BigInt(Math.floor(n * 1_000_000));
  return (lovelace * microPerAda) / 1_000_000n;
}

/** Fetch ADA/USD and convert to micro-stable (≈ $1) per ADA. */
export async function fetchAdaMicroPerStable(
  fetchImpl: typeof fetch = fetch,
): Promise<bigint> {
  const res = await fetchImpl(
    "https://api.coingecko.com/api/v3/simple/price?ids=cardano&vs_currencies=usd",
  );
  if (!res.ok) {
    throw new Error(`Price feed HTTP ${res.status}`);
  }
  const data = (await res.json()) as { cardano?: { usd?: number } };
  const usd = data.cardano?.usd;
  if (typeof usd !== "number" || !(usd > 0) || !Number.isFinite(usd)) {
    throw new Error("Price feed returned no ADA/USD");
  }
  // 6-decimal stable: $1 → 1_000_000 base units
  return BigInt(Math.round(usd * 1_000_000));
}

export function resolveWantedToken(
  ticker: string,
  fallbackPolicyId: string,
): { policyId: string; assetNameHex: string; ticker: string; decimals: number } {
  const known = findPreprodStable(ticker);
  if (known) {
    return {
      policyId: known.policyId,
      assetNameHex: known.assetNameHex,
      ticker: known.ticker,
      decimals: known.decimals,
    };
  }
  if (!/^[0-9a-fA-F]{56}$/.test(fallbackPolicyId)) {
    throw new Error(
      `Unknown token "${ticker}". Use tUSDM or USDCx, or set a 56-char policy ID.`,
    );
  }
  // Treat ticker as ASCII asset name for unknown tokens
  let assetNameHex = "";
  for (let i = 0; i < ticker.length; i++) {
    assetNameHex += ticker.charCodeAt(i)!.toString(16).padStart(2, "0");
  }
  return {
    policyId: fallbackPolicyId.toLowerCase(),
    assetNameHex,
    ticker,
    decimals: 0,
  };
}
