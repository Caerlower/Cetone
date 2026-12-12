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
  stringToHex,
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
  PREPROD_STAKE_POOLS,
  type PreparedEverydayStakeAction,
  prepareDelegateEveryday,
  prepareWithdrawEverydayRewards,
  type SwapOrderUtxo,
  parseCommandWithOptionalLlm,
  type PreparedProtectedSetup,
  type PreparedTransfer,
  PrfUnsupportedError,
  type PrfSupportStatus,
  type ProtectedBalanceSummary,
  resolvePreprodHandle,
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

type TrackedOrder = {
  ref: string;
  txHash: string;
  from: BalanceChoice;
  offeredLovelace: bigint;
  wantedPolicy: string;
  wantedNameHex: string;
  minAmount: bigint;
  deadline: number;
  status: SwapOrderStatus;
  openOrder?: SwapOrderUtxo;
};

type PendingOrderAction =
  | {
      kind: "create-order";
      from: BalanceChoice;
      offeredLovelace: bigint;
      wantedPolicy: string;
      wantedNameHex: string;
      minAmount: bigint;
      deadline: number;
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

const DEFAULT_DEMO_TOKEN_NAME = "CETUSD";
const DEFAULT_DEMO_TOKEN_POLICY =
  "8ae31b4f43c7e3438d1253cde4f39e3981effd7c2e5c3d08b42a53bf";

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

type ActiveSession = {
  mode: AuthMode;
  accounts: DerivedCetoneAccounts;
  everydayAddress: string;
  credentialId?: string;
  rpId: string;
};

type LastTxNotice = {
  label: string;
  txHash: string;
};

function formatAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole.toLocaleString()}.${frac} ADA`;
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

/** Push Everyday session into the Chrome extension via content-script bridge. */
function pushSessionToExtension(
  words: string[],
  address: string,
  credentialId?: string,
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
  const envBlockfrostKey = (
    import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? ""
  ).trim();
  const initialKey =
    envBlockfrostKey && !envBlockfrostKey.includes("YourProjectIdHere")
      ? envBlockfrostKey
      : "";

  const [screen, setScreen] = useState<Screen>("welcome");
  const [prfStatus, setPrfStatus] = useState<PrfSupportStatus | null>(null);
  const [prfRuntimeUnavailable, setPrfRuntimeUnavailable] = useState<
    string | null
  >(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [signingProgress, setSigningProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<LastTxNotice | null>(null);

  // User-supplied or .env Blockfrost Preprod API key (in memory only)
  const [blockfrostKey, setBlockfrostKey] = useState<string>(initialKey);
  const [blockfrostInput, setBlockfrostInput] = useState<string>(initialKey);
  const [editingKey, setEditingKey] = useState<boolean>(initialKey === "");

  // Strictly in-memory wallet session — NO secrets ever persisted to disk
  const [session, setSession] = useState<ActiveSession | null>(null);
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

  // Swap form & Orders state
  const [swapFrom, setSwapFrom] = useState<BalanceChoice>("everyday");
  const [swapOfferAda, setSwapOfferAda] = useState("5");
  const [swapPolicyId, setSwapPolicyId] = useState(DEFAULT_DEMO_TOKEN_POLICY);
  const [swapAssetName, setSwapAssetName] = useState(DEFAULT_DEMO_TOKEN_NAME);
  const [swapMinReceived, setSwapMinReceived] = useState("10");
  const [swapExpiryMins, setSwapExpiryMins] = useState("30");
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
  const [chatLog, setChatLog] = useState<
    Array<{ id: string; role: "user" | "assistant" | "system"; text: string }>
  >([
    {
      id: "welcome",
      role: "system",
      text: "Say what you want. Nothing signs until you confirm.",
    },
  ]);
  const chatLogRef = useRef<HTMLDivElement>(null);

  function pushChat(
    role: "user" | "assistant" | "system",
    text: string,
  ) {
    setChatLog((prev) => [
      ...prev,
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, role, text },
    ]);
  }

  // Sidebar panes
  type WalletPane =
    | "chat"
    | "balances"
    | "swap"
    | "streams"
    | "stake"
    | "pay"
    | "settings";
  const [walletTab, setWalletTab] = useState<WalletPane>(() => {
    if (typeof window === "undefined") return "chat";
    const pane = new URLSearchParams(window.location.search).get("pane");
    const allowed: WalletPane[] = [
      "chat",
      "balances",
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
  const [sideNavOpen, setSideNavOpen] = useState(false);
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [stakeInfo, setStakeInfo] = useState<EverydayStakeInfo | null>(null);
  const [stakeRefreshing, setStakeRefreshing] = useState(false);
  const [selectedPoolId, setSelectedPoolId] = useState<string>(
    PREPROD_STAKE_POOLS[0]!.poolId,
  );
  const [customPoolInput, setCustomPoolInput] = useState("");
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
      target: BalanceChoice;
      status: PaymentRequestStatus;
    }>
  >([]);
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
  const [streamAmountAda, setStreamAmountAda] = useState("10");
  const [streamStart, setStreamStart] = useState(() =>
    new Date(Date.now() + 5 * 60_000).toISOString().slice(0, 16),
  );
  const [streamEnd, setStreamEnd] = useState(() =>
    new Date(Date.now() + 30 * 24 * 3_600_000).toISOString().slice(0, 16),
  );
  const [payrollInput, setPayrollInput] = useState("");
  const [payrollRows, setPayrollRows] = useState<
    Array<{ address: string; amountAda: string; lovelace: bigint; startMs: number; endMs: number }>
  >([]);

  // Optional LLM API key in Settings (in memory only — app works fully without it)
  const [llmApiKey, setLlmApiKey] = useState("");
  const [llmBaseUrl, setLlmBaseUrl] = useState(DEFAULT_LLM_BASE_URL);
  const [llmModel, setLlmModel] = useState(DEFAULT_LLM_MODEL);
  const [editingLlm, setEditingLlm] = useState(false);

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

  const refreshBalances = useCallback(
    async (
      runDiscovery = false,
    ): Promise<{
      everydayLovelace: bigint;
      protectedLovelace: bigint | null;
    } | null> => {
      if (!protocolHandle || !session) return null;
      setRefreshing(true);
      setError(null);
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

        // Sync open swap orders belonging to this wallet (Everyday or Protected)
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
            openByRef.set(`${o.utxo.input.txHash}#${o.utxo.input.outputIndex}`, o);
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
                // No longer open on-chain and not cancelled by user -> filled
                next[ref] = { ...entry, status: "filled", openOrder: undefined };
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

        // Sync open linear vesting streams
        try {
          const streams = await protocolHandle.cetone.listStreams();
          setAllStreams(streams);
        } catch {
          // Ignore transient vesting query errors
        }

        return {
          everydayLovelace: everyday.lovelace,
          protectedLovelace: protTotal,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("403") || msg.toLowerCase().includes("invalid project")) {
          setError(
            "Blockfrost rejected this API key. Make sure it is a valid Cardano Preprod project ID.",
          );
        } else {
          setError(`Failed to sync with Cardano Preprod: ${msg}`);
        }
        return null;
      } finally {
        setRefreshing(false);
      }
    },
    [protocolHandle, session, seedUtxo],
  );

  // Auto-sync balances & discover Protected wallet when entering the wallet screen
  useEffect(() => {
    if (screen === "wallet" && protocolHandle) {
      refreshBalances(true);
    }
  }, [screen, protocolHandle, refreshBalances]);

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
      setLastTx(null);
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

    setSeedUtxo(undefined);
    setPqRegistered(false);
    setEverydayLovelace(null);
    setProtectedBalance(null);
    setModal(null);
    setLastTx(null);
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
      const result = await unlockPasskeyWithPrf({ rpId: currentRpId() });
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

      setSeedUtxo(undefined);
      setPqRegistered(false);
      setEverydayLovelace(null);
      setProtectedBalance(null);
      setModal(null);
      setLastTx(null);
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
      setLastTx({
        label: "Protected wallet created",
        txHash: res.mintTxHash,
      });
      await refreshBalances(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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

    let parsed;
    let source: "llm" | "strict" = "strict";
    try {
      const llmConfig = llmApiKey.trim()
        ? {
            apiKey: llmApiKey.trim(),
            baseUrl: llmBaseUrl.trim() || undefined,
            model: llmModel.trim() || undefined,
          }
        : null;
      setBusy(
        llmConfig
          ? "Understanding intent…"
          : "Reading command…",
      );
      const res = await parseCommandWithOptionalLlm(spoken, llmConfig);
      parsed = res.command;
      source = res.source;
      if (source === "llm") {
        pushChat("assistant", "Got it. Opening confirmation for you to review.");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      pushChat("assistant", msg);
      setBusy(null);
      return;
    } finally {
      setBusy(null);
    }

    if (parsed.kind === "balance") {
      if (!protocolHandle) {
        const msg =
          "Connect a Blockfrost Preprod key first, then ask for balance again.";
        setCommandNotice(msg);
        pushChat("assistant", msg);
        return;
      }
      const latest = await refreshBalances(true);
      if (latest) {
        const msg = `Everyday ${formatAda(latest.everydayLovelace)} · Protected ${
          latest.protectedLovelace !== null
            ? formatAda(latest.protectedLovelace)
            : "not set up"
        }`;
        setCommandNotice(msg);
        pushChat("assistant", msg);
      }
      return;
    }

    if (!protocolHandle) {
      const msg =
        "Connect a Blockfrost Preprod API key before preparing a transaction.";
      setError(msg);
      pushChat("assistant", msg);
      return;
    }

    setBusy("Preparing transaction for confirmation...");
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
        setModal({ kind: "confirm-transfer", prepared });
        return;
      }

      if (parsed.kind === "swap") {
        const sourceBalance: BalanceChoice =
          commandSendFrom === "protected" && protectedAddress
            ? "protected"
            : commandSendFrom;
        if (sourceBalance === "protected" && !protectedAddress) {
          throw new Error(
            'Protected is not set up yet. Switch "Send from" to Everyday (not quantum-safe) or set up Protected first.',
          );
        }
        const tokenUpper = parsed.token.toUpperCase();
        const policy =
          tokenUpper === DEFAULT_DEMO_TOKEN_NAME
            ? DEFAULT_DEMO_TOKEN_POLICY
            : swapPolicyId.trim().toLowerCase();
        if (!/^[0-9a-f]{56}$/.test(policy)) {
          throw new Error(
            `Unknown token "${parsed.token}". Enter its 56-char hex policy ID in the Swap form first, or use ${DEFAULT_DEMO_TOKEN_NAME}.`,
          );
        }
        const wantedNameHex = stringToHex(parsed.token);
        const deadlineMs = Date.now() + 30 * 60_000;
        const { prepared } = await protocolHandle.cetone.prepareCreateOrder({
          from: sourceBalance,
          offeredLovelace: parsed.lovelace,
          wantedPolicy: policy,
          wantedNameHex,
          minAmount: parsed.minAmount,
          deadlineMs,
        });
        setModal({
          kind: "confirm-transfer",
          prepared,
          orderAction: {
            kind: "create-order",
            from: sourceBalance,
            offeredLovelace: parsed.lovelace,
            wantedPolicy: policy,
            wantedNameHex,
            minAmount: parsed.minAmount,
            deadline: deadlineMs,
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
          { req, url, target, status: { status: "pending" } },
          ...prev,
        ]);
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
            'Protected is not set up yet. Switch "Send from" to Everyday or set up Protected first.',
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
          'Protected is not set up yet. Switch "Send from" to Everyday (not quantum-safe) or set up Protected first.',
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

      setModal({ kind: "confirm-transfer", prepared, resolvedHandle });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareSwapOrder(e: FormEvent) {
    e.preventDefault();
    if (!protocolHandle) return;
    setError(null);
    setBusy("Building swap order & calculating exact network fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const offeredLovelace = parseAdaToLovelace(swapOfferAda);
      const policy = swapPolicyId.trim().toLowerCase();
      if (!/^[0-9a-f]{56}$/.test(policy)) {
        throw new Error("Wanted token policy ID must be 56 hex characters.");
      }
      const assetNameText = swapAssetName.trim();
      const wantedNameHex = /^[0-9a-fA-F]+$/.test(assetNameText) &&
        assetNameText.length % 2 === 0 &&
        assetNameText.length > 16
        ? assetNameText.toLowerCase()
        : stringToHex(assetNameText);

      const minAmount = BigInt(swapMinReceived.trim());
      if (minAmount <= 0n) {
        throw new Error("Minimum received must be a positive integer.");
      }
      const expiryMinutes = Number(swapExpiryMins.trim());
      if (!Number.isFinite(expiryMinutes) || expiryMinutes < 2) {
        throw new Error("Expiry must be at least 2 minutes.");
      }
      const deadlineMs = Date.now() + Math.floor(expiryMinutes * 60_000);

      const source: BalanceChoice =
        swapFrom === "protected" && protectedAddress ? "protected" : "everyday";
      if (swapFrom === "protected" && !protectedAddress) {
        throw new Error(
          'Protected is not set up yet. Switch Swap source to Everyday or click "Set up Protected".',
        );
      }

      const { prepared } = await protocolHandle.cetone.prepareCreateOrder({
        from: source,
        offeredLovelace,
        wantedPolicy: policy,
        wantedNameHex,
        minAmount,
        deadlineMs,
      });

      setModal({
        kind: "confirm-transfer",
        prepared,
        orderAction: {
          kind: "create-order",
          from: source,
          offeredLovelace,
          wantedPolicy: policy,
          wantedNameHex,
          minAmount,
          deadline: deadlineMs,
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
      const totalLovelace = parseAdaToLovelace(streamAmountAda);
      const startTimeMs = Date.parse(streamStart);
      const endTimeMs = Date.parse(streamEnd);
      if (!Number.isFinite(startTimeMs) || !Number.isFinite(endTimeMs)) {
        throw new Error("Enter valid start and end dates.");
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
      const { prepared } = await protocolHandle.cetone.prepareCreateStream({
        from: source,
        beneficiary,
        totalLovelace,
        startTimeMs,
        endTimeMs,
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
        { req, url, target: requestModalOpen.target, status: { status: "pending" } },
        ...prev,
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCheckPaymentRequest(ref: string) {
    if (!blockfrostKey) {
      setError("Enter a Blockfrost Preprod Project ID to check payment status.");
      return;
    }
    const targetItem = createdRequests.find((r) => r.req.ref === ref);
    if (!targetItem) return;
    if (targetItem.status.status === "paid") return;
    setError(null);
    setBusy("Checking Cardano Preprod for CIP-20 payment reference...");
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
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

  async function handlePrepareDelegate(poolInput: string) {
    if (!protocolHandle || !blockfrostKey) {
      setError("Connect a Blockfrost Preprod key first.");
      return;
    }
    setError(null);
    setBusy("Building Everyday delegation transaction & calculating deposit + fee...");
    try {
      await protocolHandle.everydayWallet.init();
      const rewardAddresses =
        await protocolHandle.everydayWallet.getRewardAddresses();
      const rewardAddress = rewardAddresses[0];
      if (!rewardAddress) {
        throw new Error("Everyday wallet has no stake address.");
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
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handlePrepareWithdrawRewards() {
    if (!protocolHandle || !blockfrostKey || !stakeInfo) return;
    setError(null);
    setBusy("Building Everyday reward withdrawal & calculating fee...");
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
    setError(null);
    setSigningProgress("Starting Everyday staking transaction...");
    try {
      const res = await pendingStakeAction.signAndSubmit((step) =>
        setSigningProgress(step),
      );
      setPendingStakeAction(null);
      setLastTx({
        label: pendingStakeAction.actionLabel,
        txHash: res.txHash,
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
          "Paste one or more rows formatted as: addr_test1..., amountADA, startISO, endISO",
        );
      }
      const parsed: Array<{
        address: string;
        amountAda: string;
        lovelace: bigint;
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
        const lovelace = parseAdaToLovelace(amountAda!);
        const startMs = Date.parse(startStr!);
        const endMs = Date.parse(endStr!);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !(startMs < endMs)) {
          throw new Error(
            `Row ${i + 1}: invalid schedule — start must be strictly before end.`,
          );
        }
        parsed.push({
          address: address!,
          amountAda: amountAda!,
          lovelace,
          startMs,
          endMs,
        });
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
      const { prepared } = await protocolHandle.cetone.prepareCreateStream({
        from: source,
        beneficiary: { kind: "address", address: row.address },
        totalLovelace: row.lovelace,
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
        : "Signing with Everyday key...",
    );
    try {
      const { txHash } = await prepared.signAndSubmit((step) =>
        setSigningProgress(step),
      );
      setLastTx({
        label: `${prepared.actionLabel} (${formatAda(prepared.amountLovelace)})`,
        txHash,
      });

      if (orderAction?.kind === "create-order") {
        const ref = `${txHash}#0`;
        setTrackedOrders((prev) => ({
          ...prev,
          [ref]: {
            ref,
            txHash,
            from: orderAction.from,
            offeredLovelace: orderAction.offeredLovelace,
            wantedPolicy: orderAction.wantedPolicy,
            wantedNameHex: orderAction.wantedNameHex,
            minAmount: orderAction.minAmount,
            deadline: orderAction.deadline,
            status: "open",
          },
        }));
      } else if (orderAction?.kind === "cancel-order") {
        setTrackedOrders((prev) => {
          const existing = prev[orderAction.ref];
          if (!existing) return prev;
          return {
            ...prev,
            [orderAction.ref]: {
              ...existing,
              status: "cancelled",
              openOrder: undefined,
            },
          };
        });
      }

      setRecipientInput("");
      setAmountInput("");
      // Refresh immediately and again shortly after for Blockfrost indexing
      setTimeout(() => refreshBalances(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningProgress(null);
    }
  }

  function handleSaveBlockfrostKey() {
    const trimmed = blockfrostInput.trim();
    if (!trimmed) {
      setError("Enter a Cardano Preprod Blockfrost project ID.");
      return;
    }
    setError(null);
    setBlockfrostKey(trimmed);
    setEditingKey(false);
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
    setSwapFrom(protectedAddress ? "protected" : "everyday");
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
  const paneLabels: Record<
    "chat" | "balances" | "swap" | "streams" | "stake" | "pay" | "settings",
    string
  > = {
    chat: "Chat",
    balances: "Balances",
    swap: "Swap",
    streams: "Streams",
    stake: "Stake",
    pay: "Pay",
    settings: "Settings",
  };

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

      {error && (
        <div className="banner banner-error" role="alert">
          <strong>Error</strong>
          {error}
        </div>
      )}

      {signingProgress && (
        <div className="progress-card" role="status" aria-live="polite">
          <div className="spinner" aria-hidden="true" />
          <div>{signingProgress}</div>
        </div>
      )}

      {lastTx && (
        <div className="banner banner-ok" role="status">
          <strong>{lastTx.label} submitted</strong>
          Tx:{" "}
          <a
            href={`https://preprod.cardanoscan.io/transaction/${lastTx.txHash}`}
            target="_blank"
            rel="noreferrer"
          >
            {lastTx.txHash}
          </a>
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
          <h2>{extensionAuth ? "Unlock extension" : "Open Cetone"}</h2>
          <p className="wa-unlock-lead">
            {extensionAuth
              ? "Sign in with the same passkey you use on Cetone. This tab unlocks the Chrome Everyday extension."
              : "Everyday for spending. Protected for holdings. Secrets stay in memory."}
          </p>

          {extensionAuth ? (
            <div className="banner banner-warn" role="status">
              <strong>Cetone Everyday extension</strong>
              Complete passkey sign-in here so the extension receives your Everyday
              account. Keep this tab on localhost while the extension is installed.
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
                {!extensionAuth ? (
                  <button
                    className="btn btn-primary"
                    onClick={handleCreatePasskey}
                    disabled={busy !== null}
                  >
                    {busy ?? "Create with passkey"}
                  </button>
                ) : null}
                <button
                  className={`btn${extensionAuth ? " btn-primary" : ""}`}
                  onClick={handleUnlockPasskey}
                  disabled={busy !== null}
                >
                  {busy ??
                    (extensionAuth
                      ? "Sign in with passkey"
                      : "Sign in with passkey")}
                </button>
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
            <strong>Closing this tab wipes keys</strong>
            Everyday&apos;s 24 words alone cannot recover Protected.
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
                  {id === "streams" && allStreams.length > 0 ? (
                    <span className="wa-side-count">{allStreams.length}</span>
                  ) : null}
                </button>
              ))}
            </nav>
            <div className="wa-side-foot">
              <div className="wa-payout-card">
                <div>
                  <span>Everyday</span>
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
              <div className="wa-pane">
                <div className="wa-overview-grid">
                  <button type="button" className="wa-stat-card is-everyday" onClick={() => setWalletTab("balances")}>
                    <div className="wa-stat-head">
                      <span>Everyday</span>
                      <em>View</em>
                    </div>
                    <strong data-testid="everyday-balance">
                      {everydayLovelace !== null ? formatAda(everydayLovelace) : "—"}
                    </strong>
                    <p>Fees, staking, and apps</p>
                  </button>
                  <button type="button" className="wa-stat-card is-protected" onClick={() => setWalletTab("balances")}>
                    <div className="wa-stat-head">
                      <span>Protected</span>
                      <em>View</em>
                    </div>
                    <strong data-testid="protected-balance">
                      {protectedAddress
                        ? protectedBalance
                          ? formatAda(protectedBalance.totalLovelace)
                          : "—"
                        : "Setup"}
                    </strong>
                    <p>Long-term vault</p>
                  </button>
                  <div className="wa-stat-card wa-stat-hint">
                    <div className="wa-stat-head">
                      <span>Signing</span>
                    </div>
                    <strong>Confirm first</strong>
                    <p>Chat fills a card. Nothing auto-signs.</p>
                  </div>
                </div>
                <section className="wa-chat" aria-label="Intent chat">
            <div className="wa-chat-head">
              <div>
                <h3>Intent</h3>
              </div>
              <div className="wa-chat-from">
                <label htmlFor="cmd-send-from">From</label>
                <select
                  id="cmd-send-from"
                  className="text-input"
                  value={commandSendFrom}
                  onChange={(e) =>
                    setCommandSendFrom(e.target.value as BalanceChoice)
                  }
                >
                  <option value="protected" disabled={!protectedAddress}>
                    Protected{protectedAddress ? "" : " (setup needed)"}
                  </option>
                  <option value="everyday">Everyday</option>
                </select>
              </div>
            </div>

            <div className="wa-chat-log" ref={chatLogRef}>
              {chatLog.map((msg) => (
                <div
                  key={msg.id}
                  className={`wa-bubble is-${msg.role}`}
                >
                  {msg.text}
                </div>
              ))}
              {busy && (
                <div className="wa-bubble is-system">{busy}</div>
              )}
            </div>

            <div className="wa-chips">
              {[
                "balance",
                "move 5 ADA to protected",
                "send 2 ADA to $test",
                "swap 5 ADA for at least 10 CETUSD",
              ].map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="wa-chip"
                  onClick={() => setCommandInput(chip)}
                >
                  {chip}
                </button>
              ))}
            </div>

            <form className="wa-composer" onSubmit={handleRunCommand}>
              <input
                id="command-input"
                type="text"
                className="text-input"
                placeholder={
                  llmApiKey.trim()
                    ? "e.g. send 5 ADA to $alice"
                    : "e.g. send 5 ADA to $test"
                }
                aria-label="Message"
                value={commandInput}
                onChange={(e) => setCommandInput(e.target.value)}
                disabled={busy !== null || signingProgress !== null}
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy !== null || signingProgress !== null}
              >
                Send
              </button>
            </form>
          </section>
              </div>
            )}

            {walletTab === "balances" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Balances</h2>
                    <p>Send, receive, and set up Protected.</p>
                  </div>
                </div>
                <div className="grid-2">
            {/* Card 1: Everyday (not quantum-safe) */}
            <section className="card">
              <div className="balance-header">
                <h3>Everyday</h3>
                <span className="pill pill-warn">Ed25519</span>
              </div>
              <div className="balance-amount" data-testid="everyday-balance">
                {everydayLovelace !== null
                  ? formatAda(everydayLovelace)
                  : blockfrostKey
                    ? "Loading..."
                    : "— ADA"}
              </div>
              <p className="balance-sub">
                {everydayLovelace !== null
                  ? `${everydayUtxoCount} UTxO(s) · Fees, collateral, setup`
                  : "Connect Blockfrost to load"}
              </p>

              {formatNativeTokens(everydayAssets).length > 0 && (
                <>
                  <span className="field-label">Tokens</span>
                  <div className="token-list" data-testid="everyday-tokens">
                    {formatNativeTokens(everydayAssets).map((tok) => (
                      <span key={tok.unit} className="token-chip">
                        {tok.qty.toLocaleString()} {tok.name}
                        <span className="token-chip-policy">
                          {tok.policyId}
                        </span>
                      </span>
                    ))}
                  </div>
                </>
              )}

              <span className="field-label">Everyday Address</span>
              <div className="mono-value" data-testid="everyday-address">
                {session.everydayAddress}
              </div>

              <div className="actions">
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
                  disabled={!blockfrostKey || signingProgress !== null}
                  onClick={() => {
                    setRecipientInput("");
                    setAmountInput("");
                    setModal({ kind: "send", balance: "everyday" });
                  }}
                >
                  Send
                </button>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={
                    !blockfrostKey ||
                    !protectedAddress ||
                    signingProgress !== null
                  }
                  onClick={() => {
                    setAmountInput("");
                    setModal({ kind: "move-to-protected" });
                  }}
                >
                  Move to Protected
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

              <div className="divider" />
              <button
                className="btn btn-sm"
                onClick={() => setRevealEverydayPhrase((v) => !v)}
              >
                {revealEverydayPhrase
                  ? "Hide phrase"
                  : "Reveal phrase"}
              </button>
              {revealEverydayPhrase && (
                <>
                  <div className="word-grid" data-testid="everyday-mnemonic">
                    {session.accounts.everydayWords.map((word, idx) => (
                      <div key={idx} className="word-chip">
                        <span className="word-idx">{idx + 1}.</span>
                        {word}
                      </div>
                    ))}
                  </div>
                  <p className="small-note">
                    Everyday only. Not your Protected seed.
                  </p>
                </>
              )}
            </section>

            {/* Card 2: Protected */}
            <section className="card card-protected">
              <div className="balance-header">
                <h3>Protected</h3>
                <span className="pill pill-accent">SLH-DSA-SHA2-128s</span>
              </div>

              {!protectedAddress ? (
                <>
                  <div className="balance-amount">Not Set Up</div>
                  <p className="balance-sub">
                    One-time setup mints your Protected vault.
                  </p>

                  <label className="field-label" htmlFor="setup-initial-ada">
                    Initial Protected Deposit (ADA, stays yours)
                  </label>
                  <input
                    id="setup-initial-ada"
                    className="text-input"
                    value={setupInitialAda}
                    onChange={(e) => setSetupInitialAda(e.target.value)}
                    inputMode="decimal"
                  />

                  <div className="actions">
                    <button
                      className="btn btn-primary"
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

                  <div className="divider" />
                  <span className="field-label">
                    PQ Withdraw-0 Script Hash
                  </span>
                  <div className="mono-value" data-testid="pq-script-hash">
                    {session.accounts.pqScriptHash}
                  </div>
                  <span className="field-label">SLH-DSA Public Key</span>
                  <div className="mono-value" data-testid="pq-public-key">
                    {session.accounts.pqKeyPair.publicKeyHex}
                  </div>
                </>
              ) : (
                <>
                  <div className="balance-amount" data-testid="protected-balance">
                    {protectedBalance !== null
                      ? formatAda(protectedBalance.totalLovelace)
                      : "Loading..."}
                  </div>
                  <p className="balance-sub">
                    {protectedBalance
                      ? `Vault ${formatAda(protectedBalance.walletLovelace)} · Inbox ${formatAda(protectedBalance.ordinaryLovelace)}`
                      : "SLH-DSA vault"}
                  </p>

                  {protectedBalance &&
                    formatNativeTokens(protectedBalance.assets).length > 0 && (
                      <>
                        <span className="field-label">Tokens</span>
                        <div
                          className="token-list"
                          data-testid="protected-tokens"
                        >
                          {formatNativeTokens(protectedBalance.assets).map(
                            (tok) => (
                              <span key={tok.unit} className="token-chip">
                                {tok.qty.toLocaleString()} {tok.name}
                                <span className="token-chip-policy">
                                  {tok.policyId}
                                </span>
                              </span>
                            ),
                          )}
                        </div>
                      </>
                    )}

                  <span className="field-label">Protected Address</span>
                  <div className="mono-value" data-testid="protected-address">
                    {protectedAddress}
                  </div>

                  <div className="actions">
                    <button
                      className="btn btn-sm"
                      onClick={() =>
                        setModal({ kind: "receive", balance: "protected" })
                      }
                    >
                      Receive
                    </button>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={!blockfrostKey || signingProgress !== null}
                      onClick={() => {
                        setRecipientInput("");
                        setAmountInput("");
                        setModal({ kind: "send", balance: "protected" });
                      }}
                    >
                      Send
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={!blockfrostKey || signingProgress !== null}
                      onClick={() => {
                        setAmountInput("");
                        setModal({ kind: "move-to-everyday" });
                      }}
                    >
                      Move to Everyday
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

                  <div className="divider" />
                  <span className="field-label">PQ Withdraw-0 Script Hash</span>
                  <div className="mono-value" data-testid="pq-script-hash">
                    {session.accounts.pqScriptHash}
                  </div>
                  <span className="field-label">SLH-DSA Public Key</span>
                  <div className="mono-value" data-testid="pq-public-key">
                    {session.accounts.pqKeyPair.publicKeyHex}
                  </div>
                </>
              )}
            </section>
          </div>
              </div>
            )}

            {walletTab === "swap" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Swap</h2>
                    <p>Limit orders on Preprod.</p>
                  </div>
                </div>
                <section className="card" aria-label="Swap">
            <div className="balance-header">
              <div>
                <h3>Swap</h3>
                <p className="small-note" style={{ marginTop: 2 }}>
                  On-chain limit order. Demo rate: 1 ADA = 2 CETUSD.
                </p>
              </div>
              <span className="pill">Demo rate: 1 ADA = 2 CETUSD</span>
            </div>

            <form onSubmit={handlePrepareSwapOrder}>
              <div className="swap-grid">
                <div>
                  <label className="field-label" htmlFor="swap-from">
                    From Balance
                  </label>
                  <select
                    id="swap-from"
                    className="text-input"
                    value={swapFrom}
                    onChange={(e) =>
                      setSwapFrom(e.target.value as BalanceChoice)
                    }
                  >
                    <option value="protected" disabled={!protectedAddress}>
                      Protected{protectedAddress ? "" : " (not set up)"}
                    </option>
                    <option value="everyday">Everyday</option>
                  </select>
                </div>

                <div>
                  <label className="field-label" htmlFor="swap-offer-ada">
                    Offer (ADA)
                  </label>
                  <input
                    id="swap-offer-ada"
                    className="text-input"
                    inputMode="decimal"
                    value={swapOfferAda}
                    onChange={(e) => setSwapOfferAda(e.target.value)}
                    placeholder="5"
                  />
                </div>

                <div>
                  <label className="field-label" htmlFor="swap-min-received">
                    Minimum Received
                  </label>
                  <input
                    id="swap-min-received"
                    className="text-input"
                    inputMode="numeric"
                    value={swapMinReceived}
                    onChange={(e) => setSwapMinReceived(e.target.value)}
                    placeholder="10"
                  />
                </div>

                <div>
                  <label className="field-label" htmlFor="swap-expiry">
                    Expiry (minutes)
                  </label>
                  <input
                    id="swap-expiry"
                    className="text-input"
                    inputMode="numeric"
                    value={swapExpiryMins}
                    onChange={(e) => setSwapExpiryMins(e.target.value)}
                    placeholder="30"
                  />
                </div>
              </div>

              <div className="swap-grid" style={{ marginTop: 4 }}>
                <div>
                  <label className="field-label" htmlFor="swap-policy">
                    Wanted Token Policy ID (56 hex chars)
                  </label>
                  <input
                    id="swap-policy"
                    className="text-input mono-input"
                    value={swapPolicyId}
                    onChange={(e) => setSwapPolicyId(e.target.value)}
                    placeholder="56-char hex policy ID"
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="swap-asset-name">
                    Wanted Token Name
                  </label>
                  <input
                    id="swap-asset-name"
                    className="text-input"
                    value={swapAssetName}
                    onChange={(e) => setSwapAssetName(e.target.value)}
                    placeholder="CETUSD"
                  />
                </div>
              </div>

              <div className="actions">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={
                    !blockfrostKey || busy !== null || signingProgress !== null
                  }
                >
                  {busy ?? "Review Swap Order"}
                </button>
              </div>
            </form>

            <div className="divider" />
            <h4>Orders</h4>
            {Object.values(trackedOrders).length === 0 ? (
              <p className="small-note">
                No orders yet. Create a swap order above and run{" "}
                <code>just solver</code> to fill it with CETUSD.
              </p>
            ) : (
              Object.values(trackedOrders).map((ord) => {
                const tokenLabel = hexToAsciiLabel(ord.wantedNameHex);
                const statusClass =
                  ord.status === "open"
                    ? "pill-accent"
                    : ord.status === "filled"
                      ? "pill-ok"
                      : "pill-muted";
                return (
                  <div key={ord.ref} className="order-row">
                    <div>
                      <strong>
                        {formatAda(ord.offeredLovelace)} → ≥{" "}
                        {ord.minAmount.toLocaleString()} {tokenLabel}
                      </strong>
                      <div className="small-note" style={{ marginTop: 2 }}>
                        Source:{" "}
                        {ord.from === "protected"
                          ? "Protected (PQ)"
                          : "Everyday"}{" "}
                        · Expires: {new Date(ord.deadline).toLocaleTimeString()} ·{" "}
                        <a
                          href={`https://preprod.cardanoscan.io/transaction/${ord.txHash}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {ord.txHash.slice(0, 12)}…
                        </a>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className={`pill ${statusClass}`}>
                        {ord.status.charAt(0).toUpperCase() + ord.status.slice(1)}
                      </span>
                      {ord.status === "open" && ord.openOrder && (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={busy !== null || signingProgress !== null}
                          onClick={() => handlePrepareCancelOrder(ord)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </section>
              </div>
            )}

            {walletTab === "streams" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Streams</h2>
                    <p>Vesting and payroll.</p>
                  </div>
                </div>
                <section className="card" aria-label="Streams">
              <div className="balance-header">
                <div>
                  <h3>Create stream</h3>
                  <p className="small-note" style={{ marginTop: 2 }}>
                    Linear vesting. Claim or reclaim when ready.
                  </p>
                </div>
              </div>

              <form onSubmit={handlePrepareCreateStream}>
                <div className="swap-grid">
                  <div>
                    <label className="field-label" htmlFor="stream-from">
                      From Balance
                    </label>
                    <select
                      id="stream-from"
                      className="text-input"
                      value={streamFrom}
                      onChange={(e) =>
                        setStreamFrom(e.target.value as BalanceChoice)
                      }
                    >
                      <option value="everyday">Everyday (not quantum-safe)</option>
                      <option value="protected" disabled={!protectedAddress}>
                        Protected{protectedAddress ? "" : " (not set up)"}
                      </option>
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="stream-recipient">
                      Beneficiary (addr_test1…, $handle, or "protected")
                    </label>
                    <input
                      id="stream-recipient"
                      className="text-input mono-input"
                      value={streamRecipient}
                      onChange={(e) => setStreamRecipient(e.target.value)}
                      placeholder="addr_test1... or protected"
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="stream-amount">
                      Total Amount (ADA)
                    </label>
                    <input
                      id="stream-amount"
                      className="text-input"
                      inputMode="decimal"
                      value={streamAmountAda}
                      onChange={(e) => setStreamAmountAda(e.target.value)}
                      placeholder="10"
                    />
                  </div>
                </div>

                <div className="swap-grid" style={{ marginTop: 4 }}>
                  <div>
                    <label className="field-label" htmlFor="stream-start">
                      Start Time (UTC)
                    </label>
                    <input
                      id="stream-start"
                      type="datetime-local"
                      className="text-input"
                      value={streamStart}
                      onChange={(e) => setStreamStart(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="stream-end">
                      End Time (UTC)
                    </label>
                    <input
                      id="stream-end"
                      type="datetime-local"
                      className="text-input"
                      value={streamEnd}
                      onChange={(e) => setStreamEnd(e.target.value)}
                    />
                  </div>
                </div>

                <div className="actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={
                      !blockfrostKey || busy !== null || signingProgress !== null
                    }
                  >
                    {busy ?? "Review Stream"}
                  </button>
                </div>
              </form>

              <div className="divider" />
              <h4>Payroll</h4>
              <p className="small-note" style={{ marginTop: 2 }}>
                Rows: <code>address, amountADA, startISO, endISO</code>
              </p>
              <textarea
                className="code-input"
                placeholder="addr_test1..., 50, 2026-12-12T00:00Z, 2027-03-12T00:00Z"
                value={payrollInput}
                onChange={(e) => setPayrollInput(e.target.value)}
                style={{ marginTop: 8 }}
              />
              <div className="actions">
                <button
                  type="button"
                  className="btn"
                  onClick={handleReviewPayroll}
                >
                  Review Payroll Rows
                </button>
              </div>
              {payrollRows.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <p className="small-note">
                    <strong>{payrollRows.length} stream(s)</strong> · Total:{" "}
                    <strong>
                      {formatAda(
                        payrollRows.reduce((acc, r) => acc + r.lovelace, 0n),
                      )}
                    </strong>
                  </p>
                  {payrollRows.map((row, idx) => (
                    <div key={idx} className="order-row">
                      <div>
                        <strong>
                          #{idx + 1}: {formatAda(row.lovelace)} →{" "}
                          {row.address.slice(0, 18)}…
                        </strong>
                        <div className="small-note" style={{ marginTop: 2 }}>
                          {new Date(row.startMs).toLocaleString()} →{" "}
                          {new Date(row.endMs).toLocaleString()}
                        </div>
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
                        Create Stream #{idx + 1}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {(() => {
                const myHashes = new Set<string>([
                  deserializeAddress(session.everydayAddress).pubKeyHash,
                  session.accounts.pqScriptHash,
                ]);
                const nowMs = Date.now();
                const payingMe = allStreams.filter((s) =>
                  myHashes.has(s.datum.beneficiary.hash),
                );
                const iPay = allStreams.filter((s) =>
                  myHashes.has(s.datum.locker.hash),
                );

                return (
                  <>
                    <div className="divider" />
                    <h4>Streams Paying Me ({payingMe.length})</h4>
                    {payingMe.length === 0 ? (
                      <p className="small-note">None yet.</p>
                    ) : (
                      payingMe.map((s) => {
                        const ref = `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`;
                        const { claimableLovelace, isFullyVested } =
                          computeStreamClaimable(s, nowMs);
                        const totalAda =
                          s.datum.vesting.find((a) => a.policyId === "")
                            ?.total ?? 0n;
                        return (
                          <div key={ref} className="order-row">
                            <div>
                              <strong>
                                Total: {formatAda(totalAda)} · Claimable:{" "}
                                {formatAda(claimableLovelace)}
                              </strong>
                              <div className="small-note" style={{ marginTop: 2 }}>
                                Beneficiary:{" "}
                                {s.datum.beneficiary.kind === "script"
                                  ? "Protected (PQ)"
                                  : "Everyday"}{" "}
                                · {new Date(s.datum.startTime).toLocaleDateString()} →{" "}
                                {new Date(s.datum.endTime).toLocaleDateString()}
                                {isFullyVested ? " · Fully Vested" : ""}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={
                                claimableLovelace <= 0n ||
                                busy !== null ||
                                signingProgress !== null
                              }
                              onClick={() => handlePrepareClaimStream(s)}
                            >
                              Claim
                            </button>
                          </div>
                        );
                      })
                    )}

                    <div className="divider" />
                    <h4>Streams I Pay ({iPay.length})</h4>
                    {iPay.length === 0 ? (
                      <p className="small-note">None yet.</p>
                    ) : (
                      iPay.map((s) => {
                        const ref = `${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`;
                        const totalAda =
                          s.datum.vesting.find((a) => a.policyId === "")
                            ?.total ?? 0n;
                        const canReclaim = nowMs > s.datum.recoveryTime;
                        return (
                          <div key={ref} className="order-row">
                            <div>
                              <strong>{formatAda(totalAda)}</strong>
                              <div className="small-note" style={{ marginTop: 2 }}>
                                To: {s.datum.beneficiary.kind} (
                                {s.datum.beneficiary.hash.slice(0, 12)}…) ·{" "}
                                {new Date(s.datum.startTime).toLocaleDateString()} →{" "}
                                {new Date(s.datum.endTime).toLocaleDateString()} ·
                                Recovery:{" "}
                                {new Date(
                                  s.datum.recoveryTime,
                                ).toLocaleDateString()}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={
                                !canReclaim ||
                                busy !== null ||
                                signingProgress !== null
                              }
                              onClick={() => handlePrepareReclaimStream(s)}
                            >
                              {canReclaim ? "Reclaim" : "Locked"}
                            </button>
                          </div>
                        );
                      })
                    )}
                  </>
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
                    <p>Delegate Everyday ADA.</p>
                  </div>
                </div>
                <section className="card" aria-label="Everyday Staking">
              <div className="balance-header">
                <div>
                  <h3>Everyday staking</h3>
                  <p className="small-note" style={{ marginTop: 2 }}>
                    Everyday only. Protected untouched.
                  </p>
                </div>
                <button
                  className="btn btn-sm"
                  disabled={!blockfrostKey || stakeRefreshing}
                  onClick={() => void refreshEverydayStakeInfo()}
                >
                  {stakeRefreshing ? "Refreshing..." : "Refresh Staking"}
                </button>
              </div>

              <div className="kv-list" style={{ marginTop: 12 }}>
                <div className="kv-row">
                  <span className="field-label">Everyday Stake Address</span>
                  <span className="mono-value">
                    {stakeInfo?.rewardAddress ?? "Connect Blockfrost to load"}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="field-label">Current Delegation</span>
                  <strong>
                    {stakeInfo?.poolId
                      ? (() => {
                          const known = PREPROD_STAKE_POOLS.find(
                            (p) => p.poolId === stakeInfo.poolId,
                          );
                          return known
                            ? `[${known.ticker}] ${known.name} (${stakeInfo.poolId.slice(0, 14)}...)`
                            : stakeInfo.poolId;
                        })()
                      : stakeInfo?.registered
                        ? "Registered (not delegated)"
                        : "Not staked yet (first delegation includes refundable 2 ADA deposit)"}
                  </strong>
                </div>
                <div className="kv-row">
                  <span className="field-label">Withdrawable Rewards</span>
                  <strong>
                    {stakeInfo
                      ? `${formatAda(stakeInfo.withdrawableLovelace)} ADA`
                      : "—"}
                  </strong>
                </div>
              </div>

              <div className="divider" />

              <div style={{ display: "grid", gap: 10 }}>
                <div>
                  <label className="field-label" htmlFor="stake-pool-select">
                    Choose a Preprod Stake Pool
                  </label>
                  <select
                    id="stake-pool-select"
                    className="text-input"
                    value={selectedPoolId}
                    onChange={(e) => setSelectedPoolId(e.target.value)}
                  >
                    {PREPROD_STAKE_POOLS.map((p) => (
                      <option key={p.poolId} value={p.poolId}>
                        [{p.ticker}] {p.name} — {p.poolId.slice(0, 16)}...
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="field-label" htmlFor="stake-pool-custom">
                    Or Paste Any Preprod Pool ID (overrides dropdown)
                  </label>
                  <input
                    id="stake-pool-custom"
                    className="text-input"
                    value={customPoolInput}
                    onChange={(e) => setCustomPoolInput(e.target.value)}
                    placeholder="pool1..."
                  />
                </div>

                <div className="actions-row">
                  <button
                    className="btn btn-primary"
                    disabled={!blockfrostKey || busy !== null || signingProgress !== null}
                    onClick={() =>
                      void handlePrepareDelegate(
                        customPoolInput.trim() || selectedPoolId,
                      )
                    }
                  >
                    Delegate Everyday ADA
                  </button>
                  <button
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
                    Withdraw Rewards
                  </button>
                </div>
              </div>
            </section>
              </div>
            )}

            {walletTab === "pay" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Pay</h2>
                    <p>CIP-20 payment requests.</p>
                  </div>
                </div>
                {/* ---------------- INCOMING PAYMENT REQUEST CARD ---------------- */}
          {incomingPayReq && (
            <section className="card" aria-label="Incoming Payment Request">
              <div className="balance-header">
                <div>
                  <h3>Payment Request</h3>
                  <p className="small-note" style={{ marginTop: 2 }}>
                    Payment includes CIP-20 metadata (label 674) with reference{" "}
                    <code>{incomingPayReq.ref.slice(0, 12)}...</code>
                  </p>
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => setIncomingPayReq(null)}
                >
                  Dismiss
                </button>
              </div>
              <div className="kv-list" style={{ marginTop: 10 }}>
                <div className="kv-row">
                  <span className="field-label">Recipient</span>
                  <span className="mono-value">{incomingPayReq.recipient}</span>
                </div>
                <div className="kv-row">
                  <span className="field-label">Amount</span>
                  <strong>
                    {incomingPayReq.asset === "lovelace"
                      ? `${formatAda(BigInt(incomingPayReq.amount))} ADA`
                      : `${incomingPayReq.amount} (${incomingPayReq.asset.slice(0, 16)}...)`}
                  </strong>
                </div>
                {incomingPayReq.note && (
                  <div className="kv-row">
                    <span className="field-label">Note</span>
                    <span>{incomingPayReq.note}</span>
                  </div>
                )}
              </div>
              <div className="actions-row" style={{ marginTop: 12 }}>
                <button
                  className="btn btn-primary"
                  disabled={!blockfrostKey || !protectedAddress || signingProgress !== null}
                  onClick={() => void handlePayIncomingRequest("protected")}
                >
                  Pay from Protected
                </button>
                <button
                  className="btn"
                  disabled={!blockfrostKey || signingProgress !== null}
                  onClick={() => void handlePayIncomingRequest("everyday")}
                >
                  Pay from Everyday
                </button>
              </div>
            </section>
          )}

          {/* ---------------- CREATED PAYMENT REQUESTS LIST ---------------- */}
          {createdRequests.length > 0 && (
            <section className="card" aria-label="Payment Requests">
              <div className="balance-header">
                <div>
                  <h3>Payment Requests</h3>
                  <p className="small-note" style={{ marginTop: 2 }}>
                    Watches for matching CIP-20 payments.
                  </p>
                </div>
              </div>
              <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                {createdRequests.map((item) => (
                  <div
                    key={item.req.ref}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 10,
                      padding: "8px 10px",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        {item.req.asset === "lovelace"
                          ? `${formatAda(BigInt(item.req.amount))} ADA`
                          : `${item.req.amount} token`}{" "}
                        → {item.target === "protected" ? "Protected" : "Everyday"}
                        {item.req.note ? ` · ${item.req.note}` : ""}
                      </div>
                      <div className="small-note mono-value">
                        ref: {item.req.ref.slice(0, 16)}...
                      </div>
                    </div>
                    <div className="actions-row">
                      <span
                        className="pill"
                        style={{
                          background:
                            item.status.status === "paid"
                              ? "rgba(34,197,94,0.18)"
                              : undefined,
                        }}
                      >
                        {item.status.status === "paid" ? "Paid" : "Pending"}
                      </span>
                      <button
                        className="btn btn-sm"
                        onClick={() => void navigator.clipboard.writeText(item.url)}
                      >
                        Copy Link
                      </button>
                      {item.status.status !== "paid" && (
                        <button
                          className="btn btn-sm"
                          disabled={!blockfrostKey || busy !== null}
                          onClick={() => void handleCheckPaymentRequest(item.req.ref)}
                        >
                          Check Status
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* ---------------- CREATE PAYMENT REQUEST MODAL ---------------- */}
          {requestModalOpen && (
            <div className="modal-backdrop" role="dialog" aria-modal="true">
              <div className="modal-card">
                <div className="balance-header">
                  <h3>
                    Request to{" "}
                    {requestModalOpen.target === "protected" ? "Protected" : "Everyday"}
                  </h3>
                  <button
                    className="btn btn-sm"
                    onClick={() => setRequestModalOpen(null)}
                  >
                    Close
                  </button>
                </div>
                <form onSubmit={handleCreatePaymentRequest} style={{ display: "grid", gap: 10, marginTop: 10 }}>
                  <div>
                    <label className="field-label" htmlFor="req-amount">
                      Amount ({reqAssetInput === "lovelace" ? "ADA" : "Token units"})
                    </label>
                    <input
                      id="req-amount"
                      className="text-input"
                      value={reqAmountInput}
                      onChange={(e) => setReqAmountInput(e.target.value)}
                      placeholder="50"
                      required
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="req-asset">
                      Asset (<code>lovelace</code> or policy+name hex)
                    </label>
                    <input
                      id="req-asset"
                      className="text-input"
                      value={reqAssetInput}
                      onChange={(e) => setReqAssetInput(e.target.value)}
                      placeholder="lovelace"
                    />
                  </div>
                  <div>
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
                  </div>
                  <button className="btn btn-primary" type="submit">
                    Generate Payment Link & QR
                  </button>
                </form>

                {activeRequestLink && (
                  <div style={{ marginTop: 14, textAlign: "center" }}>
                    <img
                      src={activeRequestLink.qrDataUrl}
                      alt="Payment request QR code"
                      style={{
                        width: 180,
                        height: 180,
                        borderRadius: 8,
                        background: "#fff",
                        padding: 6,
                      }}
                    />
                    <div
                      className="mono-value"
                      style={{
                        marginTop: 8,
                        wordBreak: "break-all",
                        fontSize: 11,
                        textAlign: "left",
                      }}
                    >
                      {activeRequestLink.url}
                    </div>
                    <div className="actions-row" style={{ marginTop: 8, justifyContent: "center" }}>
                      <button
                        className="btn btn-sm btn-primary"
                        onClick={() =>
                          void navigator.clipboard.writeText(activeRequestLink.url)
                        }
                      >
                        Copy Payment Link
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
                {!incomingPayReq && createdRequests.length === 0 && !requestModalOpen ? (
                  <section className="card">
                    <p className="small-note" style={{ marginTop: 0 }}>
                      Create a request or open a pay link.
                    </p>
                    <div className="actions">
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
                        New request
                      </button>
                    </div>
                  </section>
                ) : null}
              </div>
            )}

            {walletTab === "settings" && (
              <div className="wa-pane">
                <div className="wa-pane-head">
                  <div>
                    <h2>Settings</h2>
                    <p>Network, LLM, and backup.</p>
                  </div>
                </div>
                <section className="card">
                  <h3>Blockfrost</h3>
                  <div className="inline-row">
                    <input
                      type="password"
                      className="text-input mono-input"
                      placeholder="preprod…"
                      aria-label="Blockfrost Preprod API Key"
                      value={blockfrostInput}
                      onChange={(e) => setBlockfrostInput(e.target.value)}
                    />
                    <button type="button" className="btn btn-primary" onClick={handleSaveBlockfrostKey}>
                      Connect
                    </button>
                  </div>
                </section>
                <section className="card">
                  <h3>LLM</h3>
                  <p className="small-note" style={{ marginTop: 0 }}>
                    Optional plain-English intents. Never auto-signs.
                  </p>
                  <div className="swap-grid">
                    <div>
                      <label className="field-label" htmlFor="llm-api-key">API key</label>
                      <input id="llm-api-key" type="password" className="text-input mono-input" placeholder="sk-…" value={llmApiKey} onChange={(e) => setLlmApiKey(e.target.value)} />
                    </div>
                    <div>
                      <label className="field-label" htmlFor="llm-model">Model</label>
                      <input id="llm-model" className="text-input mono-input" value={llmModel} onChange={(e) => setLlmModel(e.target.value)} />
                    </div>
                    <div>
                      <label className="field-label" htmlFor="llm-base-url">Base URL</label>
                      <input id="llm-base-url" className="text-input mono-input" value={llmBaseUrl} onChange={(e) => setLlmBaseUrl(e.target.value)} />
                    </div>
                  </div>
                </section>
                <section className="card">
                  <h3>Backup</h3>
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
                    <button type="button" className="btn btn-danger" onClick={handleLockAndWipe}>
                      Lock &amp; wipe
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* ---- MODAL / CONFIRMATION CARD AREA ---- */}
          {modal?.kind === "receive" && (
            <section className="card">
              <h3>
                Receive to{" "}
                {modal.balance === "everyday"
                  ? "Everyday (not quantum-safe)"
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
          )}

          {(modal?.kind === "send" ||
            modal?.kind === "move-to-protected" ||
            modal?.kind === "move-to-everyday") && (
            <section className="card">
              <h3>
                {modal.kind === "move-to-protected"
                  ? "Move to Protected"
                  : modal.kind === "move-to-everyday"
                    ? "Move to Everyday"
                    : modal.balance === "everyday"
                      ? "Send from Everyday"
                      : "Send from Protected"}
              </h3>
              <p className="subtitle">
                {modal.kind === "move-to-protected"
                  ? "Move ADA into Protected."
                  : modal.kind === "move-to-everyday"
                    ? "Move ADA back to Everyday."
                    : "Review before signing."}
              </p>

              {modal.kind === "send" && (
                <>
                  <label className="field-label" htmlFor="send-recipient">
                    Recipient Address (Preprod) or $handle
                  </label>
                  <input
                    id="send-recipient"
                    className="text-input mono-input"
                    placeholder="addr_test1... or $test"
                    value={recipientInput}
                    onChange={(e) => setRecipientInput(e.target.value)}
                  />
                </>
              )}

              {(() => {
                const sourceTokens =
                  modal.kind === "move-to-protected" ||
                  (modal.kind === "send" && modal.balance === "everyday")
                    ? formatNativeTokens(everydayAssets)
                    : formatNativeTokens(protectedBalance?.assets ?? []).filter(
                        (t) => t.name !== "CETONE",
                      );
                return (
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
                          {tok.name} (avail: {tok.qty.toLocaleString()} ·{" "}
                          {tok.policyId.slice(0, 10)}…)
                        </option>
                      ))}
                    </select>
                  </>
                );
              })()}

              {selectedAssetUnit === "lovelace" ? (
                <>
                  <label className="field-label" htmlFor="send-amount">
                    Amount (ADA)
                  </label>
                  <input
                    id="send-amount"
                    className="text-input"
                    placeholder="5"
                    inputMode="decimal"
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                  />
                </>
              ) : (
                <>
                  <label className="field-label" htmlFor="send-token-qty">
                    Token Amount
                  </label>
                  <input
                    id="send-token-qty"
                    className="text-input"
                    placeholder="10"
                    inputMode="numeric"
                    value={tokenQtyInput}
                    onChange={(e) => setTokenQtyInput(e.target.value)}
                  />
                  <p className="small-note">
                    Includes <strong>2.000000 ADA</strong> minimum UTxO ADA carried with the token output.
                  </p>
                </>
              )}

              <div className="actions">
                <button
                  className="btn btn-primary"
                  onClick={handlePrepareTransfer}
                  disabled={busy !== null || signingProgress !== null}
                >
                  {busy ?? "Review Transaction"}
                </button>
                <button
                  className="btn"
                  onClick={() => setModal(null)}
                  disabled={busy !== null}
                >
                  Cancel
                </button>
              </div>
            </section>
          )}

          {/* Confirmation Card BEFORE EVERY transfer signature */}
          {modal?.kind === "confirm-transfer" && (
            <section className="card card-protected" role="region" aria-label="Confirm Transaction">
              <h3>Confirm {modal.prepared.actionLabel}</h3>
              <p className="subtitle">
                {modal.prepared.kind === "protected"
                  ? "SLH-DSA sign · Everyday pays the fee."
                  : "Everyday Ed25519 sign."}
              </p>

              <table className="confirm-table">
                <tbody>
                  <tr>
                    <th>Balance</th>
                    <td>
                      <span
                        className={`pill ${
                          modal.prepared.kind === "protected"
                            ? "pill-accent"
                            : "pill-warn"
                        }`}
                      >
                        {modal.prepared.balanceLabel}
                      </span>
                    </td>
                  </tr>
                  <tr>
                    <th>Recipient</th>
                    <td className="mono" data-testid="confirm-recipient">
                      {modal.resolvedHandle && (
                        <div style={{ marginBottom: 6 }}>
                          <span className="pill pill-accent">
                            Resolved {modal.resolvedHandle} on Preprod
                          </span>
                        </div>
                      )}
                      {modal.prepared.recipient}
                    </td>
                  </tr>
                  {modal.prepared.extraAssets &&
                    modal.prepared.extraAssets.length > 0 && (
                      <tr>
                        <th>Token(s)</th>
                        <td>
                          {formatNativeTokens(modal.prepared.extraAssets).map(
                            (tok) => (
                              <div key={tok.unit}>
                                {tok.qty.toLocaleString()} {tok.name}{" "}
                                <span className="small-note mono">
                                  ({tok.policyId})
                                </span>
                              </div>
                            ),
                          )}
                        </td>
                      </tr>
                    )}
                  <tr>
                    <th>
                      {modal.prepared.extraAssets &&
                      modal.prepared.extraAssets.length > 0
                        ? "Min ADA with Token Output"
                        : "Amount"}
                    </th>
                    <td>{formatAda(modal.prepared.amountLovelace)}</td>
                  </tr>
                  <tr>
                    <th>Exact Network Fee</th>
                    <td>
                      {formatAda(modal.prepared.feeLovelace)}{" "}
                      <span className="small-note">
                        ({modal.prepared.feeLovelace.toLocaleString()} lovelace ·{" "}
                        {modal.prepared.sizeBytes.toLocaleString()} bytes)
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>

              <div className="actions">
                <button
                  className="btn btn-primary"
                  onClick={() =>
                    handleConfirmAndSignTransfer(
                      modal.prepared,
                      modal.orderAction,
                    )
                  }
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
          )}

          {/* One-time "Set up Protected" Confirmation Card (exact fees & deposits FIRST) */}
          {modal?.kind === "confirm-setup" && (
            <section className="card card-protected" role="region" aria-label="Confirm Protected Setup">
              <h3>Set up Protected: exact fees and deposits</h3>
              <p className="subtitle">
                One-time setup requires{" "}
                {modal.prepared.alreadyRegistered
                  ? "1 transaction (PQ credential already registered)"
                  : "2 transactions (Cardano Conway requires stake registration before withdraw-0)"}
                , funded by your Everyday balance.
              </p>

              <table className="confirm-table">
                <tbody>
                  <tr>
                    <th>From Balance</th>
                    <td>
                      <span className="pill pill-warn">
                        Everyday (not quantum-safe)
                      </span>
                    </td>
                  </tr>
                  {!modal.prepared.alreadyRegistered ? (
                    <>
                      <tr>
                        <th>Tx 1: Register PQ Credential — Fee</th>
                        <td>{formatAda(modal.prepared.registerFeeLovelace)}</td>
                      </tr>
                      <tr>
                        <th>Tx 1: Refundable Stake Deposit</th>
                        <td>{formatAda(modal.prepared.stakeDepositLovelace)}</td>
                      </tr>
                    </>
                  ) : (
                    <tr>
                      <th>Tx 1: PQ Credential Registration</th>
                      <td>Already registered on Preprod (skipped)</td>
                    </tr>
                  )}
                  <tr>
                    <th>Tx 2: Mint Protected Wallet — Fee</th>
                    <td>{formatAda(modal.prepared.mintFeeLovelace)}</td>
                  </tr>
                  <tr>
                    <th>Tx 2: Initial Protected Deposit (yours)</th>
                    <td>
                      {formatAda(modal.prepared.initialProtectedLovelace)}
                    </td>
                  </tr>
                  <tr>
                    <th>Total Network Fees</th>
                    <td>
                      {formatAda(modal.prepared.totalNetworkFeesLovelace)}
                    </td>
                  </tr>
                  <tr>
                    <th>Total Refundable Deposits</th>
                    <td>{formatAda(modal.prepared.totalDepositsLovelace)}</td>
                  </tr>
                  <tr className="total-row">
                    <th>Total Needed from Everyday</th>
                    <td>
                      {formatAda(modal.prepared.totalRequiredEverydayLovelace)}
                    </td>
                  </tr>
                </tbody>
              </table>

              <div className="actions">
                <button
                  className="btn btn-primary"
                  onClick={() => handleExecuteSetup(modal.prepared)}
                  disabled={signingProgress !== null}
                >
                  Confirm &amp; Sign Setup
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
                    <strong>Everyday</strong>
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
                        {formatAda(pendingStakeAction.withdrawableLovelace)} ADA
                      </strong>
                    </div>
                  )}
                  <div className="kv-row">
                    <span className="field-label">Stake Key Deposit (refundable)</span>
                    <strong>
                      {formatAda(pendingStakeAction.depositLovelace)} ADA
                    </strong>
                  </div>
                  <div className="kv-row">
                    <span className="field-label">Network Fee</span>
                    <strong>
                      {formatAda(pendingStakeAction.feeLovelace)} ADA ({pendingStakeAction.sizeBytes} B)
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
