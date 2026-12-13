import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import QRCode from "qrcode";
import {
  type Asset,
  BlockfrostProvider,
  deserializeAddress,
  MeshWallet,
} from "@meshsdk/core";
import {
  buildCip20RequestMetadata,
  CetoneProtocol,
  computeStreamClaimable,
  createPasskeyWithPrf,
  createPaymentRequest,
  currentRpId,
  DEFAULT_LLM_BASE_URL,
  DEFAULT_LLM_MODEL,
  DEFAULT_RECOVERY_GRACE_MS,
  MIN_PROTECTED_VAULT_LOVELACE,
  deriveAccountsFromMasterSecret,
  type DerivedCetoneAccounts,
  detectPrfSupport,
  encodePaymentRequestUrl,
  type EverydayStakeInfo,
  generateRecoveryOnlySecret,
  getEverydayStakeInfo,
  type PaymentRequest,
  type PaymentRequestStatus,
  parsePaymentRequestUrl,
  DEX_ADA_UNIT,
  DEX_VENUES,
  type DexQuote,
  type DexToken,
  type DexVenueId,
  fetchAdaMicroPerStable,
  formatDexAmount,
  isLikelyUsdStable,
  listDexTokens,
  parseDexAmountToBase,
  prepareDexSwap,
  quoteSwap,
  resolveDexTokenByTicker,
  formatStableAmount,
  parseStableToBaseUnits,
  PREPROD_MARKET_DECIMALS,
  PREPROD_MARKET_FAUCET_URL,
  PREPROD_MARKET_FALLBACK_MICRO_PER_ADA,
  PREPROD_MARKET_POLICY_ID,
  PREPROD_MARKET_TOKEN_NAME,
  PREPROD_MARKET_TOKEN_NAME_HEX,
  PREPROD_MARKET_UNIT,
  PREPROD_STABLECOINS,
  PREPROD_STAKE_POOLS,
  type PreparedEverydayStakeAction,
  prepareDelegateEveryday,
  prepareWithdrawEverydayRewards,
  type SwapOrderUtxo,
  parseCommandWithOptionalLlm,
  type ParsedCommand,
  type PreparedProtectedSetup,
  type PreparedTransfer,
  PrfUnsupportedError,
  type PrfSupportStatus,
  type ProtectedBalanceSummary,
  resolvePreprodHandle,
  resolveWantedToken,
  restoreAccountsFromRecoveryCode,
  type SeedUtxo,
  type SwapOrderStatus,
  unlockPasskeyWithPrf,
  type VestingStreamUtxo,
  watchPaymentRequestOnBlockfrost,
} from "cetone-off-chain";
import { Landing } from "./Landing";
import { SiteNav } from "./SiteNav";
import "./landing.css";
import "./wallet-app.css";

type Screen = "welcome" | "backup" | "restore" | "wallet";
type AuthMode = "passkey-prf" | "recovery-only";
type BalanceChoice = "everyday" | "protected";

/** User-facing name for the normal (non-Protected) balance. */
const SPENDING_LABEL = "Spending";

function accountLabel(choice: BalanceChoice | "everyday" | "protected"): string {
  return choice === "protected" ? "Protected" : SPENDING_LABEL;
}

type TrackedOrder = {
  ref: string;
  txHash: string;
  from: BalanceChoice;
  offeredLovelace: bigint;
  wantedPolicy: string;
  wantedNameHex: string;
  wantedTicker?: string;
  wantedDecimals?: number;
  minAmount: bigint;
  deadline: number;
  status: SwapOrderStatus | "submitted";
  venueLabel?: string;
  openOrder?: SwapOrderUtxo;
};

type PendingOrderAction =
  | {
      kind: "create-dex-swap";
      from: "everyday";
      offeredLovelace: bigint;
      wantedPolicy: string;
      wantedNameHex: string;
      wantedTicker: string;
      wantedDecimals: number;
      minAmount: bigint;
      expectedOut: bigint;
      venue: string;
      venueLabel: string;
    }
  | { kind: "cancel-order"; ref: string };

type ActiveModal =
  | null
  | { kind: "receive"; balance: BalanceChoice }
  | { kind: "send"; balance: BalanceChoice }
  | { kind: "move-to-protected" }
  | { kind: "move-to-everyday" }
  | {
      kind: "confirm-transfer";
      prepared: PreparedTransfer;
      resolvedHandle?: string;
      orderAction?: PendingOrderAction;
    }
  | { kind: "confirm-setup"; prepared: PreparedProtectedSetup };

function hexToAsciiLabel(hex: string): string {
  if (!hex) return "(unnamed)";
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return hex;
  let out = "";
  for (let i = 0; i < hex.length; i += 2) {
    const code = parseInt(hex.slice(i, i + 2), 16);
    if (code < 0x20 || code > 0x7e) return hex;
    out += String.fromCharCode(code);
  }
  return out;
}

function formatNativeTokens(
  assets: Asset[],
): Array<{ unit: string; name: string; policyId: string; qty: bigint }> {
  return assets
    .filter((a) => a.unit !== "lovelace" && BigInt(a.quantity) > 0n)
    .map((a) => {
      const policyId = a.unit.slice(0, 56);
      const nameHex = a.unit.slice(56);
      return {
        unit: a.unit,
        name: hexToAsciiLabel(nameHex),
        policyId,
        qty: BigInt(a.quantity),
      };
    });
}

type ClassifiedHolding = {
  unit: string;
  name: string;
  policyId: string;
  qty: bigint;
  kind: "token" | "nft";
  displayQty: string;
  account: "everyday" | "protected";
};

function classifyHoldings(
  assets: Asset[],
  account: "everyday" | "protected",
): ClassifiedHolding[] {
  return formatNativeTokens(assets).map((tok) => {
    // Protected setup mint — show as vault NFT, not a random "CETONE" token
    if (tok.name === "CETONE" && tok.qty === 1n) {
      return {
        ...tok,
        name: "Protected vault",
        kind: "nft" as const,
        displayQty: "1",
        account,
      };
    }
    const known = PREPROD_STABLECOINS.find(
      (s) =>
        s.policyId === tok.policyId && s.assetNameHex === tok.unit.slice(56),
    );
    if (known) {
      return {
        ...tok,
        name: known.ticker,
        kind: "token" as const,
        displayQty: formatStableAmount(tok.qty, known.decimals, known.ticker),
        account,
      };
    }
    const isNft = tok.qty === 1n;
    return {
      ...tok,
      kind: isNft ? ("nft" as const) : ("token" as const),
      displayQty: isNft ? "1" : `${tok.qty.toLocaleString()} ${tok.name}`,
      account,
    };
  });
}

function activityKindFromLabel(label: string): ActivityKind {
  const l = label.toLowerCase();
  if (l.includes("swap")) return l.includes("cancel") ? "cancel" : "swap";
  if (l.includes("stream") || l.includes("claim") || l.includes("reclaim"))
    return "stream";
  if (l.includes("stake") || l.includes("delegat") || l.includes("withdraw"))
    return "stake";
  if (l.includes("protected") && l.includes("created")) return "setup";
  if (l.includes("send") || l.includes("move") || l.includes("pay"))
    return "send";
  return "other";
}

function activityDayLabel(at: number): string {
  const d = new Date(at);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startThat = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round(
    (startToday.getTime() - startThat.getTime()) / 86_400_000,
  );
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function activityKindLabel(kind: ActivityKind): string {
  switch (kind) {
    case "swap":
      return "Swap";
    case "cancel":
      return "Cancelled";
    case "send":
      return "Transfer";
    case "stream":
      return "Stream";
    case "stake":
      return "Stake";
    case "setup":
      return "Setup";
    default:
      return "Activity";
  }
}

function swapWantedDisplay(
  wantedPolicy: string,
  wantedNameHex: string,
  minAmount: bigint,
): { ticker: string; formatted: string } {
  const known = PREPROD_STABLECOINS.find(
    (s) =>
      s.policyId === wantedPolicy && s.assetNameHex === wantedNameHex,
  );
  if (known) {
    return {
      ticker: known.ticker,
      formatted: formatStableAmount(minAmount, known.decimals, known.ticker),
    };
  }
  const ticker = hexToAsciiLabel(wantedNameHex);
  return {
    ticker,
    formatted: `${minAmount.toLocaleString()} ${ticker}`,
  };
}

function formatTokenAmount(amount: bigint, nameHex: string): string {
  const label = hexToAsciiLabel(nameHex);
  return `${amount.toLocaleString()} ${label}`;
}

/** Display approx amounts with ~ (never ≥). */
function chatApproxText(text: string): string {
  return text
    .replace(/≥\s*/g, "~")
    .replace(/≈\s*/g, "~")
    .replace(/~\s+/g, "~");
}

/** One-line meta for compact chat cards (ChatGPT-sized). */
function chatCardMetaLine(
  rows: Array<{ label: string; value: string }> | undefined,
): string | null {
  if (!rows?.length) return null;
  const alias: Record<string, string> = {
    pay: "pay",
    "get ~": "get",
    "get ≥": "get",
    paid: "paid",
    "you paid": "paid",
    "min receive": "get",
    "you get ≥": "get",
    "you get": "get",
    via: "via",
    venue: "via",
    fee: "fee",
    "network fee": "fee",
    to: "to",
    amount: "amount",
    spending: "spending",
    protected: "protected",
  };
  const picked = new Map<string, string>();
  for (const row of rows) {
    const key = alias[row.label.trim().toLowerCase()];
    if (!key || picked.has(key)) continue;
    picked.set(key, chatApproxText(row.value));
  }
  const order = [
    "pay",
    "paid",
    "get",
    "via",
    "fee",
    "from",
    "to",
    "amount",
    "spending",
    "protected",
  ];
  const parts = order
    .map((k) => picked.get(k))
    .filter((v): v is string => Boolean(v));
  if (parts.length === 0) {
    return rows
      .slice(0, 2)
      .map((r) => chatApproxText(r.value))
      .join(" · ");
  }
  return parts.slice(0, 3).join(" · ");
}

function streamVestingTotals(stream: VestingStreamUtxo): {
  adaTotal: bigint;
  tokens: Array<{ policyId: string; assetNameHex: string; total: bigint }>;
} {
  let adaTotal = 0n;
  const tokens: Array<{
    policyId: string;
    assetNameHex: string;
    total: bigint;
  }> = [];
  for (const a of stream.datum.vesting) {
    if (a.policyId === "") adaTotal += a.total;
    else
      tokens.push({
        policyId: a.policyId,
        assetNameHex: a.assetName,
        total: a.total,
      });
  }
  return { adaTotal, tokens };
}

function streamPrimaryLabel(stream: VestingStreamUtxo): string {
  const { adaTotal, tokens } = streamVestingTotals(stream);
  const parts: string[] = [];
  if (adaTotal > 0n) parts.push(formatAda(adaTotal));
  for (const t of tokens) {
    const known = PREPROD_STABLECOINS.find(
      (s) =>
        s.policyId === t.policyId && s.assetNameHex === t.assetNameHex,
    );
    parts.push(
      known
        ? formatStableAmount(t.total, known.decimals, known.ticker)
        : formatTokenAmount(t.total, t.assetNameHex),
    );
  }
  return parts.length > 0 ? parts.join(" + ") : "0 ADA";
}

function streamProgressPct(stream: VestingStreamUtxo, nowMs: number): number {
  const { startTime, endTime } = stream.datum;
  if (nowMs <= startTime) return 0;
  if (nowMs >= endTime) return 100;
  const span = endTime - startTime;
  if (span <= 0) return 100;
  return Math.min(100, Math.max(0, ((nowMs - startTime) / span) * 100));
}

function streamRatePerDayLabel(stream: VestingStreamUtxo): string {
  const { startTime, endTime } = stream.datum;
  const days = Math.max((endTime - startTime) / 86_400_000, 1 / 86_400);
  const { adaTotal, tokens } = streamVestingTotals(stream);
  const parts: string[] = [];
  if (adaTotal > 0n) {
    const adaPerDay = Number(adaTotal) / 1e6 / days;
    parts.push(`${adaPerDay.toFixed(adaPerDay >= 1 ? 2 : 4)} ADA/day`);
  }
  for (const t of tokens) {
    const known = PREPROD_STABLECOINS.find(
      (s) =>
        s.policyId === t.policyId && s.assetNameHex === t.assetNameHex,
    );
    if (known) {
      const perDay = Number(t.total) / 10 ** known.decimals / days;
      parts.push(
        `${perDay.toFixed(perDay >= 1 ? 2 : 4)} ${known.ticker}/day`,
      );
    } else {
      const perDay = Number(t.total) / days;
      parts.push(
        `${perDay.toFixed(perDay >= 1 ? 2 : 4)} ${hexToAsciiLabel(t.assetNameHex)}/day`,
      );
    }
  }
  return parts.join(" · ") || "—";
}

function toLocalDatetimeValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type ActiveSession = {
  mode: AuthMode;
  accounts: DerivedCetoneAccounts;
  everydayAddress: string;
  credentialId?: string;
  rpId: string;
};

/** Public device metadata only — never mnemonics, PRF output, or PQ secrets. */
const DEVICE_PROFILE_KEY = "cetone_device_v1";

type DeviceProfile = {
  v: 1;
  mode: AuthMode;
  everydayAddress: string;
  credentialId?: string;
  rpId: string;
  pqPublicKeyHex?: string;
  seedUtxo?: SeedUtxo;
};

function loadDeviceProfile(): DeviceProfile | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DEVICE_PROFILE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DeviceProfile;
    if (
      parsed?.v !== 1 ||
      typeof parsed.everydayAddress !== "string" ||
      typeof parsed.rpId !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveDeviceProfile(profile: DeviceProfile): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(DEVICE_PROFILE_KEY, JSON.stringify(profile));
}

function clearDeviceProfile(): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(DEVICE_PROFILE_KEY);
}

type ActivityKind =
  | "swap"
  | "cancel"
  | "send"
  | "stream"
  | "stake"
  | "setup"
  | "other";

type ActivityItem = {
  id: string;
  kind: ActivityKind;
  label: string;
  title: string;
  subtitle?: string;
  amount?: string;
  secondaryAmount?: string;
  txHash: string;
  at: number;
  meta?: Array<{ label: string; value: string }>;
};

type DetailSheet =
  | null
  | { kind: "activity"; item: ActivityItem }
  | { kind: "order"; order: TrackedOrder }
  | { kind: "holding"; holding: ClassifiedHolding };

type ToastNotice = {
  id: string;
  kind: "ok" | "progress" | "error";
  title: string;
  body?: string;
  href?: string;
};

function shortAddr(addr: string, head = 10, tail = 8): string {
  if (addr.length <= head + tail + 1) return addr;
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}

function protectedSpendableLovelace(bal: ProtectedBalanceSummary): bigint {
  const vaultFree =
    bal.walletLovelace > MIN_PROTECTED_VAULT_LOVELACE
      ? bal.walletLovelace - MIN_PROTECTED_VAULT_LOVELACE
      : 0n;
  return bal.ordinaryLovelace + vaultFree;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = abs / 1_000_000n;
  const fracRaw = (abs % 1_000_000n).toString().padStart(6, "0");
  const frac = fracRaw.replace(/0+$/, "");
  const amount =
    frac.length === 0
      ? whole.toLocaleString()
      : `${whole.toLocaleString()}.${frac}`;
  return `${neg ? "-" : ""}${amount} ADA`;
}

function parseAdaToLovelace(input: string): bigint {
  const trimmed = input.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    throw new Error("Enter a valid ADA amount (up to 6 decimal places).");
  }
  const [wholeStr, fracStr = ""] = trimmed.split(".");
  const lovelace =
    BigInt(wholeStr!) * 1_000_000n + BigInt(fracStr.padEnd(6, "0"));
  if (lovelace < 1_000_000n) {
    throw new Error("Minimum transfer amount is 1 ADA (1,000,000 lovelace).");
  }
  return lovelace;
}

async function deriveEverydayAddress(words: string[]): Promise<string> {
  const wallet = new MeshWallet({
    networkId: 0, // Cardano Preprod
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet.getChangeAddress();
}

const EXT_AUTH_CHANNEL = "CETONE_EXT_AUTH";
const EXT_AUTH_RES_CHANNEL = "CETONE_EXT_AUTH_RES";

function isExtensionAuthRequest(): boolean {
  if (typeof window === "undefined") return false;
  return (
    new URLSearchParams(window.location.search).get("cetone_ext_auth") === "1"
  );
}

/** Push Everyday + Protected session into the Chrome extension via content-script bridge. */
function pushSessionToExtension(
  words: string[],
  address: string,
  credentialId?: string,
  pq?: { publicKeyHex: string; secretKeyHex: string },
  seedUtxo?: SeedUtxo,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const onMsg = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.channel !== EXT_AUTH_RES_CHANNEL) return;
      window.removeEventListener("message", onMsg);
      resolve({
        ok: Boolean(data.ok),
        error: typeof data.error === "string" ? data.error : undefined,
      });
    };
    window.addEventListener("message", onMsg);
    window.postMessage(
      {
        channel: EXT_AUTH_CHANNEL,
        type: "SESSION",
        words,
        address,
        credentialId,
        pqPublicKeyHex: pq?.publicKeyHex,
        pqSecretKeyHex: pq?.secretKeyHex,
        seedUtxo: seedUtxo ?? null,
      },
      window.location.origin,
    );
    window.setTimeout(() => {
      window.removeEventListener("message", onMsg);
      resolve({
        ok: false,
        error:
          "Extension did not respond. Reload the Cetone Everyday extension and keep this tab on localhost.",
      });
    }, 15_000);
  });
}

export function App() {
  const [surface, setSurface] = useState<"marketing" | "wallet">(() =>
    typeof window !== "undefined" &&
    (window.location.hash === "#wallet" || isExtensionAuthRequest())
      ? "wallet"
      : "marketing",
  );
  const [extensionAuth] = useState(() => isExtensionAuthRequest());
  const [extensionAuthDone, setExtensionAuthDone] = useState(false);
  const [extensionSyncNote, setExtensionSyncNote] = useState<string | null>(
    null,
  );
  const extensionLinkedAddr = useRef<string | null>(null);
  // Product-owned network + intent config (from `.env.local` / build env).
  // Never prompted in the UI — users just open the wallet.
  const blockfrostKey = (() => {
    const raw = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
    return raw && !raw.includes("YourProjectIdHere") ? raw : "";
  })();
  const llmApiKey = (import.meta.env.VITE_LLM_API_KEY ?? "").trim();
  const llmBaseUrl =
    (import.meta.env.VITE_LLM_BASE_URL ?? "").trim() || DEFAULT_LLM_BASE_URL;
  const llmModel =
    (import.meta.env.VITE_LLM_MODEL ?? "").trim() || DEFAULT_LLM_MODEL;

  const [screen, setScreen] = useState<Screen>("welcome");
  const [prfStatus, setPrfStatus] = useState<PrfSupportStatus | null>(null);
  const [prfRuntimeUnavailable, setPrfRuntimeUnavailable] = useState<
    string | null
  >(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [signingProgress, setSigningProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [activityFilter, setActivityFilter] = useState<
    "all" | ActivityKind
  >("all");
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const toastTimers = useRef<Record<string, number>>({});

  // Live signing keys stay in memory. Public account metadata is kept on this
  // origin so closing the tab does not look like the passkey was deleted.
  const [session, setSession] = useState<ActiveSession | null>(null);
  const [deviceProfile, setDeviceProfile] = useState<DeviceProfile | null>(
    () => loadDeviceProfile(),
  );
  const [backupFromWallet, setBackupFromWallet] = useState(false);

  // Backup & Restore form state
  const [revealCode, setRevealCode] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [backupConfirmed, setBackupConfirmed] = useState(false);
  const [restoreInput, setRestoreInput] = useState("");
  const [revealEverydayPhrase, setRevealEverydayPhrase] = useState(false);

  // Preprod on-chain state
  const [seedUtxo, setSeedUtxo] = useState<SeedUtxo | undefined>(undefined);
  const [pqRegistered, setPqRegistered] = useState<boolean>(false);
  const [everydayLovelace, setEverydayLovelace] = useState<bigint | null>(null);
  const [everydayAssets, setEverydayAssets] = useState<Asset[]>([]);
  const [everydayUtxoCount, setEverydayUtxoCount] = useState<number>(0);
  const [protectedBalance, setProtectedBalance] =
    useState<ProtectedBalanceSummary | null>(null);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  // Swap form & Orders state (Preprod Minswap V2 + Relay-style venue picker)
  const [swapFrom, setSwapFrom] = useState<BalanceChoice>("everyday");
  const [swapOfferAda, setSwapOfferAda] = useState("5");
  const [swapTokenOut, setSwapTokenOut] = useState<DexToken | null>(null);
  const [swapTokenOptions, setSwapTokenOptions] = useState<DexToken[]>([]);
  const [swapTokenLoading, setSwapTokenLoading] = useState(false);
  const [swapPreferredDex, setSwapPreferredDex] =
    useState<DexVenueId>("auto");
  const [swapQuote, setSwapQuote] = useState<DexQuote | null>(null);
  const [swapQuoteLoading, setSwapQuoteLoading] = useState(false);
  const [swapQuoteError, setSwapQuoteError] = useState<string | null>(null);
  const [adaUsd, setAdaUsd] = useState<number | null>(null);
  const [trackedOrders, setTrackedOrders] = useState<
    Record<string, TrackedOrder>
  >({});

  // Modal / action state
  const [modal, setModal] = useState<ActiveModal>(null);
  const [recipientInput, setRecipientInput] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [selectedAssetUnit, setSelectedAssetUnit] = useState<string>("lovelace");
  const [tokenQtyInput, setTokenQtyInput] = useState("");
  const [setupInitialAda, setSetupInitialAda] = useState("3");

  // Command Box / chat (LLM-first intent → Confirmation Card — never signs)
  const [commandInput, setCommandInput] = useState("");
  const [commandSendFrom, setCommandSendFrom] =
    useState<BalanceChoice>("everyday");
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  type ChatCard = {
    id: string;
    role: "user" | "assistant" | "system";
    text: string;
    tone?: "plain" | "intent" | "receipt" | "error" | "info";
    rows?: Array<{ label: string; value: string }>;
    href?: string;
    hrefLabel?: string;
  };
  const [chatLog, setChatLog] = useState<ChatCard[]>([
    {
      id: "welcome",
      role: "system",
      text: "Say what you want. Nothing signs until you confirm.",
    },
  ]);
  const chatLogRef = useRef<HTMLDivElement>(null);
  /** Intent card waiting to flip into a receipt after sign. */
  const pendingIntentChatIdRef = useRef<string | null>(null);

  function pushChat(
    role: "user" | "assistant" | "system",
    text: string,
    extra?: Omit<ChatCard, "id" | "role" | "text">,
  ): string {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setChatLog((prev) => [
      ...prev,
      {
        id,
        role,
        text,
        ...extra,
      },
    ]);
    if (extra?.tone === "intent") {
      pendingIntentChatIdRef.current = id;
    }
    return id;
  }

  function dismissToast(id: string) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    const timer = toastTimers.current[id];
    if (timer) {
      window.clearTimeout(timer);
      delete toastTimers.current[id];
    }
  }

  function pushToast(toast: Omit<ToastNotice, "id"> & { id?: string }, ttlMs = 6500) {
    const id = toast.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => {
      const withoutDup = prev.filter((t) => t.id !== id);
      return [...withoutDup, { ...toast, id } as ToastNotice].slice(-4);
    });
    const existing = toastTimers.current[id];
    if (existing) window.clearTimeout(existing);
    if (ttlMs > 0) {
      toastTimers.current[id] = window.setTimeout(() => dismissToast(id), ttlMs);
    }
    return id;
  }

  function recordActivity(input: {
    title: string;
    txHash: string;
    kind?: ActivityKind;
    subtitle?: string;
    amount?: string;
    secondaryAmount?: string;
    meta?: Array<{ label: string; value: string }>;
  }) {
    const explorer = `https://preprod.cardanoscan.io/transaction/${input.txHash}`;
    const label = input.secondaryAmount
      ? `${input.title} · ${input.amount ?? ""} → ${input.secondaryAmount}`.replace(
          /\s+/g,
          " ",
        ).trim()
      : input.amount
        ? `${input.title} (${input.amount})`
        : input.title;
    const item: ActivityItem = {
      id: `${Date.now()}-${input.txHash.slice(0, 8)}`,
      kind: input.kind ?? activityKindFromLabel(input.title),
      label,
      title: input.title,
      subtitle: input.subtitle,
      amount: input.amount,
      secondaryAmount: input.secondaryAmount,
      txHash: input.txHash,
      at: Date.now(),
      meta: input.meta,
    };
    setActivity((prev) => [item, ...prev].slice(0, 80));
    pushToast({
      kind: "ok",
      title: input.secondaryAmount
        ? `${input.amount ?? ""} → ${input.secondaryAmount}`
        : label,
      body: shortAddr(input.txHash, 10, 8),
      href: explorer,
    });

    // Flip the pending Review card into Confirmed (one box, not two).
    const receiptText =
      input.secondaryAmount && input.amount
        ? `${input.title} · ${input.amount} → ${input.secondaryAmount}`
        : input.amount
          ? `${input.title} · ${input.amount}`
          : input.title;
    const receiptPatch = {
      role: "assistant" as const,
      text: chatApproxText(receiptText),
      tone: "receipt" as const,
      rows: [
        ...(input.meta ?? []).map((r) => ({
          label: r.label,
          value: chatApproxText(r.value),
        })),
        { label: "Tx", value: shortAddr(input.txHash, 10, 8) },
      ],
      href: explorer,
      hrefLabel: "View on Cardanoscan",
    };
    const pendingId = pendingIntentChatIdRef.current;
    pendingIntentChatIdRef.current = null;
    setChatLog((prev) => {
      const targetId =
        pendingId && prev.some((m) => m.id === pendingId)
          ? pendingId
          : [...prev].reverse().find((m) => m.tone === "intent")?.id;
      if (targetId) {
        return prev.map((m) =>
          m.id === targetId ? { ...m, ...receiptPatch } : m,
        );
      }
      return [
        ...prev,
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          ...receiptPatch,
        },
      ];
    });
  }

  // Sidebar panes
  type WalletPane =
    | "chat"
    | "balances"
    | "activity"
    | "swap"
    | "streams"
    | "stake"
    | "pay"
    | "settings";
  const [walletTab, setWalletTab] = useState<WalletPane>(() => {
    if (typeof window === "undefined") return "chat";
    const pane = new URLSearchParams(window.location.search).get("pane");
    // Legacy ?pane=assets redirects into Balances (merged).
    if (pane === "assets") return "balances";
    const allowed: WalletPane[] = [
      "chat",
      "balances",
      "activity",
      "swap",
      "streams",
      "stake",
      "pay",
      "settings",
    ];
    return pane && (allowed as string[]).includes(pane)
      ? (pane as WalletPane)
      : "chat";
  });
  const [detailSheet, setDetailSheet] = useState<DetailSheet>(null);
  const [sideNavOpen, setSideNavOpen] = useState(false);
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [stakeInfo, setStakeInfo] = useState<EverydayStakeInfo | null>(null);
  const [stakeRefreshing, setStakeRefreshing] = useState(false);
  const [selectedPoolId, setSelectedPoolId] = useState<string>(
    PREPROD_STAKE_POOLS[0]!.poolId,
  );
  const [customPoolInput, setCustomPoolInput] = useState("");
  const [stakeAmountAda, setStakeAmountAda] = useState("");
  const [stakeAmountTouched, setStakeAmountTouched] = useState(false);
  const [pendingDelegateAfterMove, setPendingDelegateAfterMove] = useState<
    string | null
  >(null);
  const [pendingStakeAction, setPendingStakeAction] =
    useState<PreparedEverydayStakeAction | null>(null);
  const [allStreams, setAllStreams] = useState<VestingStreamUtxo[]>([]);

  // Off-chain Payment Requests (Link + QR + CIP-20 label 674)
  const [incomingPayReq, setIncomingPayReq] = useState<PaymentRequest | null>(null);
  const [requestModalOpen, setRequestModalOpen] = useState<{
    target: BalanceChoice;
    recipient: string;
  } | null>(null);
  const [reqAmountInput, setReqAmountInput] = useState("50");
  const [reqAssetInput, setReqAssetInput] = useState("lovelace");
  const [reqNoteInput, setReqNoteInput] = useState("");
  const [activeRequestLink, setActiveRequestLink] = useState<{
    req: PaymentRequest;
    url: string;
    qrDataUrl: string;
  } | null>(null);
  const [createdRequests, setCreatedRequests] = useState<
    Array<{
      req: PaymentRequest;
      url: string;
      qrDataUrl: string;
      target: BalanceChoice;
      status: PaymentRequestStatus;
    }>
  >([]);
  const [viewRequestQr, setViewRequestQr] = useState<{
    label: string;
    url: string;
    qrDataUrl: string;
  } | null>(null);
  const [checkingPayRef, setCheckingPayRef] = useState<string | null>(null);
  const consumedRequestRefs = useMemo(() => new Set<string>(), []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("pay") === "1") {
      try {
        const parsed = parsePaymentRequestUrl(window.location.search);
        setIncomingPayReq(parsed);
      } catch (err) {
        setError(
          err instanceof Error
            ? `Invalid payment request link: ${err.message}`
            : "Invalid payment request link.",
        );
      }
    }
  }, []);
  const [streamFrom, setStreamFrom] = useState<BalanceChoice>("everyday");
  const [streamRecipient, setStreamRecipient] = useState("");
  const [streamAssetUnit, setStreamAssetUnit] = useState("lovelace");
  const [streamAmount, setStreamAmount] = useState("10");
  const [solverRunning, setSolverRunning] = useState(false);
  const [solverAddress, setSolverAddress] = useState<string | null>(null);
  const [marketNeedsFunds, setMarketNeedsFunds] = useState(false);
  const [streamRecoveryDays, setStreamRecoveryDays] = useState("");
  const [streamDurationKey, setStreamDurationKey] = useState("30d");
  const [streamStart, setStreamStart] = useState(() =>
    toLocalDatetimeValue(new Date(Date.now() + 5 * 60_000)),
  );
  const [streamEnd, setStreamEnd] = useState(() =>
    toLocalDatetimeValue(new Date(Date.now() + 30 * 24 * 3_600_000)),
  );
  const [streamNowMs, setStreamNowMs] = useState(() => Date.now());
  const [streamListTab, setStreamListTab] = useState<"incoming" | "outgoing">(
    "incoming",
  );
  const [streamComposeMode, setStreamComposeMode] = useState<
    "single" | "payroll"
  >("single");
  const [balancesHoldingsTab, setBalancesHoldingsTab] = useState<
    "tokens" | "nfts"
  >("tokens");
  const [payrollInput, setPayrollInput] = useState("");
  const [payrollRows, setPayrollRows] = useState<
    Array<{
      address: string;
      amountAda: string;
      lovelace: bigint;
      tokenTotal?: bigint;
      startMs: number;
      endMs: number;
    }>
  >([]);

  useEffect(() => {
    let active = true;
    detectPrfSupport().then((status) => {
      if (active) setPrfStatus(status);
    });
    return () => {
      active = false;
    };
  }, []);

  // Zero mutable secret buffers on tab close
  useEffect(() => {
    const onUnload = () => {
      session?.accounts.wipe();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [session]);

  // Build CetoneProtocol instance when session + Blockfrost Preprod key are ready
  const protocolHandle = useMemo(() => {
    if (!session || !blockfrostKey) return null;
    const provider = new BlockfrostProvider(blockfrostKey);
    const everydayWallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: session.accounts.everydayWords },
    });
    const cetone = new CetoneProtocol({
      provider,
      network: "preprod",
      networkId: 0,
      everydayWallet,
      pqKeyPair: session.accounts.pqKeyPair,
      seedUtxo,
    });
    return { provider, everydayWallet, cetone };
  }, [session, blockfrostKey, seedUtxo]);

  useEffect(() => {
    let cancelled = false;
    fetchAdaMicroPerStable()
      .then((micro) => {
        if (!cancelled) setAdaUsd(Number(micro) / 1e6);
      })
      .catch(() => {
        if (!cancelled) setAdaUsd(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!blockfrostKey) return;
    let cancelled = false;
    setSwapTokenLoading(true);
    const bf: string | ((p: string) => Promise<unknown>) = protocolHandle
      ? (p) => protocolHandle.provider.get(p)
      : blockfrostKey;
    listDexTokens({ blockfrost: bf, query: "", limit: 40 })
      .then((tokens) => {
        if (cancelled) return;
        const withoutAda = tokens.filter((t) => t.unit !== DEX_ADA_UNIT);
        setSwapTokenOptions(withoutAda);
        setSwapTokenOut((prev) => {
          if (prev && withoutAda.some((t) => t.unit === prev.unit)) return prev;
          const preferred =
            withoutAda.find(
              (t) =>
                t.ticker.toLowerCase() === "tusdm" ||
                t.unit === PREPROD_MARKET_UNIT,
            ) ??
            withoutAda.find((t) => t.ticker.toLowerCase() === "usdcx") ??
            withoutAda.find((t) => isLikelyUsdStable(t.ticker)) ??
            withoutAda[0] ??
            null;
          return preferred;
        });
      })
      .catch(() => {
        if (!cancelled) setSwapTokenOptions([]);
      })
      .finally(() => {
        if (!cancelled) setSwapTokenLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [blockfrostKey, protocolHandle]);

  useEffect(() => {
    if (!blockfrostKey || !swapTokenOut) {
      setSwapQuote(null);
      return;
    }
    let cancelled = false;
    const handle = window.setTimeout(() => {
      let amountIn: bigint;
      try {
        amountIn = parseDexAmountToBase(swapOfferAda.trim() || "0", 6);
      } catch {
        setSwapQuote(null);
        setSwapQuoteError(null);
        return;
      }
      if (amountIn <= 0n) {
        setSwapQuote(null);
        setSwapQuoteError(null);
        return;
      }
      setSwapQuoteLoading(true);
      setSwapQuoteError(null);
      const bf: string | ((p: string) => Promise<unknown>) = protocolHandle
        ? (p) => protocolHandle.provider.get(p)
        : blockfrostKey;
      quoteSwap({
        blockfrost: bf,
        tokenIn: DEX_ADA_UNIT,
        tokenOut: swapTokenOut.unit,
        amountIn,
        slippageBps: 100,
        preferredDex: swapPreferredDex,
      })
        .then((q) => {
          if (cancelled) return;
          setSwapQuote(q);
        })
        .catch((err) => {
          if (cancelled) return;
          setSwapQuote(null);
          setSwapQuoteError(
            err instanceof Error ? err.message : String(err),
          );
        })
        .finally(() => {
          if (!cancelled) setSwapQuoteLoading(false);
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [
    blockfrostKey,
    protocolHandle,
    swapOfferAda,
    swapTokenOut,
    swapPreferredDex,
  ]);

  useEffect(() => {
    let cancelled = false;
    const ping = () => {
      fetch("/api/solver/status")
        .then((r) => r.json())
        .then(
          (data: { running?: boolean; solverAddress?: string | null }) => {
            if (cancelled) return;
            setSolverRunning(Boolean(data.running));
            if (data.solverAddress) setSolverAddress(data.solverAddress);
          },
        )
        .catch(() => {
          if (!cancelled) setSolverRunning(false);
        });
    };
    ping();
    const id = window.setInterval(ping, 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, []);

  function logLooksLikeEmptyMarket(log: string): boolean {
    const l = log.toLowerCase();
    return (
      l.includes("0 are available") ||
      l.includes("insufficient_funds") ||
      l.includes("are missing") ||
      l.includes("inventory : 0") ||
      l.includes("holds 0 tusdm") ||
      l.includes("0 tusdm")
    );
  }

  async function requestSolverFill(): Promise<void> {
    try {
      const res = await fetch("/api/solver/fill", { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; log?: string };
      const log = data.log ?? res.statusText;
      if (!res.ok || !data.ok) {
        console.warn("[solver fill]", log);
        if (logLooksLikeEmptyMarket(log)) {
          setMarketNeedsFunds(true);
          pushToast({
            kind: "error",
            title: "Swap waiting — market has 0 tUSDM",
            body: "Your ADA order is on-chain. Fund the market wallet, then it fills automatically.",
          });
        }
      } else {
        setMarketNeedsFunds(false);
      }
    } catch (err) {
      console.warn("[solver fill]", err);
    }
  }

  async function openTusdmFaucet(
    target: "wallet" | "market" | string = "wallet",
  ) {
    const addr =
      target === "market"
        ? solverAddress
        : target === "wallet"
          ? session?.everydayAddress
          : target;
    if (addr) {
      try {
        await navigator.clipboard.writeText(addr);
        pushToast({
          kind: "ok",
          title: "Address copied",
          body:
            target === "market"
              ? "Paste the market wallet on tusdm.moneta.global so swaps can fill."
              : "Paste it at tusdm.moneta.global to claim tUSDM.",
        });
      } catch {
        /* ignore */
      }
    }
    window.open(PREPROD_MARKET_FAUCET_URL, "_blank", "noopener,noreferrer");
  }

  const swapDisplay = useMemo(() => {
    const adaNum = Number.parseFloat(swapOfferAda.trim() || "0");
    const adaOk = Number.isFinite(adaNum) && adaNum > 0;
    const payUsd =
      adaOk && adaUsd != null ? adaNum * adaUsd : null;
    const route = swapQuote?.best ?? null;
    const outHuman =
      route && swapTokenOut
        ? formatDexAmount(route.amountOut, swapTokenOut.decimals)
        : null;
    const outNum =
      route && swapTokenOut
        ? Number(route.amountOut) / 10 ** swapTokenOut.decimals
        : null;
    const perAda =
      adaOk && outNum != null && adaNum > 0 ? outNum / adaNum : null;
    const outUsd =
      outNum != null &&
      swapTokenOut &&
      isLikelyUsdStable(swapTokenOut.ticker)
        ? outNum
        : null;
    const rateToken =
      perAda != null && swapTokenOut
        ? `1 ADA → ~${perAda.toFixed(perAda >= 1 ? 2 : 4)} ${swapTokenOut.ticker}`
        : null;
    const rateUsd =
      adaUsd != null ? `ADA $${adaUsd.toFixed(adaUsd >= 1 ? 2 : 4)}` : null;
    return {
      payUsd,
      outHuman,
      outUsd,
      perAda,
      rateToken,
      rateUsd,
      minHuman:
        route && swapTokenOut
          ? formatDexAmount(route.minAmountOut, swapTokenOut.decimals)
          : null,
      impactPct: route ? route.priceImpactBps / 100 : null,
    };
  }, [swapOfferAda, adaUsd, swapQuote, swapTokenOut]);

  useEffect(() => {
    if (everydayLovelace === null || stakeAmountTouched) return;
    const reserve = 3_000_000n;
    const max = everydayLovelace > reserve ? everydayLovelace - reserve : 0n;
    setStakeAmountAda(max > 0n ? (Number(max) / 1e6).toFixed(2) : "0");
  }, [everydayLovelace, stakeAmountTouched]);

  useEffect(() => {
    if (walletTab !== "streams") return;
    setStreamNowMs(Date.now());
    const id = window.setInterval(() => setStreamNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [walletTab]);

  const myStreamCount = useMemo(() => {
    if (!session) return 0;
    const myHashes = new Set<string>([
      deserializeAddress(session.everydayAddress).pubKeyHash,
      session.accounts.pqScriptHash,
    ]);
    return allStreams.filter(
      (s) =>
        myHashes.has(s.datum.beneficiary.hash) ||
        myHashes.has(s.datum.locker.hash),
    ).length;
  }, [allStreams, session]);

  const streamAssetOptions = useMemo(() => {
    const sourceAssets =
      streamFrom === "protected" && protectedBalance
        ? protectedBalance.assets
        : everydayAssets;
    const held = formatNativeTokens(sourceAssets);
    const known = PREPROD_STABLECOINS.map((s) => ({
      unit: s.policyId + s.assetNameHex,
      name: s.ticker,
      policyId: s.policyId,
      qty: held.find((h) => h.unit === s.policyId + s.assetNameHex)?.qty ?? 0n,
    }));
    const extras = held.filter(
      (h) => !PREPROD_STABLECOINS.some((s) => s.policyId + s.assetNameHex === h.unit),
    );
    return [...known, ...extras];
  }, [streamFrom, protectedBalance, everydayAssets]);

  const refreshBalances = useCallback(
    async (
      runDiscovery = false,
      opts: { light?: boolean } = {},
    ): Promise<{
      everydayLovelace: bigint;
      protectedLovelace: bigint | null;
    } | null> => {
      if (!protocolHandle || !session) return null;
      setRefreshing(true);
      if (!opts.light) setError(null);
      try {
        await protocolHandle.everydayWallet.init();

        let activeSeed = seedUtxo;
        if (runDiscovery && !activeSeed) {
          const discovered =
            await protocolHandle.cetone.discoverProtectedWalletOnChain((p) =>
              protocolHandle.provider.get(p),
            );
          setPqRegistered(discovered.isRegistered);
          if (discovered.seedUtxo) {
            activeSeed = discovered.seedUtxo;
            setSeedUtxo(discovered.seedUtxo);
          }
        }

        const everyday = await protocolHandle.cetone.getEverydayBalance();
        setEverydayLovelace(everyday.lovelace);
        setEverydayAssets(everyday.assets);
        setEverydayUtxoCount(everyday.utxos.length);

        let protTotal: bigint | null = null;
        if (activeSeed) {
          protocolHandle.cetone.setSeedUtxo(activeSeed);
          const prot = await protocolHandle.cetone.getProtectedBalance();
          setProtectedBalance(prot);
          protTotal = prot.totalLovelace;
        } else {
          setProtectedBalance(null);
        }

        // Heavy order/stream sync only on full refresh (not post-tx polling)
        if (!opts.light) {
          try {
            const everydayPkh = deserializeAddress(session.everydayAddress)
              .pubKeyHash;
            const pqHash = session.accounts.pqScriptHash;
            const onChainOrders =
              await protocolHandle.cetone.listOpenSwapOrders();
            const mine = onChainOrders.filter(
              (o) =>
                o.datum.owner.hash === everydayPkh ||
                o.datum.owner.hash === pqHash,
            );
            const openByRef = new Map<string, SwapOrderUtxo>();
            for (const o of mine) {
              openByRef.set(
                `${o.utxo.input.txHash}#${o.utxo.input.outputIndex}`,
                o,
              );
            }

            setTrackedOrders((prev) => {
              const next: Record<string, TrackedOrder> = {};
              for (const [ref, entry] of Object.entries(prev)) {
                const live = openByRef.get(ref);
                if (live) {
                  next[ref] = { ...entry, status: "open", openOrder: live };
                } else if (entry.status === "cancelled") {
                  next[ref] = { ...entry, openOrder: undefined };
                } else {
                  next[ref] = {
                    ...entry,
                    status: "filled",
                    openOrder: undefined,
                  };
                }
              }
              for (const [ref, live] of openByRef.entries()) {
                if (!next[ref]) {
                  next[ref] = {
                    ref,
                    txHash: live.utxo.input.txHash,
                    from:
                      live.datum.owner.kind === "script"
                        ? "protected"
                        : "everyday",
                    offeredLovelace: live.datum.offeredLovelace,
                    wantedPolicy: live.datum.wantedPolicy,
                    wantedNameHex: live.datum.wantedNameHex,
                    minAmount: live.datum.minAmount,
                    deadline: live.datum.deadline,
                    status: "open",
                    openOrder: live,
                  };
                }
              }
              return next;
            });
          } catch {
            // Ignore transient order query errors so balance sync still succeeds
          }

          try {
            const streams = await protocolHandle.cetone.listStreams();
            setAllStreams(streams);
          } catch {
            // Ignore transient vesting query errors
          }
        }

        return {
          everydayLovelace: everyday.lovelace,
          protectedLovelace: protTotal,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("403") || msg.toLowerCase().includes("invalid project")) {
          setError(
            "Preprod connection rejected. Check VITE_BLOCKFROST_PROJECT_ID in .env.local.",
          );
        } else if (!opts.light) {
          setError(`Failed to sync with Cardano Preprod: ${msg}`);
        }
        return null;
      } finally {
        setRefreshing(false);
      }
    },
    [protocolHandle, session, seedUtxo],
  );

  const syncBalancesAfterTx = useCallback(
    async (before: {
      everyday: bigint | null;
      protected: bigint | null;
    }) => {
      for (const waitMs of [400, 1500, 3000, 5000]) {
        await sleep(waitMs);
        const latest = await refreshBalances(false, { light: true });
        if (!latest) continue;
        const everydayChanged =
          before.everyday === null ||
          latest.everydayLovelace !== before.everyday;
        const protectedChanged =
          before.protected === null ||
          latest.protectedLovelace === null ||
          latest.protectedLovelace !== before.protected;
        if (everydayChanged || protectedChanged) {
          void refreshBalances(false);
          return;
        }
      }
      void refreshBalances(true);
    },
    [refreshBalances],
  );

  async function linkChromeExtension(): Promise<void> {
    if (!session) {
      setExtensionSyncNote("Unlock the website wallet first.");
      return;
    }
    setExtensionSyncNote("Linking Chrome extension...");
    const res = await pushSessionToExtension(
      [...session.accounts.everydayWords],
      session.everydayAddress,
      session.credentialId,
      {
        publicKeyHex: session.accounts.pqKeyPair.publicKeyHex,
        secretKeyHex: session.accounts.pqKeyPair.secretKeyHex,
      },
      seedUtxo,
    );
    setExtensionSyncNote(
      res.ok
        ? "Chrome extension unlocked with this Spending account."
        : res.error ??
            "Extension did not respond. Reload the Cetone extension and keep this tab on localhost.",
    );
    if (res.ok) extensionLinkedAddr.current = session.everydayAddress;
  }

  // Push passkey session (and Protected seed when known) into the Chrome extension.
  useEffect(() => {
    if (screen !== "wallet" || !session || extensionAuth) return;
    void linkChromeExtension();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- link when wallet or Protected seed updates
  }, [screen, session?.everydayAddress, seedUtxo, extensionAuth]);

  // Auto-sync balances & discover Protected wallet when entering the wallet screen
  useEffect(() => {
    if (screen === "wallet" && protocolHandle) {
      refreshBalances(true);
    }
  }, [screen, protocolHandle, refreshBalances]);

  // Re-sync after tab focus / Vite HMR — in-memory UI can show a stale 0 briefly
  useEffect(() => {
    if (screen !== "wallet" || !protocolHandle) return;
    const resync = () => {
      if (document.visibilityState === "visible") {
        void refreshBalances(false, { light: true });
      }
    };
    window.addEventListener("focus", resync);
    document.addEventListener("visibilitychange", resync);
    return () => {
      window.removeEventListener("focus", resync);
      document.removeEventListener("visibilitychange", resync);
    };
  }, [screen, protocolHandle, refreshBalances]);

  useEffect(() => {
    if (!session) return;
    const next: DeviceProfile = {
      v: 1,
      mode: session.mode,
      everydayAddress: session.everydayAddress,
      credentialId: session.credentialId,
      rpId: session.rpId,
      pqPublicKeyHex: session.accounts.pqKeyPair.publicKeyHex,
      seedUtxo,
    };
    saveDeviceProfile(next);
    setDeviceProfile(next);
  }, [session, seedUtxo]);

  async function openSessionFromSecret(
    masterSecret: Uint8Array,
    mode: AuthMode,
    nextScreen: "backup" | "wallet",
    credentialId?: string,
    rpId: string = currentRpId(),
  ) {
    let accounts: DerivedCetoneAccounts;
    try {
      accounts = deriveAccountsFromMasterSecret(masterSecret);
    } finally {
      masterSecret.fill(0);
    }
    const everydayAddress = await deriveEverydayAddress(accounts.everydayWords);

    if (extensionAuth) {
      const bridge = await pushSessionToExtension(
        [...accounts.everydayWords],
        everydayAddress,
        credentialId,
        {
          publicKeyHex: accounts.pqKeyPair.publicKeyHex,
          secretKeyHex: accounts.pqKeyPair.secretKeyHex,
        },
      );
      if (!bridge.ok) {
        accounts.wipe();
        throw new Error(bridge.error ?? "Could not unlock the Cetone extension.");
      }
      setExtensionAuthDone(true);
      setSeedUtxo(undefined);
      setPqRegistered(false);
      setEverydayLovelace(null);
      setProtectedBalance(null);
      setModal(null);
      setActivity([]);
      setToasts([]);
      setCommandInput("");
      setCommandNotice(null);
      // Wipe after bridging — extension holds the live CIP-30 session.
      accounts.wipe();
      setSession(null);
      setRevealCode(false);
      setBackupConfirmed(false);
      setRevealEverydayPhrase(false);
      setBackupFromWallet(false);
      setScreen("welcome");
      setBusy(null);
      return;
    }

    const remembered =
      deviceProfile?.everydayAddress === everydayAddress
        ? deviceProfile
        : null;
    setSeedUtxo(remembered?.seedUtxo);
    setPqRegistered(false);
    setEverydayLovelace(null);
    setProtectedBalance(null);
    setModal(null);
    setActivity([]);
    setToasts([]);
    setCommandInput("");
    setCommandNotice(null);
    setSession((prev) => {
      prev?.accounts.wipe();
      return { mode, accounts, everydayAddress, credentialId, rpId };
    });
    setRevealCode(false);
    setBackupConfirmed(false);
    setRevealEverydayPhrase(false);
    setBackupFromWallet(false);
    setScreen(nextScreen);
  }

  async function handleCreatePasskey() {
    setError(null);
    setPrfRuntimeUnavailable(null);
    setBusy("Creating passkey with WebAuthn PRF...");
    try {
      const result = await createPasskeyWithPrf({ rpId: currentRpId() });
      await openSessionFromSecret(
        result.prfOutput,
        "passkey-prf",
        "backup",
        result.credentialId,
        result.rpId,
      );
    } catch (err) {
      if (err instanceof PrfUnsupportedError) {
        setPrfRuntimeUnavailable(err.message);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleUnlockPasskey() {
    setError(null);
    setPrfRuntimeUnavailable(null);
    setBusy("Waiting for passkey authentication...");
    try {
      const rpId = currentRpId();
      const storedId =
        deviceProfile?.rpId === rpId
          ? deviceProfile.credentialId
          : undefined;
      let result: Awaited<ReturnType<typeof unlockPasskeyWithPrf>>;
      try {
        result = await unlockPasskeyWithPrf({
          rpId,
          credentialId: storedId,
        });
      } catch (first) {
        if (!storedId) throw first;
        result = await unlockPasskeyWithPrf({ rpId });
      }
      await openSessionFromSecret(
        result.prfOutput,
        "passkey-prf",
        "wallet",
        result.credentialId,
        result.rpId,
      );
    } catch (err) {
      if (err instanceof PrfUnsupportedError) {
        setPrfRuntimeUnavailable(err.message);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleStartRecoveryOnly() {
    setError(null);
    setBusy("Generating 256-bit recovery secret in memory...");
    try {
      const secret = generateRecoveryOnlySecret();
      await openSessionFromSecret(secret, "recovery-only", "backup");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleRestore() {
    setError(null);
    setBusy("Validating recovery code and deriving both accounts...");
    try {
      const accounts = restoreAccountsFromRecoveryCode(restoreInput);
      const everydayAddress = await deriveEverydayAddress(
        accounts.everydayWords,
      );

      if (extensionAuth) {
        const bridge = await pushSessionToExtension(
          [...accounts.everydayWords],
          everydayAddress,
          undefined,
          {
            publicKeyHex: accounts.pqKeyPair.publicKeyHex,
            secretKeyHex: accounts.pqKeyPair.secretKeyHex,
          },
        );
        if (!bridge.ok) {
          accounts.wipe();
          throw new Error(
            bridge.error ?? "Could not unlock the Cetone extension.",
          );
        }
        accounts.wipe();
        setSession(null);
        setRestoreInput("");
        setExtensionAuthDone(true);
        setScreen("welcome");
        return;
      }

      setSeedUtxo(
        deviceProfile?.everydayAddress === everydayAddress
          ? deviceProfile.seedUtxo
          : undefined,
      );
      setPqRegistered(false);
      setEverydayLovelace(null);
      setProtectedBalance(null);
      setModal(null);
      setActivity([]);
      setToasts([]);
      setSession((prev) => {
        prev?.accounts.wipe();
        return {
          mode: "recovery-only",
          accounts,
          everydayAddress,
          rpId: currentRpId(),
        };
      });
      setRestoreInput("");
      setRevealEverydayPhrase(false);
      setScreen("wallet");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function handleLockAndWipe() {
    session?.accounts.wipe();
    setSession(null);
    setSeedUtxo(undefined);
    setEverydayLovelace(null);
    setProtectedBalance(null);
    setModal(null);
    setSigningProgress(null);
    setCommandInput("");
    setCommandNotice(null);
    setRevealCode(false);
    setRevealEverydayPhrase(false);
    setBackupConfirmed(false);
    setError(null);
    setScreen("welcome");
  }

  function handleForgetDevice() {
    handleLockAndWipe();
    clearDeviceProfile();
    setDeviceProfile(null);
  }

  async function copyText(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  }

  // ---- Transaction Preparation (computes EXACT fee BEFORE every signature) ----

  async function handlePrepareSetupProtected() {
    if (!protocolHandle) return;
    setError(null);
    setBusy("Calculating exact network fees and deposits on Cardano Preprod...");
    try {
      await protocolHandle.everydayWallet.init();
      const initialLov = parseAdaToLovelace(setupInitialAda);
      if (initialLov < 2_000_000n) {
        throw new Error(
          "Initial Protected deposit must be at least 2 ADA (min-UTxO for the wallet NFT).",
        );
      }
      const prepared = await protocolHandle.cetone.prepareSetupProtected(
        initialLov,
        { alreadyRegistered: pqRegistered },
      );
      setModal({ kind: "confirm-setup", prepared });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleExecuteSetup(prepared: PreparedProtectedSetup) {
    if (!session) return;
    setError(null);
    setModal(null);
    setSigningProgress("Starting one-time Protected setup...");
    try {
      const res = await prepared.execute((step) => setSigningProgress(step));
      setSeedUtxo(res.seedUtxo);
      setPqRegistered(true);
      recordActivity({
        kind: "setup",
        title: "Protected wallet created",
        subtitle: "Vault NFT minted · Spending funded deposit",
        txHash: res.mintTxHash,
      });
      setSigningProgress(null);
      void syncBalancesAfterTx({
        everyday: everydayLovelace,
        protected: protectedBalance?.totalLovelace ?? null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSigningProgress(null);
    } finally {
      setSigningProgress(null);
    }
  }

  async function handlePrepareTransfer() {
    if (!protocolHandle || !modal) return;
    setError(null);
    setBusy("Building transaction & calculating exact network fee...");
    try {
      await protocolHandle.everydayWallet.init();

      let lovelace: bigint;
      let extraAssets: Asset[] = [];
      if (selectedAssetUnit === "lovelace") {
        lovelace = parseAdaToLovelace(amountInput);
      } else {
        const qty = BigInt(tokenQtyInput.trim());
        if (qty <= 0n) {
          throw new Error("Enter a positive whole number for token amount.");
        }
        // Native token outputs on Cardano require a minimum ADA accompaniment (2 ADA)
        lovelace = 2_000_000n;
        extraAssets = [{ unit: selectedAssetUnit, quantity: qty.toString() }];
      }

      let prepared: PreparedTransfer;
      let resolvedHandle: string | undefined;
      if (modal.kind === "move-to-protected") {
        prepared = await protocolHandle.cetone.prepareMoveToProtected(
          lovelace,
          extraAssets,
        );
      } else if (modal.kind === "move-to-everyday") {
        prepared = await protocolHandle.cetone.prepareMoveToEveryday(
          lovelace,
          extraAssets,
        );
      } else if (modal.kind === "send") {
        const rawDest = recipientInput.trim();
        let dest = rawDest;
        if (rawDest.startsWith("$")) {
          setBusy(`Resolving ${rawDest} on Cardano Preprod...`);
          const resolved = await resolvePreprodHandle(rawDest, {
            blockfrostGet: (p) => protocolHandle.provider.get(p),
          });
          dest = resolved.address;
          resolvedHandle = resolved.handle;
          setBusy("Building transaction & calculating exact network fee...");
        } else if (!dest.startsWith("addr_test1")) {
          throw new Error(
            "Enter a valid Cardano Preprod address (addr_test1...) or $handle.",
          );
        }
        prepared =
          modal.balance === "everyday"
            ? await protocolHandle.cetone.prepareSendFromEveryday(
                dest,
                lovelace,
                "Send",
                extraAssets,
              )
            : await protocolHandle.cetone.prepareSendFromProtected(
                dest,
                lovelace,
                "Send",
                extraAssets.length > 0 ? { extraAssets } : {},
              );
      } else {
        return;
      }

      setModal({ kind: "confirm-transfer", prepared, resolvedHandle });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  /**
   * Run a natural-language intent from the Command Box.
   * With an LLM API key: LLM → schema validation → Confirmation Card.
   * Without a key: strict grammar only. Never signs by itself.
   */
  useEffect(() => {
    const el = chatLogRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [chatLog, busy, commandNotice]);

  async function handleRunCommand(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setCommandNotice(null);

    const spoken = commandInput.trim();
    if (!spoken) return;
    pushChat("user", spoken);
    setCommandInput("");

    let parsed: ParsedCommand;
    try {
      const llmConfig = llmApiKey.trim()
        ? {
            apiKey: llmApiKey.trim(),
            baseUrl: llmBaseUrl.trim() || undefined,
            model: llmModel.trim() || undefined,
          }
        : null;
      setBusy(llmConfig ? "Thinking…" : "Reading command…");
      const res = await parseCommandWithOptionalLlm(spoken, llmConfig);
      if (res.outcome === "reply") {
        pushChat("assistant", res.message);
        setBusy(null);
        return;
      }
      parsed = res.command;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushChat("assistant", msg, { tone: "error" });
      setBusy(null);
      return;
    } finally {
      setBusy(null);
    }

    if (parsed.kind === "balance") {
      if (!protocolHandle) {
        const msg =
          "Preprod is offline. Restart the app with VITE_BLOCKFROST_PROJECT_ID set.";
        setCommandNotice(msg);
        pushChat("assistant", msg, { tone: "error" });
        return;
      }
      const latest = await refreshBalances(true);
      if (latest) {
        pushChat("assistant", "Balances", {
          tone: "info",
          rows: [
            {
              label: "Spending",
              value: formatAda(latest.everydayLovelace),
            },
            {
              label: "Protected",
              value:
                latest.protectedLovelace !== null
                  ? formatAda(latest.protectedLovelace)
                  : "Not set up",
            },
          ],
        });
      }
      return;
    }

    if (!protocolHandle) {
      const msg =
        "Preprod is offline. Restart the app with VITE_BLOCKFROST_PROJECT_ID set.";
      pushChat("assistant", msg, { tone: "error" });
      return;
    }

    setBusy(
      parsed.kind === "swap"
        ? "Quoting best route…"
        : "Preparing confirmation…",
    );
    try {
      await protocolHandle.everydayWallet.init();

      if (parsed.kind === "move") {
        if (!protectedAddress) {
          throw new Error(
            'Protected is not set up yet. Click "Set up Protected" first.',
          );
        }
        const prepared =
          parsed.target === "protected"
            ? await protocolHandle.cetone.prepareMoveToProtected(
                parsed.lovelace,
              )
            : await protocolHandle.cetone.prepareMoveToEveryday(
                parsed.lovelace,
              );
        const toLabel =
          parsed.target === "protected" ? "Protected" : "Spending";
        const fromLabel =
          parsed.target === "protected" ? "Spending" : "Protected";
        pushChat("assistant", `Move ${parsed.amountAda} ADA`, {
          tone: "intent",
          rows: [
            { label: "From", value: fromLabel },
            { label: "To", value: toLabel },
            { label: "Amount", value: formatAda(prepared.amountLovelace) },
            { label: "Fee", value: formatAda(prepared.feeLovelace) },
          ],
        });
        setModal({ kind: "confirm-transfer", prepared });
        return;
      }

      if (parsed.kind === "swap") {
        if (!session || !blockfrostKey) {
          throw new Error(
            "Preprod is offline. Restart the app with VITE_BLOCKFROST_PROJECT_ID set.",
          );
        }
        // DEX v1 is Spending-only — ignore Pay-from Protected.
        setCommandSendFrom("everyday");
        if (parsed.lovelace < 2_000_000n) {
          throw new Error("Swap at least 2 ADA so the order covers min-UTxO.");
        }
        // Prefer the unit that actually has a Minswap V2 ADA pool (live inventory).
        const dexToken = await resolveDexTokenByTicker({
          blockfrost: blockfrostKey,
          ticker: parsed.token,
        });
        const wanted = dexToken
          ? {
              policyId: dexToken.policyId,
              assetNameHex: dexToken.assetNameHex,
              ticker: dexToken.ticker,
              decimals: dexToken.decimals,
            }
          : resolveWantedToken(parsed.token, PREPROD_MARKET_POLICY_ID);
        const tokenOutUnit = wanted.policyId + wanted.assetNameHex;
        if (!dexToken) {
          throw new Error(
            `No Preprod Minswap V2 pool for ${wanted.ticker}. Open Swap and pick a listed token (USDCx works).`,
          );
        }
        const { prepared, route } = await prepareDexSwap({
          blockfrostProjectId: blockfrostKey,
          everydayWords: session.accounts.everydayWords,
          sender: session.everydayAddress,
          tokenIn: DEX_ADA_UNIT,
          tokenOut: tokenOutUnit,
          amountIn: parsed.lovelace,
          slippageBps: 100,
          preferredDex: "auto",
        });
        const outLabel = formatDexAmount(
          route.minAmountOut,
          wanted.decimals,
        );
        const expectLabel = formatDexAmount(
          route.amountOut,
          wanted.decimals,
        );
        pushChat(
          "assistant",
          `Swap ${parsed.amountAda} ADA → ${wanted.ticker}`,
          {
            tone: "intent",
            rows: [
              { label: "You pay", value: formatAda(parsed.lovelace) },
              {
                label: "Receive ~",
                value: `${outLabel} ${wanted.ticker}`,
              },
              {
                label: "Expected",
                value: `~${expectLabel} ${wanted.ticker}`,
              },
              { label: "Venue", value: route.venueLabel },
              { label: "Fee", value: formatAda(prepared.feeLovelace) },
            ],
          },
        );
        setModal({
          kind: "confirm-transfer",
          prepared,
          orderAction: {
            kind: "create-dex-swap",
            from: "everyday",
            offeredLovelace: parsed.lovelace,
            wantedPolicy: wanted.policyId,
            wantedNameHex: wanted.assetNameHex,
            wantedTicker: wanted.ticker,
            wantedDecimals: wanted.decimals,
            minAmount: route.minAmountOut,
            expectedOut: route.amountOut,
            venue: route.venue,
            venueLabel: route.venueLabel,
          },
        });
        return;
      }

      if (parsed.kind === "stake") {
        await handlePrepareDelegate(parsed.pool);
        return;
      }

      if (parsed.kind === "request") {
        const target: BalanceChoice = protectedAddress ? "protected" : "everyday";
        const recipient = protectedAddress ?? session?.everydayAddress;
        if (!recipient) {
          throw new Error("Wallet address unavailable.");
        }
        const req = createPaymentRequest({
          recipient,
          amount: parsed.lovelace,
          asset: "lovelace",
          note: parsed.note,
        });
        const url = encodePaymentRequestUrl(
          req,
          `${window.location.origin}${window.location.pathname}`,
        );
        const qrDataUrl = await QRCode.toDataURL(url, { width: 200, margin: 1 });
        setActiveRequestLink({ req, url, qrDataUrl });
        setCreatedRequests((prev) => [
          { req, url, qrDataUrl, target, status: { status: "pending" } },
          ...prev,
        ]);
        pushChat("assistant", `Request ${parsed.amountAda} ADA`, {
          tone: "intent",
          rows: [
            {
              label: "To",
              value: target === "protected" ? "Protected" : "Spending",
            },
            { label: "Amount", value: formatAda(parsed.lovelace) },
            ...(parsed.note
              ? [{ label: "Note", value: parsed.note }]
              : []),
          ],
        });
        setRequestModalOpen({ target, recipient });
        setReqAmountInput(parsed.amountAda);
        setReqAssetInput("lovelace");
        setReqNoteInput(parsed.note ?? "");
        return;
      }

      if (parsed.kind === "stream") {
        let destAddress: string;
        let resolvedHandle: string | undefined;
        if (parsed.recipient.kind === "handle") {
          setBusy(`Resolving ${parsed.recipient.handle} on Cardano Preprod...`);
          const resolved = await resolvePreprodHandle(parsed.recipient.handle, {
            blockfrostGet: (p) => protocolHandle.provider.get(p),
          });
          destAddress = resolved.address;
          resolvedHandle = resolved.handle;
          setBusy("Building stream transaction & calculating exact fee...");
        } else {
          destAddress = parsed.recipient.address;
        }
        const sourceBalance: BalanceChoice =
          commandSendFrom === "protected" && protectedAddress
            ? "protected"
            : commandSendFrom;
        if (sourceBalance === "protected" && !protectedAddress) {
          throw new Error(
            'Protected is not set up yet. Switch "Send from" to Spending or set up Protected first.',
          );
        }
        const startTimeMs = Date.now() + 60_000;
        const endTimeMs = startTimeMs + parsed.durationMs;
        const { prepared } = await protocolHandle.cetone.prepareCreateStream({
          from: sourceBalance,
          beneficiary: { kind: "address", address: destAddress },
          totalLovelace: parsed.lovelace,
          startTimeMs,
          endTimeMs,
        });
        pushChat(
          "assistant",
          `Stream ${parsed.amountAda} ADA · ${parsed.durationLabel}`,
          {
            tone: "intent",
            rows: [
              {
                label: "From",
                value:
                  sourceBalance === "protected" ? "Protected" : "Spending",
              },
              {
                label: "To",
                value:
                  resolvedHandle ??
                  shortAddr(destAddress, 12, 10),
              },
              { label: "Amount", value: formatAda(prepared.amountLovelace) },
              { label: "Fee", value: formatAda(prepared.feeLovelace) },
            ],
          },
        );
        setModal({ kind: "confirm-transfer", prepared, resolvedHandle });
        return;
      }

      // parsed.kind === "send"
      let destAddress: string;
      let resolvedHandle: string | undefined;
      if (parsed.recipient.kind === "handle") {
        setBusy(
          `Resolving ${parsed.recipient.handle} on Cardano Preprod...`,
        );
        const resolved = await resolvePreprodHandle(parsed.recipient.handle, {
          blockfrostGet: (p) => protocolHandle.provider.get(p),
        });
        destAddress = resolved.address;
        resolvedHandle = resolved.handle;
        setBusy("Building transaction & calculating exact network fee...");
      } else {
        destAddress = parsed.recipient.address;
      }

      const sourceBalance: BalanceChoice =
        commandSendFrom === "protected" && protectedAddress
          ? "protected"
          : commandSendFrom;

      if (sourceBalance === "protected" && !protectedAddress) {
        throw new Error(
          'Protected is not set up yet. Switch "Send from" to Spending or set up Protected first.',
        );
      }

      const prepared =
        sourceBalance === "protected"
          ? await protocolHandle.cetone.prepareSendFromProtected(
              destAddress,
              parsed.lovelace,
              "Send",
            )
          : await protocolHandle.cetone.prepareSendFromEveryday(
              destAddress,
              parsed.lovelace,
              "Send",
            );

      pushChat("assistant", `Send ${parsed.amountAda} ADA`, {
        tone: "intent",
        rows: [
          {
            label: "From",
            value: sourceBalance === "protected" ? "Protected" : "Spending",
          },
          {
            label: "To",
            value: resolvedHandle ?? shortAddr(destAddress, 12, 10),
          },
          { label: "Amount", value: formatAda(prepared.amountLovelace) },
          { label: "Fee", value: formatAda(prepared.feeLovelace) },
        ],
      });
      setModal({ kind: "confirm-transfer", prepared, resolvedHandle });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushChat("assistant", msg, { tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareSwapOrder(e: FormEvent) {
    e.preventDefault();
    if (!protocolHandle || !session || !blockfrostKey) return;
    setError(null);
    // DEX v1 always spends Everyday — ignore any stale Pay-from state.
    setSwapFrom("everyday");
    if (!swapTokenOut) {
      setError("Pick a token to receive from Preprod Minswap pools.");
      return;
    }
    setBusy("Building Minswap order & calculating exact network fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const offeredLovelace = parseAdaToLovelace(swapOfferAda);
      if (offeredLovelace < 2_000_000n) {
        throw new Error("Swap at least 2 ADA so the order covers min-UTxO.");
      }
      const { prepared, route } = await prepareDexSwap({
        blockfrostProjectId: blockfrostKey,
        everydayWords: session.accounts.everydayWords,
        sender: session.everydayAddress,
        tokenIn: DEX_ADA_UNIT,
        tokenOut: swapTokenOut.unit,
        amountIn: offeredLovelace,
        slippageBps: 100,
        preferredDex: swapPreferredDex,
        quote: swapQuote ?? undefined,
      });

      setModal({
        kind: "confirm-transfer",
        prepared,
        orderAction: {
          kind: "create-dex-swap",
          from: "everyday",
          offeredLovelace,
          wantedPolicy: swapTokenOut.policyId,
          wantedNameHex: swapTokenOut.assetNameHex,
          wantedTicker: swapTokenOut.ticker,
          wantedDecimals: swapTokenOut.decimals,
          minAmount: route.minAmountOut,
          expectedOut: route.amountOut,
          venue: route.venue,
          venueLabel: route.venueLabel,
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareCreateStream(e: FormEvent) {
    e.preventDefault();
    if (!protocolHandle) return;
    setError(null);
    setBusy("Building stream & calculating exact network fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const startTimeMs = Date.parse(streamStart);
      const endTimeMs = Date.parse(streamEnd);
      if (!Number.isFinite(startTimeMs) || !Number.isFinite(endTimeMs)) {
        throw new Error("Enter valid start and end dates.");
      }
      let recoveryTimeMs: number | undefined;
      const recoveryTrim = streamRecoveryDays.trim();
      if (recoveryTrim) {
        const days = Number(recoveryTrim);
        if (!Number.isFinite(days) || days < 0) {
          throw new Error("Recovery days must be a non-negative number.");
        }
        recoveryTimeMs = endTimeMs + Math.floor(days * 86_400_000);
      }
      const rawRecip = streamRecipient.trim();
      let beneficiary:
        | { kind: "address"; address: string }
        | { kind: "protected" };
      let resolvedHandle: string | undefined;
      if (rawRecip.toLowerCase() === "protected") {
        beneficiary = { kind: "protected" };
      } else if (rawRecip.startsWith("$")) {
        setBusy(`Resolving ${rawRecip} on Cardano Preprod...`);
        const resolved = await resolvePreprodHandle(rawRecip, {
          blockfrostGet: (p) => protocolHandle.provider.get(p),
        });
        beneficiary = { kind: "address", address: resolved.address };
        resolvedHandle = resolved.handle;
        setBusy("Building stream & calculating exact network fee...");
      } else if (rawRecip.startsWith("addr_test1")) {
        beneficiary = { kind: "address", address: rawRecip };
      } else {
        throw new Error(
          'Enter a Preprod address (addr_test1...), $handle, or "protected".',
        );
      }
      const source: BalanceChoice =
        streamFrom === "protected" && protectedAddress ? "protected" : "everyday";
      let totalLovelace = 0n;
      let token:
        | { policyId: string; assetNameHex: string; total: bigint }
        | undefined;
      if (streamAssetUnit === "lovelace") {
        totalLovelace = parseAdaToLovelace(streamAmount);
      } else {
        const policyId = streamAssetUnit.slice(0, 56);
        const assetNameHex = streamAssetUnit.slice(56);
        const known = PREPROD_STABLECOINS.find(
          (s) => s.policyId === policyId && s.assetNameHex === assetNameHex,
        );
        const total = known
          ? parseStableToBaseUnits(streamAmount, known.decimals)
          : (() => {
              const trimmed = streamAmount.trim();
              if (!/^[1-9][0-9]*$/.test(trimmed)) {
                throw new Error(
                  "Token amount must be a positive whole integer (base units).",
                );
              }
              return BigInt(trimmed);
            })();
        token = { policyId, assetNameHex, total };
      }
      const { prepared } = await protocolHandle.cetone.prepareCreateStream({
        from: source,
        beneficiary,
        totalLovelace,
        token,
        startTimeMs,
        endTimeMs,
        recoveryTimeMs,
      });
      setModal({ kind: "confirm-transfer", prepared, resolvedHandle });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareClaimStream(stream: VestingStreamUtxo) {
    if (!protocolHandle) return;
    setError(null);
    setBusy("Building claim transaction & calculating exact fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const prepared = await protocolHandle.cetone.prepareClaimStream(stream);
      setModal({ kind: "confirm-transfer", prepared });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareReclaimStream(stream: VestingStreamUtxo) {
    if (!protocolHandle) return;
    setError(null);
    setBusy("Building reclaim transaction & calculating exact fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const prepared = await protocolHandle.cetone.prepareReclaimStream(stream);
      setModal({ kind: "confirm-transfer", prepared });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleCreatePaymentRequest(e: FormEvent) {
    e.preventDefault();
    if (!requestModalOpen) return;
    setError(null);
    try {
      const asset = reqAssetInput.trim().toLowerCase() || "lovelace";
      let baseAmount: bigint;
      if (asset === "lovelace") {
        baseAmount = parseAdaToLovelace(reqAmountInput);
      } else {
        const trimmed = reqAmountInput.trim();
        if (!/^[1-9][0-9]*$/.test(trimmed)) {
          throw new Error("Token amount must be a positive whole integer.");
        }
        baseAmount = BigInt(trimmed);
      }
      const req = createPaymentRequest({
        recipient: requestModalOpen.recipient,
        amount: baseAmount,
        asset,
        note: reqNoteInput.trim() || undefined,
      });
      const url = encodePaymentRequestUrl(
        req,
        `${window.location.origin}${window.location.pathname}`,
      );
      const qrDataUrl = await QRCode.toDataURL(url, { width: 200, margin: 1 });
      setActiveRequestLink({ req, url, qrDataUrl });
      setCreatedRequests((prev) => [
        {
          req,
          url,
          qrDataUrl,
          target: requestModalOpen.target,
          status: { status: "pending" },
        },
        ...prev,
      ]);
      pushToast({
        kind: "ok",
        title: "Payment request created",
        body: `${formatAda(baseAmount)} → ${requestModalOpen.target === "protected" ? "Protected" : "Spending"}`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCheckPaymentRequest(ref: string) {
    if (!blockfrostKey) {
      setError("Preprod is offline. Restart the app with VITE_BLOCKFROST_PROJECT_ID set.");
      return;
    }
    const targetItem = createdRequests.find((r) => r.req.ref === ref);
    if (!targetItem) return;
    if (targetItem.status.status === "paid") {
      pushToast({ kind: "ok", title: "Already paid", body: shortAddr(ref, 10, 6) });
      return;
    }
    setError(null);
    setCheckingPayRef(ref);
    try {
      const status = await watchPaymentRequestOnBlockfrost(
        blockfrostKey,
        targetItem.req,
        consumedRequestRefs,
        "preprod",
      );
      setCreatedRequests((prev) =>
        prev.map((item) => (item.req.ref === ref ? { ...item, status } : item)),
      );
      if (status.status === "paid") {
        pushToast({
          kind: "ok",
          title: "Payment received",
          body: status.txHash ? shortAddr(status.txHash, 10, 8) : "Marked paid on Preprod",
          href: status.txHash
            ? `https://preprod.cardanoscan.io/transaction/${status.txHash}`
            : undefined,
        });
      } else {
        pushToast({
          kind: "ok",
          title: "Still pending",
          body: "No matching CIP-20 payment found yet.",
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingPayRef(null);
    }
  }

  async function handlePayIncomingRequest(from: BalanceChoice) {
    if (!protocolHandle || !incomingPayReq) return;
    setError(null);
    setBusy("Preparing payment with CIP-20 reference metadata (label 674)...");
    try {
      await protocolHandle.everydayWallet.init();
      const meta674 = buildCip20RequestMetadata(
        incomingPayReq.ref,
        incomingPayReq.note,
      );
      const isLovelace = incomingPayReq.asset === "lovelace";
      const lovelace = isLovelace ? BigInt(incomingPayReq.amount) : 2_000_000n;
      const extraAssets: Asset[] = isLovelace
        ? []
        : [{ unit: incomingPayReq.asset, quantity: incomingPayReq.amount }];

      const prepared =
        from === "protected"
          ? await protocolHandle.cetone.prepareSendFromProtected(
              incomingPayReq.recipient,
              lovelace,
              `Pay Request (${incomingPayReq.ref.slice(0, 8)}...)`,
              { extraAssets, metadata674: meta674 },
            )
          : await protocolHandle.cetone.prepareSendFromEveryday(
              incomingPayReq.recipient,
              lovelace,
              `Pay Request (${incomingPayReq.ref.slice(0, 8)}...)`,
              extraAssets,
              meta674,
            );
      setIncomingPayReq(null);
      setModal({ kind: "confirm-transfer", prepared });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const refreshEverydayStakeInfo = useCallback(async () => {
    if (!protocolHandle || !blockfrostKey) return;
    setStakeRefreshing(true);
    try {
      await protocolHandle.everydayWallet.init();
      const rewardAddresses =
        await protocolHandle.everydayWallet.getRewardAddresses();
      const rewardAddress = rewardAddresses[0];
      if (!rewardAddress) return;
      const info = await getEverydayStakeInfo(
        blockfrostKey,
        rewardAddress,
        "preprod",
      );
      setStakeInfo(info);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStakeRefreshing(false);
    }
  }, [protocolHandle, blockfrostKey]);

  useEffect(() => {
    if (walletTab === "stake") {
      void refreshEverydayStakeInfo();
    }
  }, [walletTab, refreshEverydayStakeInfo]);

  async function handlePrepareDelegate(
    poolInput: string,
    opts: { skipAmountSplit?: boolean } = {},
  ) {
    if (!protocolHandle || !blockfrostKey) {
      setError(
        "Preprod is offline. Restart the app with VITE_BLOCKFROST_PROJECT_ID set.",
      );
      return;
    }
    setError(null);
    setBusy("Building Spending delegation transaction & calculating deposit + fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const rewardAddresses =
        await protocolHandle.everydayWallet.getRewardAddresses();
      const rewardAddress = rewardAddresses[0];
      if (!rewardAddress) {
        throw new Error("Spending wallet has no stake address.");
      }

      if (!opts.skipAmountSplit && everydayLovelace !== null) {
        const stakeLov = parseAdaToLovelace(
          stakeAmountAda.trim() || "0",
        );
        const reserve = 3_000_000n;
        const maxStake =
          everydayLovelace > reserve ? everydayLovelace - reserve : 0n;
        if (stakeLov <= 0n) {
          throw new Error("Enter how much Spending ADA you want to stake.");
        }
        if (stakeLov > maxStake) {
          throw new Error(
            `Max you can stake right now is ${formatAda(maxStake)} (keeps ~3 ADA for fees / deposit).`,
          );
        }
        const leftover = everydayLovelace - stakeLov;
        if (leftover >= 2_000_000n) {
          if (!protectedAddress) {
            throw new Error(
              "To stake only part of your ADA, set up Protected first — leftover Spending ADA is moved there, then we delegate.",
            );
          }
          setPendingDelegateAfterMove(poolInput.trim());
          setAmountInput((Number(leftover) / 1e6).toFixed(6).replace(/\.?0+$/, ""));
          setSelectedAssetUnit("lovelace");
          setBusy("Moving leftover ADA to Protected before staking...");
          const preparedMove =
            await protocolHandle.cetone.prepareMoveToProtected(leftover);
          setModal({ kind: "confirm-transfer", prepared: preparedMove });
          return;
        }
      }

      const current = await getEverydayStakeInfo(
        blockfrostKey,
        rewardAddress,
        "preprod",
      );
      setStakeInfo(current);
      const prepared = await prepareDelegateEveryday(
        protocolHandle.everydayWallet,
        protocolHandle.provider,
        poolInput,
        current.registered,
      );
      setPendingStakeAction(prepared);
    } catch (err) {
      setPendingDelegateAfterMove(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareWithdrawRewards() {
    if (!protocolHandle || !blockfrostKey || !stakeInfo) return;
    setError(null);
    setBusy("Building Spending reward withdrawal & calculating fee...");
    try {
      const prepared = await prepareWithdrawEverydayRewards(
        protocolHandle.everydayWallet,
        protocolHandle.provider,
        stakeInfo.withdrawableLovelace,
      );
      setPendingStakeAction(prepared);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmStakeAction() {
    if (!pendingStakeAction) return;
    const action = pendingStakeAction;
    setError(null);
    setSigningProgress("Starting Spending staking transaction...");
    try {
      const res = await action.signAndSubmit((step) =>
        setSigningProgress(step),
      );
      setPendingStakeAction(null);
      recordActivity({
        kind: "stake",
        title: action.actionLabel,
        subtitle: "Spending staking",
        amount:
          action.withdrawableLovelace !== undefined
            ? formatAda(action.withdrawableLovelace)
            : undefined,
        txHash: res.txHash,
        meta: [
          ...(action.poolId
            ? [{ label: "Pool", value: shortAddr(action.poolId, 10, 8) }]
            : []),
          {
            label: "Fee",
            value: formatAda(action.feeLovelace),
          },
        ],
      });
      await refreshEverydayStakeInfo();
      await refreshBalances(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningProgress(null);
    }
  }

  function handleReviewPayroll() {
    setError(null);
    try {
      const lines = payrollInput
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#"));
      if (lines.length === 0) {
        throw new Error(
          "Paste one or more rows formatted as: addr_test1..., amount, startISO, endISO",
        );
      }
      const useToken = streamAssetUnit !== "lovelace";
      const parsed: Array<{
        address: string;
        amountAda: string;
        lovelace: bigint;
        tokenTotal?: bigint;
        startMs: number;
        endMs: number;
      }> = [];
      for (let i = 0; i < lines.length; i++) {
        const cols = lines[i]!.split(",").map((c) => c.trim());
        if (cols.length !== 4) {
          throw new Error(
            `Row ${i + 1}: expected 4 comma-separated columns (address, amount, start, end).`,
          );
        }
        const [address, amountAda, startStr, endStr] = cols;
        if (!address!.startsWith("addr_test1")) {
          throw new Error(
            `Row ${i + 1}: address must be a Cardano Preprod address (addr_test1...).`,
          );
        }
        const startMs = Date.parse(startStr!);
        const endMs = Date.parse(endStr!);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !(startMs < endMs)) {
          throw new Error(
            `Row ${i + 1}: invalid schedule — start must be strictly before end.`,
          );
        }
        if (useToken) {
          const policyId = streamAssetUnit.slice(0, 56);
          const assetNameHex = streamAssetUnit.slice(56);
          const known = PREPROD_STABLECOINS.find(
            (s) =>
              s.policyId === policyId && s.assetNameHex === assetNameHex,
          );
          const tokenTotal = known
            ? parseStableToBaseUnits(amountAda!, known.decimals)
            : (() => {
                const trimmed = amountAda!.trim();
                if (!/^[1-9][0-9]*$/.test(trimmed)) {
                  throw new Error(
                    `Row ${i + 1}: token amount must be a positive whole integer.`,
                  );
                }
                return BigInt(trimmed);
              })();
          parsed.push({
            address: address!,
            amountAda: amountAda!,
            lovelace: 0n,
            tokenTotal,
            startMs,
            endMs,
          });
        } else {
          const lovelace = parseAdaToLovelace(amountAda!);
          parsed.push({
            address: address!,
            amountAda: amountAda!,
            lovelace,
            startMs,
            endMs,
          });
        }
      }
      setPayrollRows(parsed);
    } catch (err) {
      setPayrollRows([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handlePreparePayrollRow(index: number) {
    if (!protocolHandle || !payrollRows[index]) return;
    const row = payrollRows[index]!;
    setError(null);
    setBusy(`Building payroll stream #${index + 1} & calculating exact fee...`);
    try {
      await protocolHandle.everydayWallet.init();
      const source: BalanceChoice =
        streamFrom === "protected" && protectedAddress ? "protected" : "everyday";
      let token:
        | { policyId: string; assetNameHex: string; total: bigint }
        | undefined;
      if (row.tokenTotal !== undefined) {
        if (streamAssetUnit === "lovelace") {
          throw new Error(
            "Select a native token asset before creating token payroll streams.",
          );
        }
        token = {
          policyId: streamAssetUnit.slice(0, 56),
          assetNameHex: streamAssetUnit.slice(56),
          total: row.tokenTotal,
        };
      }
      const { prepared } = await protocolHandle.cetone.prepareCreateStream({
        from: source,
        beneficiary: { kind: "address", address: row.address },
        totalLovelace: row.lovelace,
        token,
        startTimeMs: row.startMs,
        endTimeMs: row.endMs,
      });
      setModal({ kind: "confirm-transfer", prepared });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareCancelOrder(order: TrackedOrder) {
    if (!protocolHandle || !order.openOrder) return;
    setError(null);
    setBusy("Building cancel order transaction & calculating exact fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const prepared = await protocolHandle.cetone.prepareCancelOrder(
        order.openOrder,
      );
      setModal({
        kind: "confirm-transfer",
        prepared,
        orderAction: { kind: "cancel-order", ref: order.ref },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmAndSignTransfer(
    prepared: PreparedTransfer,
    orderAction?: PendingOrderAction,
  ) {
    setError(null);
    setModal(null);
    setSigningProgress(
      prepared.kind === "protected"
        ? "Preparing SLH-DSA-SHA2-128s signature..."
        : "Signing with Spending key...",
    );
    try {
      const { txHash } = await prepared.signAndSubmit((step) =>
        setSigningProgress(step),
      );
      if (orderAction?.kind === "create-dex-swap") {
        const outLabel = formatDexAmount(
          orderAction.minAmount,
          orderAction.wantedDecimals,
        );
        const payLabel = formatAda(orderAction.offeredLovelace);
        recordActivity({
          kind: "swap",
          title: "Swap",
          subtitle: `${orderAction.venueLabel} · ${SPENDING_LABEL}`,
          amount: payLabel,
          secondaryAmount: `~${outLabel} ${orderAction.wantedTicker}`,
          txHash,
          meta: [
            { label: "You paid", value: payLabel },
            {
              label: "Receive ~",
              value: `${outLabel} ${orderAction.wantedTicker}`,
            },
            {
              label: "Expected",
              value: `~${formatDexAmount(orderAction.expectedOut, orderAction.wantedDecimals)} ${orderAction.wantedTicker}`,
            },
            { label: "Venue", value: orderAction.venueLabel },
          ],
        });
        const ref = `${txHash}#0`;
        setTrackedOrders((prev) => ({
          ...prev,
          [ref]: {
            ref,
            txHash,
            from: "everyday",
            offeredLovelace: orderAction.offeredLovelace,
            wantedPolicy: orderAction.wantedPolicy,
            wantedNameHex: orderAction.wantedNameHex,
            wantedTicker: orderAction.wantedTicker,
            wantedDecimals: orderAction.wantedDecimals,
            minAmount: orderAction.minAmount,
            deadline: Date.now() + 10 * 60_000,
            status: "submitted",
            venueLabel: orderAction.venueLabel,
          },
        }));
        pushToast({
          kind: "progress",
          title: "Submitted to Minswap",
          body: "Batcher fills against pool liquidity in about 1–2 minutes.",
        });
        void refreshBalances(false);
      } else if (orderAction?.kind === "cancel-order") {
        const existing = trackedOrders[orderAction.ref];
        if (existing) {
          const wanted = swapWantedDisplay(
            existing.wantedPolicy,
            existing.wantedNameHex,
            existing.minAmount,
          );
          recordActivity({
            kind: "cancel",
            title: "Cancelled swap",
            subtitle: "Order returned to your wallet",
            amount: formatAda(existing.offeredLovelace),
            secondaryAmount: wanted.formatted,
            txHash,
            meta: [
              { label: "Order", value: shortAddr(existing.ref, 10, 8) },
              { label: "Pair", value: `ADA → ${wanted.ticker}` },
            ],
          });
        } else {
          recordActivity({
            kind: "cancel",
            title: "Cancelled swap",
            amount: formatAda(prepared.amountLovelace),
            txHash,
          });
        }
        setTrackedOrders((prev) => {
          const cur = prev[orderAction.ref];
          if (!cur) return prev;
          return {
            ...prev,
            [orderAction.ref]: {
              ...cur,
              status: "cancelled",
              openOrder: undefined,
            },
          };
        });
      } else {
        const kind = activityKindFromLabel(prepared.actionLabel);
        const toLabel =
          protectedAddress && prepared.recipient === protectedAddress
            ? "Protected"
            : session?.everydayAddress &&
                prepared.recipient === session.everydayAddress
              ? "Spending"
              : shortAddr(prepared.recipient, 12, 10);
        const fromLabel =
          prepared.kind === "protected" ? "Protected" : "Spending";
        recordActivity({
          kind,
          title: prepared.actionLabel,
          subtitle:
            prepared.kind === "protected"
              ? "Signed with SLH-DSA (Protected)"
              : "Signed with Spending (Ed25519)",
          amount: formatAda(prepared.amountLovelace),
          txHash,
          meta: [
            { label: "From", value: fromLabel },
            { label: "To", value: toLabel },
            { label: "Fee", value: formatAda(prepared.feeLovelace) },
          ],
        });
      }

      setRecipientInput("");
      setAmountInput("");
      // Clear progress toast immediately — balance sync runs quietly in background.
      setSigningProgress(null);
      setWalletTab("chat");
      setSideNavOpen(false);
      const continueStakePool = pendingDelegateAfterMove;
      if (
        continueStakePool &&
        prepared.actionLabel.toLowerCase().includes("protected")
      ) {
        setPendingDelegateAfterMove(null);
        void syncBalancesAfterTx({
          everyday: everydayLovelace,
          protected: protectedBalance?.totalLovelace ?? null,
        }).then(() => {
          void handlePrepareDelegate(continueStakePool, {
            skipAmountSplit: true,
          });
        });
        return;
      }
      void syncBalancesAfterTx({
        everyday: everydayLovelace,
        protected: protectedBalance?.totalLovelace ?? null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSigningProgress(null);
    } finally {
      setSigningProgress(null);
    }
  }

  const prfUnsupportedReason =
    prfRuntimeUnavailable ??
    (prfStatus && !prfStatus.supported
      ? prfStatus.reason ??
        "WebAuthn PRF is not supported on this browser or authenticator."
      : null);

  const protectedAddress = useMemo(() => {
    if (!protocolHandle || !seedUtxo) return null;
    try {
      return protocolHandle.cetone.protectedAddress(seedUtxo);
    } catch {
      return null;
    }
  }, [protocolHandle, seedUtxo]);

  useEffect(() => {
    setCommandSendFrom(protectedAddress ? "protected" : "everyday");
    // DEX swap is Everyday-only — don't flip Pay-from when Protected appears.
    setSwapFrom("everyday");
  }, [protectedAddress]);

  useEffect(() => {
    document.documentElement.classList.add("marketing");
    return () => document.documentElement.classList.remove("marketing");
  }, []);

  useEffect(() => {
    const onHash = () => {
      setSurface(window.location.hash === "#wallet" ? "wallet" : "marketing");
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  function openWallet() {
    window.location.hash = "wallet";
    setSurface("wallet");
    window.scrollTo(0, 0);
  }

  function backToSite() {
    if (window.location.hash) {
      history.pushState("", document.title, window.location.pathname + window.location.search);
    }
    setSurface("marketing");
    document.documentElement.style.overflow = "";
    document.body.style.overflow = "";
    requestAnimationFrame(() => window.scrollTo(0, 0));
  }

  function goSection(id: "platform" | "proof" | "faq") {
    if (surface !== "marketing") {
      setSurface("marketing");
      window.location.hash = id;
      return;
    }
    window.location.hash = id;
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const walletUnlocked = screen === "wallet" && !!session;
  const inWalletApp = surface === "wallet" && walletUnlocked;
  const paneLabels: Record<WalletPane, string> = {
    chat: "Chat",
    balances: "Balances",
    activity: "Activity",
    swap: "Swap",
    streams: "Streams",
    stake: "Stake",
    pay: "Pay",
    settings: "Settings",
  };

  const portfolioHoldings = useMemo(() => {
    const everyday = classifyHoldings(everydayAssets, "everyday");
    const protectedOnes = classifyHoldings(
      protectedBalance?.assets ?? [],
      "protected",
    );
    const all = [...everyday, ...protectedOnes];
    return {
      tokens: all.filter((h) => h.kind === "token"),
      nfts: all.filter((h) => h.kind === "nft"),
    };
  }, [everydayAssets, protectedBalance]);

  // Sync floating toasts for progress + errors (never push layout)
  useEffect(() => {
    const progressId = "toast-progress";
    if (signingProgress) {
      // Hard cap so a stuck step can never pin the toast forever
      pushToast(
        { id: progressId, kind: "progress", title: signingProgress },
        20_000,
      );
    } else {
      dismissToast(progressId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signingProgress]);

  useEffect(() => {
    if (!error) return;
    pushToast({
      kind: "error",
      title: "Something went wrong",
      body: error,
    }, 8000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  useEffect(() => {
    if (inWalletApp) {
      document.documentElement.style.overflow = "hidden";
      document.body.style.overflow = "hidden";
    } else {
      document.documentElement.style.overflow = "";
      document.body.style.overflow = "";
    }
    return () => {
      document.documentElement.style.overflow = "";
      document.body.style.overflow = "";
    };
  }, [inWalletApp]);

  return (
    <div className={`mk ${inWalletApp ? "mk-app" : "mk-site"}`}>
      {(surface === "marketing" || !inWalletApp) && (
        <SiteNav
          surface={surface}
          onHome={backToSite}
          onOpenWallet={openWallet}
          onSection={goSection}
        />
      )}

      {surface === "marketing" ? (
        <Landing key="marketing" onOpenWallet={openWallet} />
      ) : (
    <div className={`shell wallet-shell ${walletUnlocked ? "is-open" : "is-locked"}`}>

      {/* Floating side notifications — never push layout */}
      {toasts.length > 0 && (
        <div className="wa-toasts" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`wa-toast is-${t.kind}`} role="status">
              <div className="wa-toast-body">
                {t.kind === "progress" && (
                  <div className="spinner" aria-hidden="true" />
                )}
                <div>
                  <strong>{t.title}</strong>
                  {t.kind === "ok" && t.href ? (
                    <a href={t.href} target="_blank" rel="noreferrer">
                      {t.body ?? "View on explorer"}
                    </a>
                  ) : t.body ? (
                    <p>{t.body}</p>
                  ) : null}
                </div>
              </div>
              {t.kind !== "progress" && (
                <button
                  type="button"
                  className="wa-toast-close"
                  aria-label="Dismiss"
                  onClick={() => dismissToast(t.id)}
                >
                  ×
                </button>
              )}
              {t.kind === "ok" && (
                <button
                  type="button"
                  className="wa-toast-link"
                  onClick={() => {
                    setWalletTab("activity");
                    dismissToast(t.id);
                    if (screen !== "wallet") return;
                  }}
                >
                  Activity
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* ---------------- WELCOME SCREEN ---------------- */}
      {screen === "welcome" && (
        <main className="wa-unlock">
          <div className="wa-unlock-mark" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
          <h2>
            {extensionAuth
              ? "Unlock extension"
              : deviceProfile
                ? "Welcome back"
                : "Open Cetone"}
          </h2>
          <p className="wa-unlock-lead">
            {extensionAuth
              ? "Sign in with the same passkey you use on Cetone. This tab unlocks the Chrome Spending extension."
              : deviceProfile
                ? "Sign in with your passkey to unlock this Spending account. Signing keys stay on this device."
                : "Spending for day-to-day. Protected for holdings. Signing keys stay on this device."}
          </p>
          {deviceProfile && !extensionAuth ? (
            <p className="wa-unlock-meta" style={{ marginTop: 0 }}>
              <code>{deviceProfile.everydayAddress}</code>
            </p>
          ) : null}

          {extensionAuth ? (
            <div className="banner banner-warn" role="status">
              <strong>Cetone Everyday extension</strong>
              Complete passkey sign-in here so the extension receives your Spending
              account. Keep this tab on the same site you chose in the extension
              (hosted wallet or localhost).
            </div>
          ) : null}

          {extensionAuthDone ? (
            <div className="banner" role="status">
              <strong>Extension unlocked</strong>
              You can close this tab and reopen the Cetone Everyday popup.
            </div>
          ) : null}

          {prfUnsupportedReason ? (
            <div className="banner banner-warn" role="status">
              <strong>Passkeys unavailable here</strong>
              {prfUnsupportedReason}
            </div>
          ) : null}

          {!extensionAuthDone ? (
          <div className="wa-unlock-stack">
            {!prfUnsupportedReason && (
              <>
                {deviceProfile?.credentialId || extensionAuth ? (
                  <button
                    className="btn btn-primary"
                    onClick={handleUnlockPasskey}
                    disabled={busy !== null}
                  >
                    {busy ?? "Sign in with passkey"}
                  </button>
                ) : null}
                {!extensionAuth && !deviceProfile?.credentialId ? (
                  <button
                    className="btn btn-primary"
                    onClick={handleCreatePasskey}
                    disabled={busy !== null}
                  >
                    {busy ?? "Create with passkey"}
                  </button>
                ) : null}
                {!extensionAuth && deviceProfile?.credentialId ? (
                  <button
                    className="btn"
                    onClick={handleCreatePasskey}
                    disabled={busy !== null}
                  >
                    {busy ?? "Create a new passkey"}
                  </button>
                ) : null}
                {!deviceProfile?.credentialId && !extensionAuth ? (
                  <button
                    className="btn"
                    onClick={handleUnlockPasskey}
                    disabled={busy !== null}
                  >
                    {busy ?? "Sign in with passkey"}
                  </button>
                ) : null}
              </>
            )}
            <button
              className="btn"
              onClick={() => {
                setError(null);
                setScreen("restore");
              }}
              disabled={busy !== null}
            >
              Restore recovery code
            </button>
            {!extensionAuth ? (
              <button
                className="btn"
                onClick={handleStartRecoveryOnly}
                disabled={busy !== null}
              >
                {prfUnsupportedReason
                  ? "Continue without passkey"
                  : "Use recovery-code only"}
              </button>
            ) : null}
            {deviceProfile && !extensionAuth ? (
              <button
                className="btn"
                onClick={handleForgetDevice}
                disabled={busy !== null}
              >
                Forget this device
              </button>
            ) : null}
          </div>
          ) : null}

          <p className="wa-unlock-meta">
            Preprod · <code>{prfStatus?.rpId ?? currentRpId()}</code>
          </p>
        </main>
      )}

      {/* ---------------- BACKUP SCREEN ---------------- */}
      {screen === "backup" && session && (
        <main className="card" style={{ maxWidth: 520, margin: "1.5rem auto" }}>
          <h2>Save your recovery code</h2>
          <p className="subtitle">
            One <code>CTN1-…</code> code restores both accounts. Store it offline.
          </p>

          <div className="banner banner-warn">
            <strong>Save this recovery code</strong>
            Closing the tab locks the wallet. The same passkey on this site
            unlocks it again. Spending&apos;s 24 words alone cannot recover
            Protected.
          </div>

          <span className="field-label">Dual-Account Recovery Code</span>
          <div
            className={`code-box ${revealCode ? "" : "code-blurred"}`}
            data-testid="recovery-code"
          >
            {session.accounts.recoveryCode}
          </div>

          <div className="actions">
            <button
              className="btn"
              onClick={() => setRevealCode((v) => !v)}
              type="button"
            >
              {revealCode ? "Hide Recovery Code" : "Reveal Recovery Code"}
            </button>
            <button
              className="btn"
              onClick={() =>
                copyText("recovery", session.accounts.recoveryCode)
              }
              type="button"
            >
              {copiedKey === "recovery" ? "Copied!" : "Copy Recovery Code"}
            </button>
          </div>

          {!backupFromWallet && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={backupConfirmed}
                onChange={(e) => setBackupConfirmed(e.target.checked)}
              />
              <span>I saved this recovery code offline.</span>
            </label>
          )}

          <div className="actions">
            <button
              className="btn btn-primary"
              disabled={!backupFromWallet && !backupConfirmed}
              onClick={() => {
                setBackupFromWallet(false);
                setScreen("wallet");
              }}
            >
              {backupFromWallet ? "Back to Wallet" : "Continue to Wallet"}
            </button>
            <button className="btn btn-danger" onClick={handleLockAndWipe}>
              Cancel &amp; Wipe Memory
            </button>
          </div>
        </main>
      )}

      {/* ---------------- RESTORE SCREEN ---------------- */}
      {screen === "restore" && (
        <main className="card" style={{ maxWidth: 520, margin: "1.5rem auto" }}>
          <h2>Restore wallet</h2>
          <p className="subtitle">Paste your <code>CTN1-…</code> recovery code.</p>

          <label className="field-label" htmlFor="recovery-input">
            Recovery Code
          </label>
          <textarea
            id="recovery-input"
            className="code-input"
            placeholder="CTN1-XXXX-XXXX-XXXX-..."
            value={restoreInput}
            onChange={(e) => setRestoreInput(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />

          <div className="actions">
            <button
              className="btn btn-primary"
              onClick={handleRestore}
              disabled={busy !== null || restoreInput.trim().length === 0}
            >
              {busy ?? "Restore Both Accounts"}
            </button>
            <button
              className="btn"
              onClick={() => {
                setError(null);
                setScreen("welcome");
              }}
              disabled={busy !== null}
            >
              Back
            </button>
          </div>
        </main>
      )}

      {/* ---------------- MAIN WALLET SCREEN ---------------- */}
      {screen === "wallet" && session && (
        <div
          className={`wa-app ${sideNavOpen ? "is-nav-open" : ""} ${sideCollapsed ? "is-collapsed" : ""}`}
        >
          <aside className="wa-side" aria-label="Wallet">
            <div className="wa-side-top">
              <button type="button" className="wa-side-brand" onClick={backToSite} title="Back to site">
                <span className="wa-side-mark" aria-hidden="true">
                  <span /><span /><span /><span />
                </span>
                <span className="wa-side-word">Cetone</span>
              </button>
              <button
                type="button"
                className="wa-collapse-btn"
                onClick={() => setSideCollapsed((v) => !v)}
                aria-label={sideCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                title={sideCollapsed ? "Expand" : "Collapse"}
              >
                {sideCollapsed ? "»" : "«"}
              </button>
            </div>
            <nav className="wa-side-nav">
              {(
                [
                  ["chat", "Chat"],
                  ["balances", "Balances"],
                  ["activity", "Activity"],
                  ["swap", "Swap"],
                  ["streams", "Streams"],
                  ["stake", "Stake"],
                  ["pay", "Pay"],
                  ["settings", "Settings"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`wa-side-item ${walletTab === id ? "is-active" : ""}`}
                  title={label}
                  onClick={() => {
                    setWalletTab(id);
                    setSideNavOpen(false);
                  }}
                >
                  <span className="wa-side-ico" aria-hidden="true">
                    {id === "chat" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v6a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V15H7.5A2.5 2.5 0 0 1 5 12.5v-6Z" /></svg>
                    )}
                    {id === "balances" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="4" y="6" width="16" height="12" rx="2.5" /><path d="M4 10h16" /></svg>
                    )}
                    {id === "activity" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M12 6v6l4 2" /><circle cx="12" cy="12" r="8" /></svg>
                    )}
                    {id === "swap" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M7 8h11l-2.5-2.5M17 16H6l2.5 2.5" /></svg>
                    )}
                    {id === "streams" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M4 17c3-6 5-9 8-9s5 3 8 9" /><circle cx="12" cy="8" r="1.5" fill="currentColor" stroke="none" /></svg>
                    )}
                    {id === "stake" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M12 4l1.8 4.8L19 11l-4.2 2.2L12 18l-2.8-4.8L5 11l5.2-2.2L12 4Z" /></svg>
                    )}
                    {id === "pay" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="4" y="7" width="16" height="11" rx="2" /><path d="M8 11h4M8 14h8" /></svg>
                    )}
                    {id === "settings" && (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="3" /><path d="M12 4.5v2M12 17.5v2M4.5 12h2M17.5 12h2M6.4 6.4l1.4 1.4M16.2 16.2l1.4 1.4M17.6 6.4l-1.4 1.4M7.8 16.2l-1.4 1.4" /></svg>
                    )}
                  </span>
                  <span className="wa-side-label">{label}</span>
                  {id === "activity" && activity.length > 0 ? (
                    <span className="wa-side-count">{activity.length}</span>
                  ) : null}
                  {id === "streams" && myStreamCount > 0 ? (
                    <span className="wa-side-count">{myStreamCount}</span>
                  ) : null}
                </button>
              ))}
            </nav>
            <div className="wa-side-foot">
              <div className="wa-payout-card">
                <div>
                  <span>Spending</span>
                  <strong data-testid="everyday-balance-side">
                    {everydayLovelace !== null ? formatAda(everydayLovelace) : "—"}
                  </strong>
                </div>
                <div>
                  <span>Protected</span>
                  <strong>
                    {protectedAddress
                      ? protectedBalance
                        ? formatAda(protectedBalance.totalLovelace)
                        : "—"
                      : "Setup"}
                  </strong>
                </div>
              </div>
              <div className="wa-side-meta">
                <span className={`wa-side-dot ${blockfrostKey ? "is-on" : ""}`} />
                <span className="wa-side-meta-text">{blockfrostKey ? "Preprod" : "Offline"}</span>
              </div>
              <button type="button" className="wa-side-item" onClick={handleLockAndWipe} title="Lock">
                <span className="wa-side-ico" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="6" y="11" width="12" height="9" rx="2" /><path d="M8.5 11V8.5a3.5 3.5 0 0 1 7 0V11" /></svg>
                </span>
                <span className="wa-side-label">Lock</span>
              </button>
            </div>
          </aside>

          <div className="wa-main">
            <header className="wa-topbar">
              <div className="wa-topbar-left">
                <button
                  type="button"
                  className="wa-menu-btn"
                  onClick={() => {
                    if (window.matchMedia("(max-width: 860px)").matches) {
                      setSideNavOpen((v) => !v);
                    } else {
                      setSideCollapsed((v) => !v);
                    }
                  }}
                  aria-label="Toggle sidebar"
                >
                  Menu
                </button>
                <div>
                  <h1>{paneLabels[walletTab]}</h1>
                </div>
              </div>
              <div className="wa-topbar-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => refreshBalances(true)}
                  disabled={!blockfrostKey || refreshing || signingProgress !== null}
                >
                  {refreshing ? "Refreshing…" : "Refresh"}
                </button>
              </div>
            </header>

            {walletTab === "chat" && (
              <div className="wa-pane wa-pane-chat">
                <section className="wa-chat" aria-label="Wallet commands">
                  <div className="wa-chat-head">
                    <div className="wa-chat-head-copy">
                      <h3>Chat</h3>
                      <p>
                        {llmApiKey
                          ? "Natural language → confirm before signing."
                          : "Commands → confirm before signing. Add VITE_LLM_API_KEY for freer phrasing."}
                      </p>
                    </div>
                    <div className="wa-chat-from">
                      <label htmlFor="cmd-send-from">Pay from</label>
                      <select
                        id="cmd-send-from"
                        value={commandSendFrom}
                        onChange={(e) =>
                          setCommandSendFrom(e.target.value as BalanceChoice)
                        }
                      >
                        <option value="protected" disabled={!protectedAddress}>
                          Protected{protectedAddress ? "" : " (setup)"}
                        </option>
                        <option value="everyday">{SPENDING_LABEL}</option>
                      </select>
                    </div>
                  </div>

                  <div className="wa-chat-log" ref={chatLogRef}>
                    {chatLog.length === 0 && !busy ? (
                      <div className="wa-chat-empty">
                        <strong>What do you want to do?</strong>
                        <p>
                          {llmApiKey
                            ? "Say it naturally — we open a confirmation card, never auto-sign."
                            : "Pick a suggestion or type a command. You always confirm before signing."}
                        </p>
                        <div className="wa-chat-suggestions">
                          {(llmApiKey
                            ? [
                                {
                                  label: "How much do I have?",
                                  cmd: "how much ada do I have",
                                },
                                {
                                  label: "Protect 5 ADA",
                                  cmd: "move 5 ada into my vault",
                                },
                                {
                                  label: "Send 2 ADA to $test",
                                  cmd: "send 2 ada to $test",
                                },
                                {
                                  label: "Swap 5 ADA to USDCx",
                                  cmd: "swap 5 ada to usdcx",
                                },
                              ]
                            : [
                                { label: "Check balances", cmd: "balance" },
                                {
                                  label: "Move 5 ADA to Protected",
                                  cmd: "move 5 ADA to protected",
                                },
                                {
                                  label: "Send 2 ADA to $test",
                                  cmd: "send 2 ADA to $test",
                                },
                              ]
                          ).map((item) => (
                            <button
                              key={item.cmd}
                              type="button"
                              onClick={() => setCommandInput(item.cmd)}
                            >
                              {item.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <>
                        {chatLog.map((msg) => (
                          <div
                            key={msg.id}
                            className={`wa-bubble is-${msg.role}${
                              msg.tone && msg.tone !== "plain"
                                ? ` is-${msg.tone}`
                                : ""
                            }`}
                          >
                            {msg.tone === "intent" ||
                            msg.tone === "receipt" ||
                            msg.tone === "info" ? (
                              <>
                                <div className="wa-bubble-card-head">
                                  <span className="wa-bubble-badge">
                                    {msg.tone === "receipt"
                                      ? "Confirmed"
                                      : msg.tone === "intent"
                                        ? "Review"
                                        : "Balances"}
                                  </span>
                                </div>
                                <p className="wa-bubble-lead">
                                  {chatApproxText(msg.text)}
                                </p>
                                {msg.rows && msg.rows.length > 0 ? (
                                  <dl className="wa-bubble-rows">
                                    {msg.rows
                                      .filter((row) => {
                                        const k = row.label.trim().toLowerCase();
                                        // Drop noisy / duplicate rows from older cards
                                        return ![
                                          "next",
                                          "status",
                                          "pair",
                                          "from",
                                        ].includes(k);
                                      })
                                      .slice(0, 6)
                                      .map((row) => (
                                        <div key={`${msg.id}-${row.label}`}>
                                          <dt>{chatApproxText(row.label)}</dt>
                                          <dd>{chatApproxText(row.value)}</dd>
                                        </div>
                                      ))}
                                  </dl>
                                ) : null}
                                {msg.href ? (
                                  <a
                                    className="wa-bubble-link"
                                    href={msg.href}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    View on Cardanoscan
                                  </a>
                                ) : null}
                              </>
                            ) : (
                              chatApproxText(msg.text)
                            )}
                          </div>
                        ))}
                        {busy ? (
                          <div className="wa-bubble is-system">{busy}</div>
                        ) : null}
                      </>
                    )}
                  </div>

                  <form className="wa-composer" onSubmit={handleRunCommand}>
                    <input
                      id="command-input"
                      type="text"
                      className="text-input"
                      placeholder={
                        llmApiKey
                          ? "e.g. move 5 ada into my vault…"
                          : "move 5 ADA to protected"
                      }
                      aria-label="Command"
                      value={commandInput}
                      onChange={(e) => setCommandInput(e.target.value)}
                      disabled={busy !== null || signingProgress !== null}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={
                        busy !== null ||
                        signingProgress !== null ||
                        !commandInput.trim()
                      }
                      aria-label="Run command"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                        <path d="M5 12h14M13 6l6 6-6 6" />
                      </svg>
                    </button>
                  </form>
                </section>
              </div>
            )}

            {walletTab === "balances" && (
              <div className="wa-pane wa-pane-balances">
                <div className="wa-pane-head">
                  <div>
                    <h2>Balances</h2>
                    <p>Accounts and holdings</p>
                  </div>
                </div>

                <div className="wa-balance-grid">
                  <section className="wa-balance-card">
                    <header className="wa-balance-top">
                      <h3>Spending</h3>
                      <p>Day-to-day</p>
                    </header>
                    <div className="wa-balance-hero">
                      <div
                        className="wa-balance-amount"
                        data-testid="everyday-balance"
                      >
                        {everydayLovelace !== null
                          ? formatAda(everydayLovelace)
                          : blockfrostKey
                            ? "…"
                            : "— ADA"}
                      </div>
                      <p className="wa-balance-note is-spacer" aria-hidden="true">
                        &nbsp;
                      </p>
                    </div>
                    <button
                      type="button"
                      className="wa-addr-chip"
                      data-testid="everyday-address"
                      title={session.everydayAddress}
                      onClick={() =>
                        copyText("everyday-addr", session.everydayAddress)
                      }
                    >
                      <code>{shortAddr(session.everydayAddress)}</code>
                      <span>
                        {copiedKey === "everyday-addr" ? "Copied" : "Copy"}
                      </span>
                    </button>
                    <div className="wa-balance-actions">
                      <button
                        className="btn btn-sm btn-primary"
                        disabled={!blockfrostKey || signingProgress !== null}
                        onClick={() => {
                          setRecipientInput("");
                          setAmountInput("");
                          setSelectedAssetUnit("lovelace");
                          setModal({ kind: "send", balance: "everyday" });
                        }}
                      >
                        Send
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() =>
                          setModal({ kind: "receive", balance: "everyday" })
                        }
                      >
                        Receive
                      </button>
                      <button
                        className="btn btn-sm"
                        title="Move to Protected"
                        disabled={
                          !blockfrostKey ||
                          !protectedAddress ||
                          signingProgress !== null
                        }
                        onClick={() => {
                          setAmountInput("");
                          setSelectedAssetUnit("lovelace");
                          setModal({ kind: "move-to-protected" });
                        }}
                      >
                        Move
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => {
                          setActiveRequestLink(null);
                          setReqAmountInput("50");
                          setReqAssetInput("lovelace");
                          setReqNoteInput("");
                          setRequestModalOpen({
                            target: "everyday",
                            recipient: session.everydayAddress,
                          });
                        }}
                      >
                        Request
                      </button>
                    </div>
                  </section>

                  <section className="wa-balance-card">
                    <header className="wa-balance-top">
                      <h3>Protected</h3>
                      <p>Vault</p>
                    </header>

                    {!protectedAddress ? (
                      <>
                        <div className="wa-balance-hero">
                          <div className="wa-balance-amount">Not set up</div>
                          <p className="wa-balance-note">
                            One-time setup. Deposit stays yours as ADA.
                          </p>
                        </div>
                        <label
                          className="field-label"
                          htmlFor="setup-initial-ada"
                        >
                          Initial deposit (ADA)
                        </label>
                        <input
                          id="setup-initial-ada"
                          className="text-input"
                          value={setupInitialAda}
                          onChange={(e) => setSetupInitialAda(e.target.value)}
                          inputMode="decimal"
                        />
                        <div className="wa-balance-actions">
                          <button
                            className="btn btn-sm btn-primary"
                            disabled={
                              !blockfrostKey ||
                              busy !== null ||
                              signingProgress !== null
                            }
                            onClick={handlePrepareSetupProtected}
                          >
                            {busy ?? "Set up Protected"}
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="wa-balance-hero">
                          <div
                            className="wa-balance-amount"
                            data-testid="protected-balance"
                          >
                            {protectedBalance !== null
                              ? formatAda(protectedBalance.totalLovelace)
                              : "…"}
                          </div>
                          <p className="wa-balance-note">
                            {protectedBalance
                              ? `${formatAda(protectedSpendableLovelace(protectedBalance))} movable · ${formatAda(MIN_PROTECTED_VAULT_LOVELACE)} reserved`
                              : "Loading vault…"}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="wa-addr-chip"
                          data-testid="protected-address"
                          title={protectedAddress}
                          onClick={() =>
                            copyText("protected-addr", protectedAddress)
                          }
                        >
                          <code>{shortAddr(protectedAddress)}</code>
                          <span>
                            {copiedKey === "protected-addr" ? "Copied" : "Copy"}
                          </span>
                        </button>
                        <div className="wa-balance-actions">
                          <button
                            className="btn btn-sm btn-primary"
                            disabled={
                              !blockfrostKey || signingProgress !== null
                            }
                            onClick={() => {
                              setRecipientInput("");
                              setAmountInput("");
                              setSelectedAssetUnit("lovelace");
                              setModal({
                                kind: "send",
                                balance: "protected",
                              });
                            }}
                          >
                            Send
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() =>
                              setModal({
                                kind: "receive",
                                balance: "protected",
                              })
                            }
                          >
                            Receive
                          </button>
                          <button
                            className="btn btn-sm"
                            title="Move to Spending"
                            disabled={
                              !blockfrostKey ||
                              signingProgress !== null ||
                              !protectedBalance ||
                              protectedSpendableLovelace(protectedBalance) <= 0n
                            }
                            onClick={() => {
                              const max = protectedBalance
                                ? protectedSpendableLovelace(protectedBalance)
                                : 0n;
                              setAmountInput(
                                max > 0n
                                  ? (Number(max) / 1_000_000).toString()
                                  : "",
                              );
                              setSelectedAssetUnit("lovelace");
                              setModal({ kind: "move-to-everyday" });
                            }}
                          >
                            Move
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={!protectedAddress}
                            onClick={() => {
                              if (!protectedAddress) return;
                              setActiveRequestLink(null);
                              setReqAmountInput("50");
                              setReqAssetInput("lovelace");
                              setReqNoteInput("");
                              setRequestModalOpen({
                                target: "protected",
                                recipient: protectedAddress,
                              });
                            }}
                          >
                            Request
                          </button>
                        </div>
                      </>
                    )}
                  </section>
                </div>

                <section className="wa-assets-panel" aria-label="Holdings">
                  <div
                    className="wa-seg"
                    role="tablist"
                    aria-label="Holdings type"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={balancesHoldingsTab === "tokens"}
                      className={
                        balancesHoldingsTab === "tokens" ? "is-active" : ""
                      }
                      onClick={() => setBalancesHoldingsTab("tokens")}
                    >
                      Tokens
                      {portfolioHoldings.tokens.length > 0 ? (
                        <em>{portfolioHoldings.tokens.length}</em>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={balancesHoldingsTab === "nfts"}
                      className={
                        balancesHoldingsTab === "nfts" ? "is-active" : ""
                      }
                      onClick={() => setBalancesHoldingsTab("nfts")}
                    >
                      NFTs
                      {portfolioHoldings.nfts.length > 0 ? (
                        <em>{portfolioHoldings.nfts.length}</em>
                      ) : null}
                    </button>
                  </div>

                  {balancesHoldingsTab === "tokens" ? (
                    portfolioHoldings.tokens.length === 0 ? (
                      <p className="wa-assets-hint">
                        No tokens yet. Swap or receive to get started.
                      </p>
                    ) : (
                      <ul
                        className="wa-asset-list"
                        data-testid="everyday-tokens"
                      >
                        {portfolioHoldings.tokens.map((tok) => (
                          <li key={`${tok.account}-${tok.unit}`}>
                            <button
                              type="button"
                              className="wa-asset-row"
                              onClick={() =>
                                setDetailSheet({
                                  kind: "holding",
                                  holding: tok,
                                })
                              }
                            >
                              <div
                                className="wa-asset-ico"
                                aria-hidden="true"
                              >
                                {tok.name.slice(0, 2).toUpperCase()}
                              </div>
                              <div className="wa-asset-main">
                                <strong>{tok.name}</strong>
                                <span>
                                  {tok.account === "protected"
                                    ? "Protected"
                                    : "Spending"}
                                </span>
                              </div>
                              <strong className="wa-asset-qty">
                                {tok.displayQty}
                              </strong>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : portfolioHoldings.nfts.length === 0 ? (
                    <p className="wa-assets-hint">
                      {protectedAddress
                        ? "No NFTs yet."
                        : "Set up Protected to mint your vault NFT."}
                    </p>
                  ) : (
                    <ul className="wa-asset-list">
                      {portfolioHoldings.nfts.map((nft) => (
                        <li key={`${nft.account}-${nft.unit}`}>
                          <button
                            type="button"
                            className="wa-asset-row"
                            onClick={() =>
                              setDetailSheet({
                                kind: "holding",
                                holding: nft,
                              })
                            }
                          >
                            <div
                              className="wa-asset-ico is-nft"
                              aria-hidden="true"
                            >
                              {nft.name.slice(0, 1).toUpperCase()}
                            </div>
                            <div className="wa-asset-main">
                              <strong>{nft.name}</strong>
                              <span>
                                {nft.account === "protected"
                                  ? "Protected"
                                  : "Spending"}
                                {nft.name === "Protected vault"
                                  ? " · vault key"
                                  : ""}
                              </span>
                            </div>
                            <strong className="wa-asset-qty">
                              {nft.displayQty}
                            </strong>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            )}

            {walletTab === "activity" && (
              <div className="wa-pane wa-pane-activity">
                <div className="wa-pane-head">
                  <div>
                    <h2>Activity</h2>
                    <p>
                      {activity.length === 0
                        ? "Confirmed txs from this session"
                        : `${activity.length} this session · Preprod`}
                    </p>
                  </div>
                </div>

                {activity.length === 0 ? (
                  <section className="wa-activity-empty">
                    <div className="wa-activity-empty-mark" aria-hidden="true">
                      ⇄
                    </div>
                    <strong>Nothing here yet</strong>
                    <p>
                      Swaps, sends, streams, and setup show up after you confirm
                      in chat or the wallet screens.
                    </p>
                    <div className="wa-activity-empty-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => setWalletTab("swap")}
                      >
                        Open Swap
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setWalletTab("chat")}
                      >
                        Open Chat
                      </button>
                    </div>
                  </section>
                ) : (
                  <>
                    <div
                      className="wa-activity-filters"
                      role="tablist"
                      aria-label="Filter activity"
                    >
                      {(
                        [
                          ["all", "All"],
                          ["swap", "Swaps"],
                          ["send", "Sends"],
                          ["stream", "Streams"],
                          ["stake", "Stake"],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={activityFilter === id}
                          className={`wa-activity-chip${
                            activityFilter === id ? " is-active" : ""
                          }`}
                          onClick={() => setActivityFilter(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {(() => {
                      const filtered =
                        activityFilter === "all"
                          ? activity
                          : activity.filter((a) =>
                              activityFilter === "swap"
                                ? a.kind === "swap" || a.kind === "cancel"
                                : a.kind === activityFilter,
                            );
                      if (filtered.length === 0) {
                        return (
                          <section className="wa-activity-empty is-filter">
                            <strong>No {activityFilter} yet</strong>
                            <p>Try another filter or make a new transaction.</p>
                          </section>
                        );
                      }
                      const groups = new Map<string, ActivityItem[]>();
                      for (const item of filtered) {
                        const key = activityDayLabel(item.at);
                        const list = groups.get(key) ?? [];
                        list.push(item);
                        groups.set(key, list);
                      }
                      return (
                        <div className="wa-activity-feed">
                          {[...groups.entries()].map(([day, items]) => (
                            <section key={day} className="wa-activity-day">
                              <h3 className="wa-activity-day-label">{day}</h3>
                              <ul className="wa-activity-list">
                                {items.map((item) => {
                                  const title =
                                    item.title ||
                                    activityKindLabel(item.kind);
                                  const detail = item.secondaryAmount
                                    ? chatApproxText(
                                        `${item.amount ?? ""} → ${item.secondaryAmount}`,
                                      )
                                    : item.amount
                                      ? chatApproxText(item.amount)
                                      : item.subtitle || "On Preprod";
                                  const time = new Date(
                                    item.at,
                                  ).toLocaleTimeString(undefined, {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  });
                                  return (
                                    <li key={item.id}>
                                      <button
                                        type="button"
                                        className="wa-activity-item"
                                        onClick={() =>
                                          setDetailSheet({
                                            kind: "activity",
                                            item,
                                          })
                                        }
                                      >
                                        <span
                                          className={`wa-activity-ico is-${item.kind}`}
                                          aria-hidden="true"
                                        >
                                          {item.kind === "swap"
                                            ? "⇄"
                                            : item.kind === "cancel"
                                              ? "×"
                                              : item.kind === "stream"
                                                ? "↻"
                                                : item.kind === "stake"
                                                  ? "★"
                                                  : item.kind === "setup"
                                                    ? "◆"
                                                    : "→"}
                                        </span>
                                        <div className="wa-activity-main">
                                          <strong>{title}</strong>
                                          <span>
                                            {detail}
                                            <em> · {time}</em>
                                          </span>
                                        </div>
                                        <div className="wa-activity-side">
                                          {item.secondaryAmount ? (
                                            <strong className="wa-activity-out">
                                              {chatApproxText(
                                                item.secondaryAmount,
                                              )}
                                            </strong>
                                          ) : item.amount ? (
                                            <strong className="wa-activity-amt">
                                              {chatApproxText(item.amount)}
                                            </strong>
                                          ) : (
                                            <span className="wa-activity-badge">
                                              {activityKindLabel(item.kind)}
                                            </span>
                                          )}
                                          <span
                                            className="wa-activity-chevron"
                                            aria-hidden="true"
                                          >
                                            ›
                                          </span>
                                        </div>
                                      </button>
                                    </li>
                                  );
                                })}
                              </ul>
                            </section>
                          ))}
                        </div>
                      );
                    })()}
                  </>
                )}
              </div>
            )}

            {walletTab === "swap" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Swap</h2>
                    <p>ADA → tokens on Preprod Minswap</p>
                  </div>
                  <div className="wa-desk-status">
                    <span
                      className={`wa-live-dot ${
                        swapQuote?.best || adaUsd != null ? "is-on" : ""
                      }`}
                    />
                    {swapQuoteLoading
                      ? "Updating quote…"
                      : swapQuote?.best
                        ? "Live quote"
                        : adaUsd != null
                          ? "ADA price live"
                          : "Connecting…"}
                  </div>
                </div>

                <section className="wa-desk" aria-label="Swap">
                  <div className="wa-ticket">
                    <div className="wa-ticket-rate">
                      {swapDisplay.rateToken ??
                        (swapTokenLoading
                          ? "Loading tokens…"
                          : "Pick a token to see the rate")}
                      {swapDisplay.rateUsd
                        ? ` · ${swapDisplay.rateUsd}`
                        : ""}
                    </div>
                    <form
                      className="wa-ticket-form"
                      onSubmit={handlePrepareSwapOrder}
                    >
                      <label className="wa-field">
                        <span>Pay from</span>
                        <div className="wa-field-static">Spending</div>
                      </label>
                      <label className="wa-field">
                        <span>You pay</span>
                        <div className="wa-field-inline">
                          <input
                            inputMode="decimal"
                            value={swapOfferAda}
                            onChange={(e) => setSwapOfferAda(e.target.value)}
                            placeholder="5"
                          />
                          <em>ADA</em>
                        </div>
                        <span className="wa-field-fiat">
                          {swapDisplay.payUsd != null
                            ? `~$${swapDisplay.payUsd.toFixed(2)}`
                            : " "}
                        </span>
                      </label>
                      <label className="wa-field">
                        <span>You receive</span>
                        <select
                          value={swapTokenOut?.unit ?? ""}
                          disabled={swapTokenLoading || swapTokenOptions.length === 0}
                          onChange={(e) => {
                            const next = swapTokenOptions.find(
                              (t) => t.unit === e.target.value,
                            );
                            if (next) setSwapTokenOut(next);
                          }}
                        >
                          {swapTokenLoading && (
                            <option value="">Loading tokens…</option>
                          )}
                          {!swapTokenLoading && swapTokenOptions.length === 0 && (
                            <option value="">No pool tokens found</option>
                          )}
                          {swapTokenOptions.map((t) => (
                            <option key={t.unit} value={t.unit}>
                              {t.ticker}
                              {t.name && t.name !== t.ticker
                                ? ` — ${t.name}`
                                : ""}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="wa-quote">
                        <div>
                          <span>You get</span>
                          <strong>
                            {swapDisplay.outHuman
                              ? `~${swapDisplay.outHuman} ${swapTokenOut?.ticker ?? ""}`
                              : swapQuoteLoading
                                ? "Fetching quote…"
                                : "—"}
                          </strong>
                        </div>
                        <em>
                          {swapDisplay.outUsd != null
                            ? `~$${swapDisplay.outUsd.toFixed(2)}`
                            : swapDisplay.minHuman
                              ? `~${swapDisplay.minHuman} floor · ${swapDisplay.impactPct?.toFixed(2) ?? "0"}% impact · 1% slip`
                              : swapQuoteError ?? "Waiting for quote"}
                          {swapDisplay.outUsd != null && swapDisplay.minHuman
                            ? ` · ~${swapDisplay.minHuman} floor`
                            : ""}
                        </em>
                      </div>
                      <div className="wa-route-row" role="group" aria-label="Route">
                        <button
                          type="button"
                          className={`wa-route-chip${
                            swapPreferredDex === "auto" ? " is-active" : ""
                          }`}
                          onClick={() => setSwapPreferredDex("auto")}
                        >
                          <span>Auto</span>
                          <em>
                            {swapQuote?.routes[0] && swapTokenOut
                              ? `~${formatDexAmount(
                                  swapQuote.routes[0].amountOut,
                                  swapTokenOut.decimals,
                                )} ${swapTokenOut.ticker}`
                              : "Best rate"}
                          </em>
                        </button>
                        {DEX_VENUES.map((v) => {
                          const route = swapQuote?.routes.find(
                            (r) => r.venue === v.id,
                          );
                          return (
                            <button
                              key={v.id}
                              type="button"
                              className={`wa-route-chip${
                                swapPreferredDex === v.id ? " is-active" : ""
                              }`}
                              onClick={() => setSwapPreferredDex(v.id)}
                              disabled={!route && !!swapQuote}
                            >
                              <span>{v.label}</span>
                              <em>
                                {route && swapTokenOut
                                  ? `~${formatDexAmount(
                                      route.amountOut,
                                      swapTokenOut.decimals,
                                    )} ${swapTokenOut.ticker}`
                                  : "—"}
                              </em>
                            </button>
                          );
                        })}
                      </div>
                      <div className="wa-ticket-actions">
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={
                            !blockfrostKey ||
                            !swapQuote?.best ||
                            busy !== null ||
                            signingProgress !== null
                          }
                        >
                          {busy ?? "Review swap"}
                        </button>
                      </div>
                      <p className="wa-ticket-hint">
                        Minswap batcher fills this against Preprod pool liquidity
                        in about 1–2 minutes.
                      </p>
                    </form>
                  </div>
                </section>
              </div>
            )}

            {walletTab === "streams" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Streams</h2>
                    <p>
                      Vest to one person, or run team payroll in batch
                    </p>
                  </div>
                </div>
                <section className="wa-desk" aria-label="Streams">
              <div className="wa-ticket">
                <div className="wa-seg wa-seg-compose" role="tablist" aria-label="Stream type">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={streamComposeMode === "single"}
                    className={streamComposeMode === "single" ? "is-active" : ""}
                    onClick={() => setStreamComposeMode("single")}
                  >
                    Single stream
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={streamComposeMode === "payroll"}
                    className={streamComposeMode === "payroll" ? "is-active" : ""}
                    onClick={() => setStreamComposeMode("payroll")}
                  >
                    Team payroll
                    {payrollRows.length > 0 ? (
                      <em>{payrollRows.length}</em>
                    ) : null}
                  </button>
                </div>

                {streamComposeMode === "single" ? (
              <form className="wa-ticket-form" onSubmit={handlePrepareCreateStream}>
                <div className="wa-ticket-pair">
                  <label className="wa-field">
                    <span>From</span>
                    <select
                      value={streamFrom}
                      onChange={(e) =>
                        setStreamFrom(e.target.value as BalanceChoice)
                      }
                    >
                      <option value="everyday">{SPENDING_LABEL}</option>
                      <option value="protected" disabled={!protectedAddress}>
                        Protected{!protectedAddress ? " (set up first)" : ""}
                      </option>
                    </select>
                  </label>
                  <label className="wa-field">
                    <span>Asset</span>
                    <select
                      value={streamAssetUnit}
                      onChange={(e) => setStreamAssetUnit(e.target.value)}
                    >
                      <option value="lovelace">ADA</option>
                      {streamAssetOptions.map((tok) => (
                        <option key={tok.unit} value={tok.unit}>
                          {tok.name}
                          {tok.qty > 0n ? ` · ${tok.qty.toLocaleString()}` : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="wa-field">
                  <span>Beneficiary</span>
                  <input
                    className="mono-input"
                    value={streamRecipient}
                    onChange={(e) => setStreamRecipient(e.target.value)}
                    placeholder="addr_test1…, $handle, or protected"
                  />
                </label>
                <div className="wa-ticket-pair">
                  <label className="wa-field">
                    <span>
                      Amount
                      {streamAssetUnit === "lovelace"
                        ? " (ADA)"
                        : ` (${
                            PREPROD_STABLECOINS.find(
                              (s) =>
                                s.policyId + s.assetNameHex === streamAssetUnit,
                            )?.ticker ?? "units"
                          })`}
                    </span>
                    <input
                      inputMode="decimal"
                      value={streamAmount}
                      onChange={(e) => setStreamAmount(e.target.value)}
                      placeholder="10"
                    />
                  </label>
                  <label className="wa-field">
                    <span>Recovery after end (days)</span>
                    <input
                      inputMode="numeric"
                      value={streamRecoveryDays}
                      onChange={(e) => setStreamRecoveryDays(e.target.value)}
                      placeholder={`${DEFAULT_RECOVERY_GRACE_MS / 86_400_000}`}
                    />
                  </label>
                </div>

                <div className="wa-stream-timing">
                  <div className="wa-stream-timing-head">
                    <span className="field-label">Duration</span>
                    <div
                      className="wa-stream-presets"
                      role="group"
                      aria-label="Duration"
                    >
                      {(
                        [
                          { key: "1d", label: "1 day", ms: 86_400_000 },
                          { key: "1w", label: "1 week", ms: 7 * 86_400_000 },
                          { key: "30d", label: "30 days", ms: 30 * 86_400_000 },
                          { key: "90d", label: "90 days", ms: 90 * 86_400_000 },
                        ] as const
                      ).map((preset) => (
                        <button
                          key={preset.key}
                          type="button"
                          className={`wa-stream-preset${
                            streamDurationKey === preset.key ? " is-active" : ""
                          }`}
                          onClick={() => {
                            setStreamDurationKey(preset.key);
                            const start = new Date();
                            start.setSeconds(0, 0);
                            const end = new Date(start.getTime() + preset.ms);
                            setStreamStart(toLocalDatetimeValue(start));
                            setStreamEnd(toLocalDatetimeValue(end));
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        className={`wa-stream-preset${
                          streamDurationKey === "custom" ? " is-active" : ""
                        }`}
                        onClick={() => setStreamDurationKey("custom")}
                      >
                        Custom
                      </button>
                    </div>
                  </div>
                  <div className="wa-stream-times">
                    <label className="wa-time-field">
                      <span>Starts</span>
                      <div className="wa-time-inputs">
                        <input
                          type="date"
                          value={streamStart.slice(0, 10)}
                          onChange={(e) => {
                            setStreamDurationKey("custom");
                            const time = streamStart.slice(11, 16) || "00:00";
                            setStreamStart(`${e.target.value}T${time}`);
                          }}
                        />
                        <input
                          type="time"
                          value={streamStart.slice(11, 16) || "00:00"}
                          onChange={(e) => {
                            setStreamDurationKey("custom");
                            const date = streamStart.slice(0, 10);
                            setStreamStart(`${date}T${e.target.value}`);
                          }}
                        />
                      </div>
                    </label>
                    <span className="wa-stream-to" aria-hidden="true">
                      →
                    </span>
                    <label className="wa-time-field">
                      <span>Ends</span>
                      <div className="wa-time-inputs">
                        <input
                          type="date"
                          value={streamEnd.slice(0, 10)}
                          onChange={(e) => {
                            setStreamDurationKey("custom");
                            const time = streamEnd.slice(11, 16) || "00:00";
                            setStreamEnd(`${e.target.value}T${time}`);
                          }}
                        />
                        <input
                          type="time"
                          value={streamEnd.slice(11, 16) || "00:00"}
                          onChange={(e) => {
                            setStreamDurationKey("custom");
                            const date = streamEnd.slice(0, 10);
                            setStreamEnd(`${date}T${e.target.value}`);
                          }}
                        />
                      </div>
                    </label>
                  </div>
                </div>

                <div className="wa-ticket-actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={
                      !blockfrostKey || busy !== null || signingProgress !== null
                    }
                  >
                    {busy ?? "Review stream"}
                  </button>
                </div>
              </form>
                ) : (
                  <div className="wa-payroll-panel">
                    <div className="wa-payroll-hero">
                      <div>
                        <strong>Pay a team with vesting streams</strong>
                        <p>
                          Paste one row per person. Cetone opens a linear stream
                          for each — they claim as it unlocks.
                        </p>
                      </div>
                      <span className="wa-payroll-badge">Batch</span>
                    </div>

                    <div className="wa-ticket-pair">
                      <label className="wa-field">
                        <span>Fund from</span>
                        <select
                          value={streamFrom}
                          onChange={(e) =>
                            setStreamFrom(e.target.value as BalanceChoice)
                          }
                        >
                          <option value="everyday">{SPENDING_LABEL}</option>
                          <option
                            value="protected"
                            disabled={!protectedAddress}
                          >
                            Protected
                            {!protectedAddress ? " (set up first)" : ""}
                          </option>
                        </select>
                      </label>
                      <label className="wa-field">
                        <span>Payroll asset</span>
                        <select
                          value={streamAssetUnit}
                          onChange={(e) => setStreamAssetUnit(e.target.value)}
                        >
                          <option value="lovelace">ADA</option>
                          {streamAssetOptions.map((tok) => (
                            <option key={tok.unit} value={tok.unit}>
                              {tok.name}
                              {tok.qty > 0n
                                ? ` · ${tok.qty.toLocaleString()}`
                                : ""}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <label className="wa-field">
                      <span>CSV rows</span>
                      <textarea
                        className="wa-payroll-input"
                        spellCheck={false}
                        placeholder={`addr_test1…, 50, 2026-12-13T00:00:00Z, 2027-03-13T00:00:00Z\naddr_test1…, 25, 2026-12-13T00:00:00Z, 2027-01-13T00:00:00Z`}
                        value={payrollInput}
                        onChange={(e) => setPayrollInput(e.target.value)}
                      />
                    </label>

                    <div className="wa-payroll-format">
                      <span>Format</span>
                      <code>address, amount, startISO, endISO</code>
                      <button
                        type="button"
                        className="wa-text-link"
                        onClick={() => {
                          const start = new Date();
                          start.setMinutes(0, 0, 0);
                          const end = new Date(
                            start.getTime() + 90 * 86_400_000,
                          );
                          const sample = `${session.everydayAddress}, 50, ${start.toISOString()}, ${end.toISOString()}`;
                          setPayrollInput((prev) =>
                            prev.trim() ? `${prev.trim()}\n${sample}` : sample,
                          );
                        }}
                      >
                        Insert sample row
                      </button>
                    </div>

                    <div className="wa-ticket-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={handleReviewPayroll}
                        disabled={!payrollInput.trim()}
                      >
                        Parse payroll
                      </button>
                      {payrollRows.length > 0 && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setPayrollRows([])}
                        >
                          Clear list
                        </button>
                      )}
                    </div>

                    {payrollRows.length > 0 && (
                      <div className="wa-payroll-rows">
                        <div className="wa-payroll-rows-head">
                          <strong>
                            {payrollRows.length} ready to create
                          </strong>
                          <span>
                            Uses{" "}
                            {streamAssetUnit === "lovelace"
                              ? "ADA"
                              : hexToAsciiLabel(streamAssetUnit.slice(56))}{" "}
                            from{" "}
                            {streamFrom === "protected"
                              ? "Protected"
                              : "Spending"}
                          </span>
                        </div>
                        {payrollRows.map((row, idx) => (
                          <div key={idx} className="wa-payroll-row">
                            <div className="wa-payroll-row-main">
                              <strong>
                                {row.tokenTotal !== undefined
                                  ? `${row.amountAda} units`
                                  : formatAda(row.lovelace)}
                              </strong>
                              <span>
                                {shortAddr(row.address, 14, 10)}
                              </span>
                              <em>
                                {new Date(row.startMs).toLocaleDateString()} →{" "}
                                {new Date(row.endMs).toLocaleDateString()}
                              </em>
                            </div>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={
                                !blockfrostKey ||
                                busy !== null ||
                                signingProgress !== null
                              }
                              onClick={() => handlePreparePayrollRow(idx)}
                            >
                              Create stream
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {(() => {
                const myHashes = new Set<string>([
                  deserializeAddress(session.everydayAddress).pubKeyHash,
                  session.accounts.pqScriptHash,
                ]);
                const nowMs = streamNowMs;
                const incoming = allStreams.filter((s) =>
                  myHashes.has(s.datum.beneficiary.hash),
                );
                const outgoing = allStreams.filter((s) =>
                  myHashes.has(s.datum.locker.hash),
                );
                const list =
                  streamListTab === "incoming" ? incoming : outgoing;

                const claimableLabel = (s: VestingStreamUtxo) => {
                  const { claimableLovelace, claimableTokens } =
                    computeStreamClaimable(s, nowMs);
                  const parts: string[] = [];
                  if (claimableLovelace > 0n) {
                    parts.push(formatAda(claimableLovelace));
                  }
                  for (const t of claimableTokens) {
                    if (t.amount <= 0n) continue;
                    const known = PREPROD_STABLECOINS.find(
                      (x) =>
                        x.policyId === t.policyId &&
                        x.assetNameHex === t.assetNameHex,
                    );
                    parts.push(
                      known
                        ? formatStableAmount(
                            t.amount,
                            known.decimals,
                            known.ticker,
                          )
                        : formatTokenAmount(t.amount, t.assetNameHex),
                    );
                  }
                  return parts.length > 0 ? parts.join(" + ") : "0";
                };

                const canClaim = (s: VestingStreamUtxo) => {
                  const { claimableLovelace, claimableTokens } =
                    computeStreamClaimable(s, nowMs);
                  return (
                    claimableLovelace > 0n ||
                    claimableTokens.some((t) => t.amount > 0n)
                  );
                };

                return (
                  <div className="wa-stream-board">
                    <div className="wa-seg" role="tablist">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={streamListTab === "incoming"}
                        className={
                          streamListTab === "incoming" ? "is-active" : ""
                        }
                        onClick={() => setStreamListTab("incoming")}
                      >
                        Incoming
                        <em>{incoming.length}</em>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={streamListTab === "outgoing"}
                        className={
                          streamListTab === "outgoing" ? "is-active" : ""
                        }
                        onClick={() => setStreamListTab("outgoing")}
                      >
                        Outgoing
                        <em>{outgoing.length}</em>
                      </button>
                    </div>

                    {list.length === 0 ? (
                      <div className="wa-stream-empty">
                        <strong>
                          {streamListTab === "incoming"
                            ? "No incoming streams"
                            : "No outgoing streams"}
                        </strong>
                        <p>
                          {streamListTab === "incoming"
                            ? "When someone streams to you, claimable balance shows up here."
                            : "Create a stream above to start vesting to a recipient."}
                        </p>
                      </div>
                    ) : (
                      <div className="wa-stream-cards">
                        {list.map((s) => {
                          const ref = `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`;
                          const pct = streamProgressPct(s, nowMs);
                          if (streamListTab === "incoming") {
                            const { isFullyVested } = computeStreamClaimable(
                              s,
                              nowMs,
                            );
                            return (
                              <article key={ref} className="wa-stream-card">
                                <div className="wa-stream-card-top">
                                  <div>
                                    <strong>{streamPrimaryLabel(s)}</strong>
                                    <span>
                                      {streamRatePerDayLabel(s)}
                                      {isFullyVested ? " · Complete" : ""}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={
                                      !canClaim(s) ||
                                      busy !== null ||
                                      signingProgress !== null
                                    }
                                    onClick={() =>
                                      handlePrepareClaimStream(s)
                                    }
                                  >
                                    Claim {claimableLabel(s)}
                                  </button>
                                </div>
                                <div className="wa-stream-meter">
                                  <div style={{ width: `${pct}%` }} />
                                </div>
                                <div className="wa-stream-card-meta">
                                  <span>{pct.toFixed(0)}% unlocked</span>
                                  <span>
                                    {new Date(
                                      s.datum.startTime,
                                    ).toLocaleDateString()}{" "}
                                    →{" "}
                                    {new Date(
                                      s.datum.endTime,
                                    ).toLocaleDateString()}
                                  </span>
                                </div>
                              </article>
                            );
                          }
                          const canReclaim = nowMs > s.datum.recoveryTime;
                          return (
                            <article key={ref} className="wa-stream-card">
                              <div className="wa-stream-card-top">
                                <div>
                                  <strong>{streamPrimaryLabel(s)}</strong>
                                  <span>
                                    {streamRatePerDayLabel(s)} ·{" "}
                                    {s.datum.beneficiary.kind === "script"
                                      ? "to Protected"
                                      : "to Spending"}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={
                                    !canReclaim ||
                                    busy !== null ||
                                    signingProgress !== null
                                  }
                                  onClick={() =>
                                    handlePrepareReclaimStream(s)
                                  }
                                >
                                  {canReclaim ? "Reclaim" : "Active"}
                                </button>
                              </div>
                              <div className="wa-stream-meter">
                                <div style={{ width: `${pct}%` }} />
                              </div>
                              <div className="wa-stream-card-meta">
                                <span>{pct.toFixed(0)}% streamed</span>
                                <span>
                                  Ends{" "}
                                  {new Date(
                                    s.datum.endTime,
                                  ).toLocaleDateString()}
                                </span>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })()}
            </section>
              </div>
            )}

            {walletTab === "stake" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Stake</h2>
                    <p>Earn rewards on Spending ADA · Protected stays vaulted</p>
                  </div>
                  <button
                    className="btn btn-sm"
                    disabled={!blockfrostKey || stakeRefreshing}
                    onClick={() => void refreshEverydayStakeInfo()}
                  >
                    {stakeRefreshing ? "Refreshing…" : "Refresh"}
                  </button>
                </div>
                <section className="wa-desk" aria-label="Spending staking">
                  <div className="wa-stake-stats">
                    <div>
                      <span>Controlled</span>
                      <strong>
                        {stakeInfo
                          ? formatAda(stakeInfo.controlledAmountLovelace)
                          : "—"}
                      </strong>
                    </div>
                    <div>
                      <span>Rewards</span>
                      <strong>
                        {stakeInfo
                          ? formatAda(stakeInfo.withdrawableLovelace)
                          : "—"}
                      </strong>
                    </div>
                    <div className="wa-stake-pool">
                      <span>Delegation</span>
                      <strong>
                        {stakeInfo?.poolId
                          ? (() => {
                              const known = PREPROD_STAKE_POOLS.find(
                                (p) => p.poolId === stakeInfo.poolId,
                              );
                              return known
                                ? `[${known.ticker}] ${known.name}`
                                : shortAddr(stakeInfo.poolId, 10, 6);
                            })()
                          : stakeInfo?.registered
                            ? "Registered · pick a pool"
                            : "Not staked yet"}
                      </strong>
                    </div>
                  </div>

                  <div className="wa-ticket">
                    <form
                      className="wa-ticket-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handlePrepareDelegate(
                          customPoolInput.trim() || selectedPoolId,
                        );
                      }}
                    >
                      <label className="wa-field">
                        <span>Amount to stake</span>
                        <div className="wa-field-inline wa-field-inline-max">
                          <input
                            inputMode="decimal"
                            value={stakeAmountAda}
                            onChange={(e) => {
                              setStakeAmountTouched(true);
                              setStakeAmountAda(e.target.value);
                            }}
                            placeholder="0"
                          />
                          <button
                            type="button"
                            className="wa-max-btn"
                            onClick={() => {
                              if (everydayLovelace === null) return;
                              setStakeAmountTouched(true);
                              const reserve = 3_000_000n;
                              const max =
                                everydayLovelace > reserve
                                  ? everydayLovelace - reserve
                                  : 0n;
                              setStakeAmountAda(
                                max > 0n
                                  ? (Number(max) / 1e6).toFixed(2)
                                  : "0",
                              );
                            }}
                          >
                            Max
                          </button>
                          <em>ADA</em>
                        </div>
                        <span className="wa-field-fiat">
                          Available{" "}
                          {everydayLovelace !== null
                            ? formatAda(everydayLovelace)
                            : "—"}
                        </span>
                      </label>
                      <label className="wa-field">
                        <span>Stake pool</span>
                        <select
                          value={selectedPoolId}
                          onChange={(e) => {
                            setSelectedPoolId(e.target.value);
                            setCustomPoolInput("");
                          }}
                        >
                          {PREPROD_STAKE_POOLS.map((p) => (
                            <option key={p.poolId} value={p.poolId}>
                              [{p.ticker}] {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="wa-field">
                        <span>Custom pool ID (optional)</span>
                        <input
                          value={customPoolInput}
                          onChange={(e) => setCustomPoolInput(e.target.value)}
                          placeholder="pool1…"
                        />
                      </label>
                      <p className="wa-ticket-hint">
                        Cardano delegates your Spending wallet. If you stake
                        less than your balance, leftover ADA moves to Protected
                        first. First-time register adds a refundable 2 ADA
                        deposit.
                      </p>
                      <div className="wa-ticket-actions">
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={
                            !blockfrostKey ||
                            busy !== null ||
                            signingProgress !== null
                          }
                        >
                          {busy ?? "Review stake"}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={
                            !blockfrostKey ||
                            !stakeInfo ||
                            stakeInfo.withdrawableLovelace <= 0n ||
                            busy !== null ||
                            signingProgress !== null
                          }
                          onClick={() => void handlePrepareWithdrawRewards()}
                        >
                          Withdraw rewards
                        </button>
                      </div>
                    </form>
                  </div>
                </section>
              </div>
            )}

            {walletTab === "pay" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Pay</h2>
                    <p>Create a request, share link or QR, track payment.</p>
                  </div>
                  <div className="wa-pay-create">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        setActiveRequestLink(null);
                        setReqAmountInput("50");
                        setReqAssetInput("lovelace");
                        setReqNoteInput("");
                        setRequestModalOpen({
                          target: "everyday",
                          recipient: session.everydayAddress,
                        });
                      }}
                    >
                      Request to Spending
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={!protectedAddress}
                      onClick={() => {
                        if (!protectedAddress) return;
                        setActiveRequestLink(null);
                        setReqAmountInput("50");
                        setReqAssetInput("lovelace");
                        setReqNoteInput("");
                        setRequestModalOpen({
                          target: "protected",
                          recipient: protectedAddress,
                        });
                      }}
                    >
                      Request to Protected
                    </button>
                  </div>
                </div>

                {incomingPayReq && (
                  <section className="wa-pay-incoming" aria-label="Incoming Payment Request">
                    <div className="wa-pay-incoming-head">
                      <div>
                        <h3>Incoming request</h3>
                        <p>CIP-20 ref {shortAddr(incomingPayReq.ref, 8, 6)}</p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setIncomingPayReq(null)}
                      >
                        Dismiss
                      </button>
                    </div>
                    <dl className="wa-confirm-list">
                      <div>
                        <dt>Amount</dt>
                        <dd>
                          {incomingPayReq.asset === "lovelace"
                            ? formatAda(BigInt(incomingPayReq.amount))
                            : `${incomingPayReq.amount} token`}
                        </dd>
                      </div>
                      <div>
                        <dt>To</dt>
                        <dd>
                          <code title={incomingPayReq.recipient}>
                            {shortAddr(incomingPayReq.recipient)}
                          </code>
                        </dd>
                      </div>
                      {incomingPayReq.note ? (
                        <div>
                          <dt>Note</dt>
                          <dd>{incomingPayReq.note}</dd>
                        </div>
                      ) : null}
                    </dl>
                    <div className="wa-sheet-actions">
                      <button
                        className="btn btn-primary"
                        disabled={
                          !blockfrostKey ||
                          !protectedAddress ||
                          signingProgress !== null
                        }
                        onClick={() => void handlePayIncomingRequest("protected")}
                      >
                        Pay from Protected
                      </button>
                      <button
                        className="btn"
                        disabled={!blockfrostKey || signingProgress !== null}
                        onClick={() => void handlePayIncomingRequest("everyday")}
                      >
                        Pay from Spending
                      </button>
                    </div>
                  </section>
                )}

                <section className="wa-pay-list" aria-label="Payment Requests">
                  <div className="wa-pay-list-head">
                    <h3>Your requests</h3>
                    <span>{createdRequests.length}</span>
                  </div>
                  {createdRequests.length === 0 ? (
                    <div className="wa-pay-empty">
                      <strong>No requests yet</strong>
                      <p>Create one above, then share the link or QR.</p>
                    </div>
                  ) : (
                    <ul className="wa-pay-items">
                      {createdRequests.map((item) => {
                        const paid = item.status.status === "paid";
                        const amountLabel =
                          item.req.asset === "lovelace"
                            ? formatAda(BigInt(item.req.amount))
                            : `${item.req.amount} token`;
                        return (
                          <li key={item.req.ref} className="wa-pay-item">
                            <div className="wa-pay-item-top">
                              <div className="wa-pay-item-copy">
                                <strong>
                                  {amountLabel}
                                  <span>
                                    →{" "}
                                    {item.target === "protected"
                                      ? "Protected"
                                      : "Spending"}
                                  </span>
                                </strong>
                                <em>
                                  {item.req.note
                                    ? item.req.note
                                    : `ref ${shortAddr(item.req.ref, 8, 6)}`}
                                </em>
                              </div>
                              <span
                                className={`wa-pay-status ${paid ? "is-paid" : "is-pending"}`}
                              >
                                {paid ? "Paid" : "Pending"}
                              </span>
                            </div>
                            <div className="wa-pay-item-actions">
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  void (async () => {
                                    const qrDataUrl =
                                      item.qrDataUrl ||
                                      (await QRCode.toDataURL(item.url, {
                                        width: 200,
                                        margin: 1,
                                      }));
                                    setViewRequestQr({
                                      label: `${amountLabel} → ${item.target === "protected" ? "Protected" : "Spending"}`,
                                      url: item.url,
                                      qrDataUrl,
                                    });
                                  })();
                                }}
                              >
                                QR
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  void navigator.clipboard.writeText(item.url);
                                  pushToast({
                                    kind: "ok",
                                    title: "Link copied",
                                    body: shortAddr(item.req.ref, 8, 6),
                                  });
                                }}
                              >
                                Copy link
                              </button>
                              {!paid && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={
                                    !blockfrostKey ||
                                    checkingPayRef === item.req.ref
                                  }
                                  onClick={() =>
                                    void handleCheckPaymentRequest(item.req.ref)
                                  }
                                >
                                  {checkingPayRef === item.req.ref
                                    ? "Checking…"
                                    : "Check status"}
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() =>
                                  setCreatedRequests((prev) =>
                                    prev.filter((r) => r.req.ref !== item.req.ref),
                                  )
                                }
                              >
                                {paid ? "Remove" : "Cancel"}
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              </div>
            )}

            {walletTab === "settings" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Settings</h2>
                    <p>Backup, keys, and lock</p>
                  </div>
                </div>
                <section className="card">
                  <h3>Network</h3>
                  <p className="small-note" style={{ marginTop: 0 }}>
                    {blockfrostKey
                      ? "Connected to Cardano Preprod."
                      : "Preprod is offline — start the app with a configured .env.local."}
                  </p>
                </section>
                <section className="card">
                  <h3>Chrome extension</h3>
                  <p className="small-note" style={{ marginTop: 0 }}>
                    Same passkey Spending account as this site. In the extension
                    Settings, set the website to Hosted (this Vercel URL) or
                    Localhost, then tap Link extension while you are signed in here.
                  </p>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void linkChromeExtension()}
                    >
                      Link extension
                    </button>
                  </div>
                  {extensionSyncNote ? (
                    <p className="small-note" style={{ marginBottom: 0 }}>
                      {extensionSyncNote}
                    </p>
                  ) : null}
                </section>
                <section className="card">
                  <h3>Backup</h3>
                  <p className="small-note" style={{ marginTop: 0 }}>
                    Recovery code covers the wallet. Spending phrase is Ed25519
                    only.
                  </p>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setBackupFromWallet(true);
                        setRevealCode(false);
                        setScreen("backup");
                      }}
                    >
                      Show recovery code
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setRevealEverydayPhrase((v) => !v)}
                    >
                      {revealEverydayPhrase
                        ? "Hide Spending phrase"
                        : "Show Spending phrase"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={handleLockAndWipe}
                    >
                      Lock wallet
                    </button>
                  </div>
                  {revealEverydayPhrase ? (
                    <>
                      <div
                        className="word-grid"
                        data-testid="everyday-mnemonic"
                      >
                        {session.accounts.everydayWords.map((word, idx) => (
                          <div key={idx} className="word-chip">
                            <span className="word-idx">{idx + 1}.</span>
                            {word}
                          </div>
                        ))}
                      </div>
                      <p className="small-note">
                        Spending only. Not your Protected seed.
                      </p>
                    </>
                  ) : null}
                </section>
                <section className="card">
                  <h3>Protected keys</h3>
                  <span className="field-label">Script hash</span>
                  <div className="wa-key-row">
                    <code
                      className="wa-key-snip"
                      data-testid="pq-script-hash"
                      title={session.accounts.pqScriptHash}
                    >
                      {shortAddr(session.accounts.pqScriptHash, 14, 12)}
                    </code>
                    <button
                      type="button"
                      className="wa-copy-btn"
                      onClick={() =>
                        copyText(
                          "pq-script",
                          session.accounts.pqScriptHash,
                        )
                      }
                    >
                      {copiedKey === "pq-script" ? "Copied" : "Copy"}
                    </button>
                  </div>
                  <span className="field-label">SLH-DSA public key</span>
                  <div className="wa-key-row">
                    <code
                      className="wa-key-snip"
                      data-testid="pq-public-key"
                      title={session.accounts.pqKeyPair.publicKeyHex}
                    >
                      {shortAddr(
                        session.accounts.pqKeyPair.publicKeyHex,
                        14,
                        12,
                      )}
                    </code>
                    <button
                      type="button"
                      className="wa-copy-btn"
                      onClick={() =>
                        copyText(
                          "pq-pub",
                          session.accounts.pqKeyPair.publicKeyHex,
                        )
                      }
                    >
                      {copiedKey === "pq-pub" ? "Copied" : "Copy"}
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* ---- MODAL / CONFIRMATION CARD AREA ---- */}
          {viewRequestQr && (
            <div
              className="modal-backdrop"
              role="dialog"
              aria-modal="true"
              onClick={() => setViewRequestQr(null)}
            >
              <section
                className="modal-card wa-sheet"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="wa-sheet-head">
                  <div>
                    <h3>Payment QR</h3>
                    <p className="wa-sheet-sub">{viewRequestQr.label}</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setViewRequestQr(null)}
                  >
                    Close
                  </button>
                </div>
                <div className="wa-request-result">
                  <img src={viewRequestQr.qrDataUrl} alt="Payment request QR" />
                  <code>{viewRequestQr.url}</code>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => {
                      void navigator.clipboard.writeText(viewRequestQr.url);
                      pushToast({ kind: "ok", title: "Link copied" });
                    }}
                  >
                    Copy payment link
                  </button>
                </div>
              </section>
            </div>
          )}

          {requestModalOpen && (
            <div
              className="modal-backdrop"
              role="dialog"
              aria-modal="true"
              onClick={() => setRequestModalOpen(null)}
            >
              <section
                className="modal-card wa-sheet"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="wa-sheet-head">
                  <div>
                    <h3>
                      Request to{" "}
                      {requestModalOpen.target === "protected"
                        ? "Protected"
                        : "Spending"}
                    </h3>
                    <p className="wa-sheet-sub">
                      Share a link or QR. ADA stays ADA at that address.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setRequestModalOpen(null)}
                  >
                    Close
                  </button>
                </div>

                <form
                  onSubmit={handleCreatePaymentRequest}
                  className="wa-request-form"
                >
                  <label className="field-label" htmlFor="req-amount">
                    Amount ({reqAssetInput === "lovelace" ? "ADA" : "units"})
                  </label>
                  <input
                    id="req-amount"
                    className="text-input wa-amount-input"
                    value={reqAmountInput}
                    onChange={(e) => setReqAmountInput(e.target.value)}
                    placeholder="50"
                    required
                  />
                  <label className="field-label" htmlFor="req-note">
                    Note (optional)
                  </label>
                  <input
                    id="req-note"
                    className="text-input"
                    value={reqNoteInput}
                    onChange={(e) => setReqNoteInput(e.target.value)}
                    placeholder="Invoice #42"
                  />
                  <div className="wa-sheet-actions">
                    <button className="btn btn-primary" type="submit">
                      Create link &amp; QR
                    </button>
                  </div>
                </form>

                {activeRequestLink && (
                  <div className="wa-request-result">
                    <img
                      src={activeRequestLink.qrDataUrl}
                      alt="Payment request QR code"
                    />
                    <code>{activeRequestLink.url}</code>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() =>
                        void navigator.clipboard.writeText(activeRequestLink.url)
                      }
                    >
                      Copy payment link
                    </button>
                  </div>
                )}
              </section>
            </div>
          )}

          {modal?.kind === "receive" && (
            <div
              className="modal-backdrop"
              role="dialog"
              aria-modal="true"
              onClick={() => setModal(null)}
            >
            <section className="modal-card" onClick={(e) => e.stopPropagation()}>
              <h3>
                Receive to{" "}
                {modal.balance === "everyday"
                  ? "Spending"
                  : "Protected"}
              </h3>
              <p className="subtitle">
                {modal.balance === "everyday"
                  ? "Fund fees and Protected setup."
                  : "Spends need your SLH-DSA signature."}
              </p>
              <div className="mono-value">
                {modal.balance === "everyday"
                  ? session.everydayAddress
                  : protectedAddress}
              </div>
              <div className="actions">
                <button
                  className="btn btn-primary"
                  onClick={() =>
                    copyText(
                      "receive-addr",
                      modal.balance === "everyday"
                        ? session.everydayAddress
                        : (protectedAddress ?? ""),
                    )
                  }
                >
                  {copiedKey === "receive-addr" ? "Copied!" : "Copy Address"}
                </button>
                {modal.balance === "everyday" && (
                  <a
                    className="btn"
                    href="https://docs.cardano.org/cardano-testnets/tools/faucet"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open Preprod Faucet
                  </a>
                )}
                <button className="btn" onClick={() => setModal(null)}>
                  Close
                </button>
              </div>
            </section>
            </div>
          )}

          {(modal?.kind === "send" ||
            modal?.kind === "move-to-protected" ||
            modal?.kind === "move-to-everyday") && (
            <div
              className="modal-backdrop"
              role="dialog"
              aria-modal="true"
              onClick={() => {
                if (busy === null) setModal(null);
              }}
            >
            <section className="modal-card wa-sheet" onClick={(e) => e.stopPropagation()}>
              {(() => {
                const isMove = modal.kind !== "send";
                const fromLabel =
                  modal.kind === "move-to-protected" ||
                  (modal.kind === "send" && modal.balance === "everyday")
                    ? "Spending"
                    : "Protected";
                const toLabel =
                  modal.kind === "move-to-protected"
                    ? "Protected"
                    : modal.kind === "move-to-everyday"
                      ? "Spending"
                      : "Recipient";
                const spendable =
                  fromLabel === "Protected" && protectedBalance
                    ? protectedSpendableLovelace(protectedBalance)
                    : everydayLovelace ?? 0n;
                const sourceTokens =
                  fromLabel === "Spending"
                    ? formatNativeTokens(everydayAssets)
                    : formatNativeTokens(protectedBalance?.assets ?? []).filter(
                        (t) => t.name !== "CETONE",
                      );
                return (
                  <>
                    <div className="wa-sheet-head">
                      <h3>
                        {modal.kind === "move-to-protected"
                          ? "Move to Protected"
                          : modal.kind === "move-to-everyday"
                            ? "Move to Spending"
                            : fromLabel === "Spending"
                              ? "Send from Spending"
                              : "Send from Protected"}
                      </h3>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setModal(null)}
                        disabled={busy !== null}
                      >
                        Close
                      </button>
                    </div>

                    {isMove && (
                      <div className="wa-move-route" aria-hidden="true">
                        <div>
                          <span>From</span>
                          <strong>{fromLabel}</strong>
                        </div>
                        <span className="wa-move-arrow">→</span>
                        <div>
                          <span>To</span>
                          <strong>{toLabel}</strong>
                        </div>
                      </div>
                    )}

                    {modal.kind === "send" && (
                      <>
                        <label className="field-label" htmlFor="send-recipient">
                          Recipient
                        </label>
                        <input
                          id="send-recipient"
                          className="text-input mono-input"
                          placeholder="addr_test1… or $handle"
                          value={recipientInput}
                          onChange={(e) => setRecipientInput(e.target.value)}
                        />
                      </>
                    )}

                    {sourceTokens.length > 0 && (
                      <>
                        <label className="field-label" htmlFor="send-asset">
                          Asset
                        </label>
                        <select
                          id="send-asset"
                          className="text-input"
                          value={selectedAssetUnit}
                          onChange={(e) => setSelectedAssetUnit(e.target.value)}
                        >
                          <option value="lovelace">ADA</option>
                          {sourceTokens.map((tok) => (
                            <option key={tok.unit} value={tok.unit}>
                              {tok.name} · {tok.qty.toLocaleString()}
                            </option>
                          ))}
                        </select>
                      </>
                    )}

                    {selectedAssetUnit === "lovelace" ? (
                      <>
                        <div className="wa-amount-label">
                          <label className="field-label" htmlFor="send-amount">
                            Amount
                          </label>
                          <button
                            type="button"
                            className="wa-max-btn"
                            disabled={spendable <= 0n}
                            onClick={() =>
                              setAmountInput(
                                (Number(spendable) / 1_000_000).toString(),
                              )
                            }
                          >
                            Max {formatAda(spendable)}
                          </button>
                        </div>
                        <input
                          id="send-amount"
                          className="text-input wa-amount-input"
                          placeholder="0.00"
                          inputMode="decimal"
                          value={amountInput}
                          onChange={(e) => setAmountInput(e.target.value)}
                        />
                        {(fromLabel === "Protected" ||
                          modal.kind === "move-to-protected") && (
                          <div
                            className={`wa-vault-note ${
                              fromLabel === "Protected" ? "is-warn" : ""
                            }`}
                            role="note"
                          >
                            <strong>2 ADA vault floor</strong>
                            <p>
                              {fromLabel === "Protected"
                                ? `Protected must keep ${formatAda(MIN_PROTECTED_VAULT_LOVELACE)} with the vault NFT. Fee is paid from Spending.`
                                : `Protected always keeps ${formatAda(MIN_PROTECTED_VAULT_LOVELACE)} with the vault NFT. Your deposit stays ADA.`}
                            </p>
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <label className="field-label" htmlFor="send-token-qty">
                          Token amount
                        </label>
                        <input
                          id="send-token-qty"
                          className="text-input"
                          placeholder="10"
                          inputMode="numeric"
                          value={tokenQtyInput}
                          onChange={(e) => setTokenQtyInput(e.target.value)}
                        />
                        <p className="wa-sheet-hint">
                          Includes 2 ADA min-UTxO with the token output.
                        </p>
                      </>
                    )}

                    <div className="wa-sheet-actions">
                      <button
                        className="btn btn-primary"
                        onClick={handlePrepareTransfer}
                        disabled={
                          busy !== null ||
                          signingProgress !== null ||
                          (selectedAssetUnit === "lovelace"
                            ? !amountInput.trim()
                            : !tokenQtyInput.trim())
                        }
                      >
                        {busy ?? "Review"}
                      </button>
                      <button
                        className="btn"
                        onClick={() => setModal(null)}
                        disabled={busy !== null}
                      >
                        Cancel
                      </button>
                    </div>
                  </>
                );
              })()}
            </section>
            </div>
          )}

          {detailSheet && (
            <div
              className="modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label="Details"
              onClick={() => setDetailSheet(null)}
            >
              <section
                className="modal-card wa-sheet"
                onClick={(e) => e.stopPropagation()}
              >
                {detailSheet.kind === "holding" ? (
                  (() => {
                    const h = detailSheet.holding;
                    const assetNameHex = h.unit.slice(56);
                    const accountName =
                      h.account === "protected" ? "Protected" : "Spending";
                    const isVault = h.name === "Protected vault";
                    return (
                      <>
                        <div className="wa-sheet-head">
                          <div>
                            <h3>{h.name}</h3>
                            <p className="wa-sheet-sub">
                              {h.kind === "nft" ? "NFT" : "Token"} ·{" "}
                              {accountName}
                            </p>
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setDetailSheet(null)}
                          >
                            Close
                          </button>
                        </div>
                        <div className="wa-confirm-hero">
                          <span>{h.kind === "nft" ? "Supply held" : "Balance"}</span>
                          <strong>{h.displayQty}</strong>
                        </div>
                        {isVault ? (
                          <p className="wa-sheet-hint">
                            This NFT is your Protected vault key. It was minted
                            when you set up Protected and stays with that wallet
                            — it is not a collectible you trade.
                          </p>
                        ) : null}
                        <dl className="wa-confirm-list">
                          <div>
                            <dt>Wallet</dt>
                            <dd>{accountName}</dd>
                          </div>
                          <div>
                            <dt>Type</dt>
                            <dd>
                              {h.kind === "nft"
                                ? isVault
                                  ? "Vault NFT"
                                  : "NFT (qty 1)"
                                : "Fungible token"}
                            </dd>
                          </div>
                          <div>
                            <dt>Fingerprint / unit</dt>
                            <dd className="wa-copy-dd">
                              <code title={h.unit}>
                                {shortAddr(h.unit, 14, 12)}
                              </code>
                              <button
                                type="button"
                                className="wa-copy-btn"
                                onClick={() => copyText("asset-unit", h.unit)}
                              >
                                {copiedKey === "asset-unit" ? "Copied" : "Copy"}
                              </button>
                            </dd>
                          </div>
                          <div>
                            <dt>Policy ID</dt>
                            <dd className="wa-copy-dd">
                              <code title={h.policyId}>
                                {shortAddr(h.policyId, 12, 10)}
                              </code>
                              <button
                                type="button"
                                className="wa-copy-btn"
                                onClick={() =>
                                  copyText("asset-policy", h.policyId)
                                }
                              >
                                {copiedKey === "asset-policy"
                                  ? "Copied"
                                  : "Copy"}
                              </button>
                            </dd>
                          </div>
                          <div>
                            <dt>Asset name</dt>
                            <dd className="wa-copy-dd">
                              <code title={assetNameHex || "(empty)"}>
                                {assetNameHex
                                  ? `${hexToAsciiLabel(assetNameHex)} · ${shortAddr(assetNameHex, 10, 8)}`
                                  : "(empty)"}
                              </code>
                              {assetNameHex ? (
                                <button
                                  type="button"
                                  className="wa-copy-btn"
                                  onClick={() =>
                                    copyText("asset-name", assetNameHex)
                                  }
                                >
                                  {copiedKey === "asset-name"
                                    ? "Copied"
                                    : "Copy"}
                                </button>
                              ) : null}
                            </dd>
                          </div>
                          <div>
                            <dt>Quantity</dt>
                            <dd>{h.qty.toLocaleString()}</dd>
                          </div>
                        </dl>
                        <div className="wa-sheet-actions">
                          <a
                            className="btn btn-primary"
                            href={`https://preprod.cardanoscan.io/token/${h.unit}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            View asset
                          </a>
                          <a
                            className="btn"
                            href={`https://preprod.cardanoscan.io/tokenPolicy/${h.policyId}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            View policy
                          </a>
                        </div>
                      </>
                    );
                  })()
                ) : detailSheet.kind === "activity" ? (
                  <>
                    <div className="wa-sheet-head">
                      <div>
                        <h3>{detailSheet.item.title}</h3>
                        <p className="wa-sheet-sub">
                          {detailSheet.item.subtitle ??
                            new Date(detailSheet.item.at).toLocaleString()}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setDetailSheet(null)}
                      >
                        Close
                      </button>
                    </div>
                    {detailSheet.item.secondaryAmount ? (
                      <div className="wa-confirm-swap">
                        <div className="wa-confirm-swap-leg">
                          <span>From</span>
                          <strong>{detailSheet.item.amount}</strong>
                        </div>
                        <div
                          className="wa-confirm-swap-arrow"
                          aria-hidden="true"
                        >
                          →
                        </div>
                        <div className="wa-confirm-swap-leg is-out">
                          <span>To</span>
                          <strong>{detailSheet.item.secondaryAmount}</strong>
                        </div>
                      </div>
                    ) : detailSheet.item.amount ? (
                      <div className="wa-confirm-hero">
                        <span>Amount</span>
                        <strong>{detailSheet.item.amount}</strong>
                      </div>
                    ) : null}
                    <dl className="wa-confirm-list">
                      <div>
                        <dt>When</dt>
                        <dd>
                          {new Date(detailSheet.item.at).toLocaleString()}
                        </dd>
                      </div>
                      {(detailSheet.item.meta ?? []).map((row) => (
                        <div key={`${row.label}-${row.value}`}>
                          <dt>{row.label}</dt>
                          <dd>{row.value}</dd>
                        </div>
                      ))}
                      <div>
                        <dt>Tx hash</dt>
                        <dd>
                          <code title={detailSheet.item.txHash}>
                            {shortAddr(detailSheet.item.txHash, 14, 12)}
                          </code>
                        </dd>
                      </div>
                    </dl>
                    <div className="wa-sheet-actions">
                      <a
                        className="btn btn-primary"
                        href={`https://preprod.cardanoscan.io/transaction/${detailSheet.item.txHash}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View on explorer
                      </a>
                      <button
                        type="button"
                        className="btn"
                        onClick={() =>
                          copyText("tx-hash", detailSheet.item.txHash)
                        }
                      >
                        {copiedKey === "tx-hash" ? "Copied" : "Copy hash"}
                      </button>
                    </div>
                  </>
                ) : (
                  (() => {
                    const ord = detailSheet.order;
                    const wanted = swapWantedDisplay(
                      ord.wantedPolicy,
                      ord.wantedNameHex,
                      ord.minAmount,
                    );
                    return (
                      <>
                        <div className="wa-sheet-head">
                          <div>
                            <h3>Swap order</h3>
                            <p className="wa-sheet-sub">
                              Status · {ord.status}
                            </p>
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setDetailSheet(null)}
                          >
                            Close
                          </button>
                        </div>
                        <div className="wa-confirm-swap">
                          <div className="wa-confirm-swap-leg">
                            <span>You pay</span>
                            <strong>{formatAda(ord.offeredLovelace)}</strong>
                          </div>
                          <div
                            className="wa-confirm-swap-arrow"
                            aria-hidden="true"
                          >
                            →
                          </div>
                          <div className="wa-confirm-swap-leg is-out">
                            <span>You get ~</span>
                            <strong>{wanted.formatted}</strong>
                          </div>
                        </div>
                        <dl className="wa-confirm-list">
                          <div>
                            <dt>From</dt>
                            <dd>
                              {ord.from === "protected"
                                ? "Protected"
                                : "Spending"}
                            </dd>
                          </div>
                          <div>
                            <dt>Pair</dt>
                            <dd>ADA → {wanted.ticker}</dd>
                          </div>
                          <div>
                            <dt>Expires</dt>
                            <dd>
                              {new Date(ord.deadline).toLocaleString()}
                            </dd>
                          </div>
                          <div>
                            <dt>Tx hash</dt>
                            <dd>
                              <code title={ord.txHash}>
                                {shortAddr(ord.txHash, 14, 12)}
                              </code>
                            </dd>
                          </div>
                        </dl>
                        <div className="wa-sheet-actions">
                          <a
                            className="btn btn-primary"
                            href={`https://preprod.cardanoscan.io/transaction/${ord.txHash}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            View on explorer
                          </a>
                          {ord.status === "open" && ord.openOrder ? (
                            <button
                              type="button"
                              className="btn btn-danger"
                              disabled={
                                busy !== null || signingProgress !== null
                              }
                              onClick={() => {
                                setDetailSheet(null);
                                void handlePrepareCancelOrder(ord);
                              }}
                            >
                              Cancel order
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn"
                              onClick={() => setDetailSheet(null)}
                            >
                              Close
                            </button>
                          )}
                        </div>
                      </>
                    );
                  })()
                )}
              </section>
            </div>
          )}

          {/* Confirmation Card BEFORE EVERY transfer signature */}
          {modal?.kind === "confirm-transfer" && (
            <div
              className="modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label="Confirm Transaction"
              onClick={() => {
                if (signingProgress === null) setModal(null);
              }}
            >
            <section
              className="modal-card wa-sheet"
              onClick={(e) => e.stopPropagation()}
            >
              {(() => {
                const p = modal.prepared;
                const order = modal.orderAction;
                const isSwapCreate = order?.kind === "create-dex-swap";
                const isSwapCancel = order?.kind === "cancel-order";
                const involvesProtected =
                  p.kind === "protected" ||
                  /protected/i.test(p.actionLabel) ||
                  /protected/i.test(p.balanceLabel) ||
                  (protectedAddress !== null &&
                    p.recipient === protectedAddress);
                const leavingProtected = p.kind === "protected";

                let swapWantedLabel = PREPROD_MARKET_TOKEN_NAME;
                let swapWantedFormatted = "";
                let swapRateLabelConfirm = "";
                let swapVenueLabel = "";
                if (isSwapCreate) {
                  swapWantedLabel = order.wantedTicker;
                  swapWantedFormatted = `${formatDexAmount(
                    order.minAmount,
                    order.wantedDecimals,
                  )} ${order.wantedTicker}`;
                  const adaNum = Number(order.offeredLovelace) / 1_000_000;
                  const outNum =
                    Number(order.expectedOut) / 10 ** order.wantedDecimals;
                  if (adaNum > 0 && Number.isFinite(outNum)) {
                    const perAda = outNum / adaNum;
                    swapRateLabelConfirm = `1 ADA → ~${perAda.toFixed(perAda >= 1 ? 2 : 4)} ${swapWantedLabel}`;
                  }
                  swapVenueLabel = order.venueLabel;
                }

                return (
                  <>
                    <div className="wa-sheet-head">
                      <div>
                        <h3>
                          {isSwapCreate
                            ? "Confirm swap"
                            : isSwapCancel
                              ? "Cancel swap order"
                              : `Confirm ${p.actionLabel}`}
                        </h3>
                        <p className="wa-sheet-sub">
                          {isSwapCreate
                            ? `${swapVenueLabel} · Spending · Minswap batcher fills`
                            : p.kind === "protected"
                              ? "Signs with SLH-DSA. Fee from Spending."
                              : "Signs with Spending."}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setModal(null)}
                        disabled={signingProgress !== null}
                      >
                        Close
                      </button>
                    </div>

                    {isSwapCreate ? (
                      <div className="wa-confirm-swap" data-testid="confirm-amount">
                        <div className="wa-confirm-swap-leg">
                          <span>You pay</span>
                          <strong>{formatAda(order.offeredLovelace)}</strong>
                        </div>
                        <div className="wa-confirm-swap-arrow" aria-hidden="true">
                          →
                        </div>
                        <div className="wa-confirm-swap-leg is-out">
                          <span>You get ~</span>
                          <strong>{swapWantedFormatted}</strong>
                        </div>
                        {swapRateLabelConfirm ? (
                          <p className="wa-confirm-swap-rate">
                            {swapRateLabelConfirm}
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      <div className="wa-confirm-hero">
                        <span>{isSwapCancel ? "Locked amount" : "Amount"}</span>
                        <strong data-testid="confirm-amount">
                          {formatAda(p.amountLovelace)}
                        </strong>
                      </div>
                    )}

                    <dl className="wa-confirm-list">
                      <div>
                        <dt>From</dt>
                        <dd>
                          <span
                            className={`pill ${
                              (isSwapCreate ? order.from : p.kind) ===
                              "protected"
                                ? "pill-accent"
                                : "pill-warn"
                            }`}
                          >
                            {(isSwapCreate ? order.from : p.kind) ===
                            "protected"
                              ? "Protected"
                              : "Spending"}
                          </span>
                        </dd>
                      </div>
                      {isSwapCreate ? (
                        <>
                          <div>
                            <dt>Pair</dt>
                            <dd>
                              ADA → {swapWantedLabel}
                            </dd>
                          </div>
                          <div>
                            <dt>Venue</dt>
                            <dd>{swapVenueLabel}</dd>
                          </div>
                          <div>
                            <dt>Receive ~</dt>
                            <dd>{swapWantedFormatted}</dd>
                          </div>
                        </>
                      ) : (
                        <>
                          <div>
                            <dt>To</dt>
                            <dd data-testid="confirm-recipient">
                              {modal.resolvedHandle ? (
                                <span className="wa-confirm-handle">
                                  ${modal.resolvedHandle}
                                </span>
                              ) : protectedAddress &&
                                p.recipient === protectedAddress ? (
                                "Protected"
                              ) : session &&
                                p.recipient === session.everydayAddress ? (
                                "Spending"
                              ) : isSwapCancel ? (
                                "Order script"
                              ) : (
                                <code title={p.recipient}>
                                  {shortAddr(p.recipient, 12, 10)}
                                </code>
                              )}
                            </dd>
                          </div>
                          {p.extraAssets && p.extraAssets.length > 0 && (
                            <div>
                              <dt>Tokens</dt>
                              <dd>
                                {formatNativeTokens(p.extraAssets)
                                  .map(
                                    (tok) =>
                                      `${tok.qty.toLocaleString()} ${tok.name}`,
                                  )
                                  .join(", ")}
                              </dd>
                            </div>
                          )}
                        </>
                      )}
                      <div>
                        <dt>Network fee</dt>
                        <dd>
                          {formatAda(p.feeLovelace)}
                          <span className="wa-confirm-meta">
                            {p.sizeBytes.toLocaleString()} B
                          </span>
                        </dd>
                      </div>
                    </dl>

                    {involvesProtected && !isSwapCreate && (
                      <div
                        className={`wa-vault-note ${leavingProtected ? "is-warn" : ""}`}
                        role="note"
                      >
                        <strong>2 ADA vault floor</strong>
                        <p>
                          {leavingProtected
                            ? `Protected must keep ${formatAda(MIN_PROTECTED_VAULT_LOVELACE)} with the vault NFT. Anything below that cannot leave.`
                            : `Protected always keeps ${formatAda(MIN_PROTECTED_VAULT_LOVELACE)} with the vault NFT. You can move the rest out later.`}
                        </p>
                      </div>
                    )}

                    <div className="wa-sheet-actions">
                      <button
                        className="btn btn-primary"
                        onClick={() =>
                          handleConfirmAndSignTransfer(p, modal.orderAction)
                        }
                        disabled={signingProgress !== null}
                      >
                        {isSwapCreate
                          ? "Confirm swap"
                          : isSwapCancel
                            ? "Cancel order"
                            : "Confirm & Sign"}
                      </button>
                      <button
                        className="btn"
                        onClick={() => setModal(null)}
                        disabled={signingProgress !== null}
                      >
                        Back
                      </button>
                    </div>
                  </>
                );
              })()}
            </section>
            </div>
          )}

          {/* One-time "Set up Protected" Confirmation Card (exact fees & deposits FIRST) */}
          {modal?.kind === "confirm-setup" && (
            <div
              className="modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label="Confirm Protected Setup"
              onClick={() => {
                if (signingProgress === null) setModal(null);
              }}
            >
            <section
              className="modal-card wa-sheet"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="wa-sheet-head">
                <div>
                  <h3>Set up Protected</h3>
                  <p className="wa-sheet-sub">
                    {modal.prepared.alreadyRegistered
                      ? "1 transaction · funded from Spending"
                      : "2 transactions · funded from Spending"}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setModal(null)}
                  disabled={signingProgress !== null}
                >
                  Close
                </button>
              </div>

              <div className="wa-confirm-hero">
                <span>Needed from Spending</span>
                <strong>
                  {formatAda(modal.prepared.totalRequiredEverydayLovelace)}
                </strong>
              </div>

              <dl className="wa-confirm-list">
                {!modal.prepared.alreadyRegistered ? (
                  <>
                    <div>
                      <dt>Register fee</dt>
                      <dd>{formatAda(modal.prepared.registerFeeLovelace)}</dd>
                    </div>
                    <div>
                      <dt>Stake deposit</dt>
                      <dd>
                        {formatAda(modal.prepared.stakeDepositLovelace)}
                        <span className="wa-confirm-meta">refundable</span>
                      </dd>
                    </div>
                  </>
                ) : (
                  <div>
                    <dt>PQ registration</dt>
                    <dd>Already on Preprod</dd>
                  </div>
                )}
                <div>
                  <dt>Mint fee</dt>
                  <dd>{formatAda(modal.prepared.mintFeeLovelace)}</dd>
                </div>
                <div>
                  <dt>Vault deposit</dt>
                  <dd>
                    {formatAda(modal.prepared.initialProtectedLovelace)}
                    <span className="wa-confirm-meta">yours</span>
                  </dd>
                </div>
              </dl>

              <div className="wa-vault-note" role="note">
                <strong>2 ADA vault floor</strong>
                <p>
                  Your deposit stays ADA in Protected. At least{" "}
                  {formatAda(MIN_PROTECTED_VAULT_LOVELACE)} remains with the
                  vault NFT whenever you move funds out later.
                </p>
              </div>

              <div className="wa-sheet-actions">
                <button
                  className="btn btn-primary"
                  onClick={() => handleExecuteSetup(modal.prepared)}
                  disabled={signingProgress !== null}
                >
                  Confirm &amp; Sign
                </button>
                <button
                  className="btn"
                  onClick={() => setModal(null)}
                  disabled={signingProgress !== null}
                >
                  Cancel
                </button>
              </div>
            </section>
            </div>
          )}

            {/* ---------------- STAKING CONFIRMATION MODAL ---------------- */}
          {pendingStakeAction && (
            <div className="modal-backdrop" role="dialog" aria-modal="true">
              <div className="modal-card">
                <div className="balance-header">
                  <h3>Confirm staking</h3>
                  <button
                    className="btn btn-sm"
                    disabled={signingProgress !== null}
                    onClick={() => setPendingStakeAction(null)}
                  >
                    Cancel
                  </button>
                </div>
                <div className="kv-list" style={{ marginTop: 12 }}>
                  <div className="kv-row">
                    <span className="field-label">Account</span>
                    <strong>Spending</strong>
                  </div>
                  <div className="kv-row">
                    <span className="field-label">Action</span>
                    <strong>{pendingStakeAction.actionLabel}</strong>
                  </div>
                  {pendingStakeAction.poolId && (
                    <div className="kv-row">
                      <span className="field-label">Target Pool</span>
                      <span className="mono-value">{pendingStakeAction.poolId}</span>
                    </div>
                  )}
                  {pendingStakeAction.withdrawableLovelace !== undefined && (
                    <div className="kv-row">
                      <span className="field-label">Rewards to Withdraw</span>
                      <strong>
                        {formatAda(pendingStakeAction.withdrawableLovelace)}
                      </strong>
                    </div>
                  )}
                  <div className="kv-row">
                    <span className="field-label">Stake Key Deposit (refundable)</span>
                    <strong>
                      {formatAda(pendingStakeAction.depositLovelace)}
                    </strong>
                  </div>
                  <div className="kv-row">
                    <span className="field-label">Network Fee</span>
                    <strong>
                      {formatAda(pendingStakeAction.feeLovelace)}
                      <span className="wa-confirm-meta">
                        {pendingStakeAction.sizeBytes} B
                      </span>
                    </strong>
                  </div>
                </div>
                <div className="actions-row" style={{ marginTop: 14 }}>
                  <button
                    className="btn btn-primary"
                    disabled={signingProgress !== null}
                    onClick={() => void handleConfirmStakeAction()}
                  >
                    {signingProgress ? signingProgress : "Confirm & Sign"}
                  </button>
                </div>
              </div>
            </div>
          )}
          </div>
        </div>

      )}
    </div>
      )}
    </div>
  );
}
