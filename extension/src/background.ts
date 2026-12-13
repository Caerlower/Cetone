/**
 * Cetone Everyday CIP-30 Background Service Worker (Manifest V3).
 *
 * Auth modes (same derivation as the Cetone web app):
 *  - passkey-prf: WebAuthn PRF + account derivation run in the popup (or Cetone
 *    website tab). This worker only holds Everyday words in memory for CIP-30.
 *  - password-vault: CTN1 recovery → encrypted mnemonic at rest.
 *
 * Keys NEVER reach web pages. CIP-30 needs popup approval for connect/sign.
 */

import {
  BlockfrostProvider,
  MeshTxBuilder,
  MeshWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  toAddress,
  Transaction,
  toTxUnspentOutput,
  toValue,
} from "@meshsdk/core-cst";
import {
  decryptSecretAtRest,
  type EncryptedVault,
  encryptSecretAtRest,
} from "./crypto.js";
import {
  CetoneProtocol,
  DEX_ADA_UNIT,
  formatDexAmount,
  listDexTokens,
  prepareDexSwap,
  quoteSwap,
  type PqKeyPair,
  type SeedUtxo,
} from "cetone-off-chain";

declare const __CETONE_BF_KEY__: string;

const STORAGE_VAULT = "cetone_vault_v1";
const STORAGE_ADDR = "cetone_everyday_addr_v1";
const STORAGE_ORIGINS = "cetone_approved_origins_v1";
const STORAGE_BF_KEY = "cetone_blockfrost_key_v1";
const STORAGE_MODE = "cetone_auth_mode_v1";
const STORAGE_CRED = "cetone_passkey_cred_v1";
const STORAGE_WEB_ORIGIN = "cetone_web_origin_v1";
const STORAGE_PQ_PUB = "cetone_pq_pub_v1";
const STORAGE_ACTIVITY = "cetone_activity_v1";

type ActivityLogItem = {
  id: string;
  at: number;
  title: string;
  amount?: string;
  txHash: string;
  kind: "send" | "swap" | "deposit" | "receive" | "setup" | "other";
};
const SESSION_WORDS = "cetone_session_words_v1";
const SESSION_ADDR = "cetone_session_addr_v1";
const SESSION_PQ = "cetone_session_pq_v1";
const SESSION_SEED = "cetone_session_seed_v1";
const LOCAL_WEB_ORIGIN = "http://localhost:4200";
const PUBLIC_WEB_ORIGIN = "https://cetone-wallet.vercel.app";
/** New installs default to the hosted wallet. Localhost is a Settings choice. */
const DEFAULT_WEB_ORIGIN = PUBLIC_WEB_ORIGIN;
const BAKED_BF_KEY =
  typeof __CETONE_BF_KEY__ === "string" ? __CETONE_BF_KEY__.trim() : "";

type AuthMode = "passkey-prf" | "password-vault";

type VaultPayloadV2 = {
  v: 2;
  mnemonic: string;
  pqPublicKeyHex: string;
  pqSecretKeyHex: string;
};

/** Origins allowed to push a website-passkey session into the extension. */
function isTrustedWebOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return true;
    if (u.hostname === new URL(PUBLIC_WEB_ORIGIN).hostname) return true;
    return false;
  } catch {
    return false;
  }
}

function notifySessionUpdated(): void {
  cachedWallet = null;
  void chrome.runtime
    .sendMessage({ type: "SESSION_UPDATED" })
    .catch(() => undefined);
}

async function verifyEverydayAddress(
  words: string[],
  address: string,
): Promise<void> {
  const wallet = new MeshWallet({
    networkId: 0,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const derived = await wallet.getChangeAddress();
  if (derived !== address) {
    throw new Error(
      "Website and extension addresses do not match. Use the same passkey on both.",
    );
  }
}

async function applySession(opts: {
  words: string[];
  address: string;
  credentialId?: string;
  authMode: AuthMode;
  pqPublicKeyHex?: string;
  pqSecretKeyHex?: string;
  seedUtxo?: SeedUtxo | null;
}): Promise<void> {
  unlockedWords = opts.words;
  unlockedAddress = opts.address;
  if (opts.pqPublicKeyHex) {
    unlockedPq = {
      publicKeyHex: opts.pqPublicKeyHex,
      secretKeyHex: opts.pqSecretKeyHex ?? "",
    };
  }
  if (opts.seedUtxo) unlockedSeed = opts.seedUtxo;
  // Survive MV3 service-worker restarts without re-deriving.
  const sessionPayload: Record<string, unknown> = {
    [SESSION_WORDS]: opts.words,
    [SESSION_ADDR]: opts.address,
  };
  if (unlockedPq) sessionPayload[SESSION_PQ] = unlockedPq;
  if (unlockedSeed) sessionPayload[SESSION_SEED] = unlockedSeed;
  await chrome.storage.session.set(sessionPayload);
  if (opts.pqPublicKeyHex) {
    await setStorage({ [STORAGE_PQ_PUB]: opts.pqPublicKeyHex });
  }
  notifySessionUpdated();
}

async function clearSession(): Promise<void> {
  unlockedWords = null;
  unlockedAddress = null;
  unlockedPq = null;
  unlockedSeed = null;
  cachedWallet = null;
  await chrome.storage.session.remove([
    SESSION_WORDS,
    SESSION_ADDR,
    SESSION_PQ,
    SESSION_SEED,
  ]);
  notifySessionUpdated();
}

async function restoreSessionFromMemory(): Promise<void> {
  if (unlockedWords) return;
  const res = await chrome.storage.session.get([
    SESSION_WORDS,
    SESSION_ADDR,
    SESSION_PQ,
    SESSION_SEED,
  ]);
  const words = res[SESSION_WORDS];
  const addr = res[SESSION_ADDR];
  if (Array.isArray(words) && words.length >= 12 && typeof addr === "string") {
    unlockedWords = words.map(String);
    unlockedAddress = addr;
  }
  const pq = res[SESSION_PQ] as PqKeyPair | undefined;
  if (pq?.publicKeyHex && pq?.secretKeyHex) {
    unlockedPq = {
      publicKeyHex: String(pq.publicKeyHex),
      secretKeyHex: String(pq.secretKeyHex),
    };
  }
  const seed = res[SESSION_SEED] as SeedUtxo | undefined;
  if (seed?.txHash != null && seed.outputIndex != null) {
    unlockedSeed = {
      txHash: String(seed.txHash),
      outputIndex: Number(seed.outputIndex),
    };
  }
}

function isUsableBfKey(key: string | undefined): boolean {
  const k = key?.trim() ?? "";
  if (!k || /YourProjectIdHere/i.test(k)) return false;
  return true;
}

async function getBfKey(): Promise<string> {
  const stored = (await getStorage<string>(STORAGE_BF_KEY))?.trim();
  if (isUsableBfKey(stored)) return stored!;
  if (isUsableBfKey(BAKED_BF_KEY)) return BAKED_BF_KEY;
  return "";
}

async function ensureBfKeySeeded(): Promise<void> {
  if (!isUsableBfKey(BAKED_BF_KEY)) return;
  const stored = (await getStorage<string>(STORAGE_BF_KEY))?.trim();
  if (!isUsableBfKey(stored)) {
    await setStorage({ [STORAGE_BF_KEY]: BAKED_BF_KEY });
  }
}

async function pingBlockfrost(bfKey: string): Promise<boolean> {
  try {
    const res = await fetch(
      "https://cardano-preprod.blockfrost.io/api/v0/health",
      { headers: { project_id: bfKey } },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as { is_healthy?: boolean };
    return data.is_healthy !== false;
  } catch {
    return false;
  }
}

type BalanceAssetView = {
  unit: string;
  quantity: string;
  ticker: string;
};

function assetTicker(unit: string): string {
  if (unit === "lovelace") return "ADA";
  if (unit.length >= 56) return unit.slice(0, 6) + "…";
  return unit;
}

/** Light balance lookup from Blockfrost address summary. */
async function fetchAddressAssets(
  address: string,
  bfKey: string,
): Promise<{ balanceAda: string; assets: BalanceAssetView[] } | null> {
  try {
    const res = await fetch(
      `https://cardano-preprod.blockfrost.io/api/v0/addresses/${address}`,
      { headers: { project_id: bfKey } },
    );
    if (res.status === 404) {
      return { balanceAda: "0.00 ADA", assets: [] };
    }
    if (!res.ok) return null;
    const data = (await res.json()) as {
      amount?: Array<{ unit: string; quantity: string }>;
    };
    const amounts = data.amount ?? [];
    const lovelace = BigInt(
      amounts.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    const assets = amounts
      .filter((a) => a.unit !== "lovelace" && BigInt(a.quantity) > 0n)
      .map((a) => ({
        unit: a.unit,
        quantity: a.quantity,
        ticker: assetTicker(a.unit),
      }));
    return {
      balanceAda: `${(Number(lovelace) / 1_000_000).toFixed(2)} ADA`,
      assets,
    };
  } catch {
    return null;
  }
}

async function fetchBalanceViaMesh(): Promise<{
  balanceAda: string;
  assets: BalanceAssetView[];
} | null> {
  try {
    const { wallet } = await getWalletAndProvider();
    const amounts = await wallet.getBalance();
    const lovelace = BigInt(
      amounts.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    const assets = amounts
      .filter((a) => a.unit !== "lovelace" && BigInt(a.quantity) > 0n)
      .map((a) => ({
        unit: a.unit,
        quantity: a.quantity,
        ticker: assetTicker(a.unit),
      }));
    return {
      balanceAda: `${(Number(lovelace) / 1_000_000).toFixed(2)} ADA`,
      assets,
    };
  } catch {
    return null;
  }
}

// Warm session after SW cold start
void (async () => {
  await restoreSessionFromMemory();
  await ensureBfKeySeeded();
})();

interface PendingApproval {
  id: string;
  kind: "connect" | "signTx" | "signData";
  origin: string;
  summary: string;
  detail?: string;
  resolve: (approved: boolean) => void;
}

// Strictly in-memory unlocked session
let unlockedWords: string[] | null = null;
let unlockedAddress: string | null = null;
let unlockedPq: PqKeyPair | null = null;
let unlockedSeed: SeedUtxo | null = null;
let cachedWallet: {
  wordsKey: string;
  bfKey: string;
  wallet: MeshWallet;
  provider: BlockfrostProvider;
} | null = null;
let pendingApproval: PendingApproval | null = null;

function cip30Error(code: number, info: string) {
  return { code, info };
}

async function getStorage<T>(key: string): Promise<T | undefined> {
  const res = await chrome.storage.local.get(key);
  return res[key] as T | undefined;
}

async function setStorage(obj: Record<string, unknown>): Promise<void> {
  await chrome.storage.local.set(obj);
}

async function getApprovedOrigins(): Promise<string[]> {
  return (await getStorage<string[]>(STORAGE_ORIGINS)) ?? [];
}

async function approveOrigin(origin: string): Promise<void> {
  const current = await getApprovedOrigins();
  if (!current.includes(origin)) {
    current.push(origin);
    await setStorage({ [STORAGE_ORIGINS]: current });
  }
}

async function getWalletAndProvider(): Promise<{
  wallet: MeshWallet;
  provider: BlockfrostProvider;
}> {
  await restoreSessionFromMemory();
  if (!unlockedWords) {
    throw cip30Error(-3, "Cetone wallet is locked. Open the extension popup to unlock.");
  }
  const bfKey = await getBfKey();
  if (!bfKey) {
    throw cip30Error(
      -2,
      "Blockfrost Preprod API key missing. Rebuild the extension with VITE_BLOCKFROST_PROJECT_ID set.",
    );
  }
  const wordsKey = unlockedWords.join(" ");
  if (
    cachedWallet &&
    cachedWallet.wordsKey === wordsKey &&
    cachedWallet.bfKey === bfKey
  ) {
    return { wallet: cachedWallet.wallet, provider: cachedWallet.provider };
  }
  const provider = new BlockfrostProvider(bfKey);
  const wallet = new MeshWallet({
    networkId: 0, // Cardano Preprod
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: unlockedWords },
  });
  await wallet.init();
  cachedWallet = { wordsKey, bfKey, wallet, provider };
  return { wallet, provider };
}

async function getCetoneProtocol(): Promise<CetoneProtocol> {
  const { wallet, provider } = await getWalletAndProvider();
  let pq = unlockedPq;
  if (!pq?.publicKeyHex) {
    const pub = (await getStorage<string>(STORAGE_PQ_PUB))?.trim();
    if (pub) {
      pq = { publicKeyHex: pub, secretKeyHex: unlockedPq?.secretKeyHex ?? "" };
    }
  }
  if (!pq?.publicKeyHex) {
    throw new Error("Protected keys missing. Unlock again with passkey or recovery.");
  }
  return new CetoneProtocol({
    provider,
    network: "preprod",
    networkId: 0,
    everydayWallet: wallet,
    pqKeyPair: {
      publicKeyHex: pq.publicKeyHex,
      secretKeyHex: pq.secretKeyHex || "",
    },
    ...(unlockedSeed ? { seedUtxo: unlockedSeed } : {}),
  });
}

function formatAdaFromLovelace(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac} ADA` : `${whole} ADA`;
}

async function appendLocalActivity(
  entry: Omit<ActivityLogItem, "id">,
): Promise<void> {
  const cur = (await getStorage<ActivityLogItem[]>(STORAGE_ACTIVITY)) ?? [];
  const id = `${entry.txHash}-${entry.at}`;
  if (cur.some((c) => c.id === id)) return;
  cur.unshift({ ...entry, id });
  await setStorage({ [STORAGE_ACTIVITY]: cur.slice(0, 40) });
}

async function bfGet<T>(path: string, bfKey: string): Promise<T | null> {
  const res = await fetch(
    `https://cardano-preprod.blockfrost.io/api/v0/${path}`,
    { headers: { project_id: bfKey } },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Blockfrost ${res.status}`);
  return (await res.json()) as T;
}

async function fetchOnChainActivity(
  address: string,
  bfKey: string,
): Promise<ActivityLogItem[]> {
  const list = await bfGet<Array<{ tx_hash: string }>>(
    `addresses/${address}/transactions?count=20&order=desc`,
    bfKey,
  );
  if (!list?.length) return [];

  const rows: ActivityLogItem[] = [];
  for (const row of list.slice(0, 15)) {
    const txHash = row.tx_hash;
    const [tx, utxos] = await Promise.all([
      bfGet<{ block_time: number }>(`txs/${txHash}`, bfKey),
      bfGet<{
        inputs: Array<{
          address: string;
          amount: Array<{ unit: string; quantity: string }>;
        }>;
        outputs: Array<{
          address: string;
          amount: Array<{ unit: string; quantity: string }>;
        }>;
      }>(`txs/${txHash}/utxos`, bfKey),
    ]);
    if (!tx || !utxos) continue;

    const lovelaceAt = (items: typeof utxos.inputs) =>
      items
        .filter((u) => u.address === address)
        .reduce((acc, u) => {
          const l = u.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0";
          return acc + BigInt(l);
        }, 0n);

    const inL = lovelaceAt(utxos.outputs);
    const outL = lovelaceAt(utxos.inputs);
    const net = inL - outL;
    const abs = net < 0n ? -net : net;
    if (abs === 0n) continue;

    rows.push({
      id: `${txHash}-${tx.block_time}`,
      at: tx.block_time * 1000,
      title: net >= 0n ? "Received ADA" : "Sent ADA",
      amount: formatAdaFromLovelace(abs),
      txHash,
      kind: net >= 0n ? "receive" : "send",
    });
  }
  return rows;
}

function parseCollateralAmount(raw: unknown): bigint {
  if (raw == null) return 5_000_000n;
  if (typeof raw === "object" && raw && "amount" in raw) {
    return parseCollateralAmount((raw as { amount?: unknown }).amount);
  }
  const s = String(raw ?? "").trim();
  if (!s) return 5_000_000n;
  if (/^\d+$/.test(s)) return BigInt(s);
  // Hex-encoded CIP-30 Value: fall back to 5 ADA.
  return 5_000_000n;
}

function addressToHex(bech32Addr: string): string {
  return toAddress(bech32Addr).toBytes();
}

function utxoToCborHex(utxo: UTxO): string {
  return toTxUnspentOutput(utxo).toCbor();
}

function requestUserApproval(
  kind: PendingApproval["kind"],
  origin: string,
  summary: string,
  detail?: string,
): Promise<boolean> {
  if (pendingApproval) {
    return Promise.reject(
      cip30Error(-3, "Another approval prompt is already open."),
    );
  }
  return new Promise((resolve) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pendingApproval = { id, kind, origin, summary, detail, resolve };
    chrome.windows
      .create({
        url: chrome.runtime.getURL("popup.html"),
        type: "popup",
        width: 400,
        height: 620,
      })
      .catch(() => {
        // Fallback if window creation fails
      });
  });
}

async function handleCip30Rpc(
  method: string,
  params: unknown[],
  origin: string,
): Promise<unknown> {
  const approved = await getApprovedOrigins();

  if (method === "isEnabled") {
    return approved.includes(origin) && unlockedWords !== null;
  }

  if (method === "enable") {
    if (!unlockedWords) {
      const ok = await requestUserApproval(
        "connect",
        origin,
        `Allow ${origin} to connect to Cetone on Preprod?`,
      );
      if (!ok || !unlockedWords) {
        throw cip30Error(-3, "User declined connection or wallet remains locked.");
      }
      await approveOrigin(origin);
      return true;
    }
    if (!approved.includes(origin)) {
      const ok = await requestUserApproval(
        "connect",
        origin,
        `Allow ${origin} to connect to Cetone on Preprod?`,
      );
      if (!ok) {
        throw cip30Error(-3, "User declined connection.");
      }
      await approveOrigin(origin);
    }
    return true;
  }

  // All remaining CIP-30 methods require an approved origin
  if (!approved.includes(origin)) {
    throw cip30Error(-3, `Origin ${origin} is not enabled. Call enable() first.`);
  }

  if (method === "getNetworkId") {
    return 0; // Cardano Preprod testnet
  }

  const { wallet, provider } = await getWalletAndProvider();

  switch (method) {
    case "getChangeAddress": {
      const addr = await wallet.getChangeAddress();
      return addressToHex(addr);
    }

    case "getUsedAddresses": {
      const addrs = await wallet.getUsedAddresses();
      const list = addrs.length > 0 ? addrs : [await wallet.getChangeAddress()];
      return list.map(addressToHex);
    }

    case "getUnusedAddresses": {
      const addr = await wallet.getChangeAddress();
      return [addressToHex(addr)];
    }

    case "getRewardAddresses": {
      const rewards = await wallet.getRewardAddresses();
      return rewards.map(addressToHex);
    }

    case "getUtxos": {
      let utxos = await wallet.getUtxos();
      const paginate = params[1] as { page: number; limit: number } | null;
      if (paginate && typeof paginate.page === "number" && paginate.limit > 0) {
        const start = paginate.page * paginate.limit;
        if (start >= utxos.length) {
          throw { maxSize: Math.max(1, Math.ceil(utxos.length / paginate.limit)) };
        }
        utxos = utxos.slice(start, start + paginate.limit);
      }
      // amount (params[0]) is CIP-30 Value CBOR; return covering set when present.
      // Mesh/dApps often pass null and use all UTxOs.
      return utxos.map(utxoToCborHex);
    }

    case "getBalance": {
      const assets = await wallet.getBalance();
      return toValue(assets).toCbor();
    }

    case "getCollateral": {
      const want = parseCollateralAmount(params[0]);
      const utxos = await wallet.getUtxos();
      const pureAda = utxos
        .filter(
          (u) =>
            u.output.amount.length === 1 &&
            u.output.amount[0]?.unit === "lovelace" &&
            BigInt(u.output.amount[0].quantity) >= want,
        )
        .sort(
          (a, b) =>
            Number(
              BigInt(a.output.amount[0]!.quantity) -
                BigInt(b.output.amount[0]!.quantity),
            ),
        );
      if (!pureAda.length) {
        throw cip30Error(
          -3,
          `No pure-ADA collateral UTxO of at least ${want} lovelace. Keep a 5+ ADA UTxO in Spending.`,
        );
      }
      return pureAda.slice(0, 1).map(utxoToCborHex);
    }

    case "signTx": {
      const txHex = String(params[0] ?? "");
      const partialSign = Boolean(params[1]);
      if (!txHex) throw cip30Error(-1, "Missing transaction CBOR hex.");

      const ok = await requestUserApproval(
        "signTx",
        origin,
        `${origin} requests a transaction signature.`,
        `Tx size: ${Math.floor(txHex.length / 2)} bytes, partialSign=${partialSign}`,
      );
      if (!ok) {
        throw cip30Error(2, "User declined to sign transaction.");
      }

      const signedTxHex = await wallet.signTx(txHex, partialSign);
      // CIP-30 signTx returns ONLY the CBOR-encoded transaction witness set
      const tx = Transaction.fromCbor(signedTxHex as never);
      return tx.witnessSet().toCbor();
    }

    case "signData": {
      const addrHex = String(params[0] ?? "");
      const payloadHex = String(params[1] ?? "");
      if (!payloadHex) throw cip30Error(-1, "Missing payload hex.");

      const ok = await requestUserApproval(
        "signData",
        origin,
        `${origin} requests a data signature.`,
        `Payload (${Math.floor(payloadHex.length / 2)} bytes): ${payloadHex.slice(0, 64)}${payloadHex.length > 64 ? "..." : ""}`,
      );
      if (!ok) {
        throw cip30Error(2, "User declined to sign data.");
      }

      const change = await wallet.getChangeAddress();
      const used = await wallet.getUsedAddresses();
      const rewards = await wallet.getRewardAddresses();
      const candidates = [change, ...used, ...rewards];
      let signAddr = change;
      if (addrHex) {
        const match = candidates.find((a) => addressToHex(a) === addrHex);
        if (!match) {
          throw cip30Error(-1, "Address is not owned by this wallet.");
        }
        signAddr = match;
      }
      return wallet.signData(payloadHex, signAddr);
    }

    case "submitTx": {
      const txHex = String(params[0] ?? "");
      if (!txHex) throw cip30Error(-1, "Missing signed transaction CBOR hex.");
      try {
        return await provider.submitTx(txHex);
      } catch (err) {
        throw cip30Error(
          2,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    default:
      throw cip30Error(-1, `Unsupported CIP-30 method: ${method}`);
  }
}

// ---- Message listener for both Content Script (CIP30_RPC) and Popup UI ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "CIP30_RPC") {
    handleCip30Rpc(msg.method, msg.params ?? [], msg.origin ?? "unknown")
      .then((result) => sendResponse({ result }))
      .catch((err) => {
        const error =
          err && typeof err === "object" && "code" in err
            ? err
            : cip30Error(-1, err instanceof Error ? err.message : String(err));
        sendResponse({ error });
      });
    return true;
  }

  if (msg?.type === "POPUP_GET_STATE") {
    (async () => {
      await restoreSessionFromMemory();
      await ensureBfKeySeeded();
      const [vault, addr, mode, credId, origins, webOriginStored, pqPub] =
        await Promise.all([
          getStorage<EncryptedVault>(STORAGE_VAULT),
          getStorage<string>(STORAGE_ADDR),
          getStorage<AuthMode>(STORAGE_MODE),
          getStorage<string>(STORAGE_CRED),
          getApprovedOrigins(),
          getStorage<string>(STORAGE_WEB_ORIGIN),
          getStorage<string>(STORAGE_PQ_PUB),
        ]);
      const bfKey = await getBfKey();
      const authMode = mode ?? (vault ? "password-vault" : null);
      const hasVault =
        authMode === "passkey-prf"
          ? Boolean(credId || addr)
          : Boolean(vault);

      const everydayAddress = unlockedAddress ?? addr ?? null;
      // Never await network here. Slow Blockfrost calls close the message port.
      const balanceAda: string | null = null;

      let webOrigin = webOriginStored ?? DEFAULT_WEB_ORIGIN;
      if (webOrigin === "http://localhost:5173") {
        webOrigin = LOCAL_WEB_ORIGIN;
        void setStorage({ [STORAGE_WEB_ORIGIN]: LOCAL_WEB_ORIGIN });
      }

      sendResponse({
        hasVault,
        hasPasswordVault: Boolean(vault),
        authMode,
        unlocked: unlockedWords !== null,
        everydayAddress,
        blockfrostKey: bfKey || BAKED_BF_KEY,
        blockfrostBaked: isUsableBfKey(BAKED_BF_KEY),
        hasProtectedKeys: Boolean(
          unlockedPq?.publicKeyHex || pqPub || unlockedPq?.secretKeyHex,
        ),
        approvedOrigins: origins,
        balanceAda,
        credentialId: credId ?? null,
        webOrigin,
        pendingApproval: pendingApproval
          ? {
              id: pendingApproval.id,
              kind: pendingApproval.kind,
              origin: pendingApproval.origin,
              summary: pendingApproval.summary,
              detail: pendingApproval.detail,
            }
          : null,
      });
    })().catch((err) =>
      sendResponse({
        hasVault: false,
        hasPasswordVault: false,
        authMode: null,
        unlocked: false,
        everydayAddress: null,
        blockfrostKey: BAKED_BF_KEY,
        blockfrostBaked: Boolean(BAKED_BF_KEY),
        hasProtectedKeys: false,
        approvedOrigins: [],
        balanceAda: null,
        credentialId: null,
        webOrigin: DEFAULT_WEB_ORIGIN,
        pendingApproval: null,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  /**
   * Lightweight session install — derivation (PQ / Mesh) happens in the popup
   * or Cetone website tab. The service worker only stores the Everyday mnemonic
   * in memory so CIP-30 can sign.
   */
  if (msg?.type === "POPUP_SET_SESSION") {
    (async () => {
      const words = Array.isArray(msg.words)
        ? msg.words.map(String)
        : String(msg.mnemonic ?? "")
            .trim()
            .split(/\s+/)
            .filter(Boolean);
      const address = String(msg.address ?? "").trim();
      if (words.length < 12 || !address) {
        throw new Error("Invalid session payload.");
      }
      const credentialId = String(msg.credentialId ?? "").trim() || undefined;
      const authMode = (msg.authMode === "password-vault"
        ? "password-vault"
        : "passkey-prf") as AuthMode;
      const password = String(msg.password ?? "");
      const pqPublicKeyHex = String(msg.pqPublicKeyHex ?? "").trim();
      const pqSecretKeyHex = String(msg.pqSecretKeyHex ?? "").trim();

      const storage: Record<string, unknown> = {
        [STORAGE_MODE]: authMode,
        [STORAGE_ADDR]: address,
      };
      if (credentialId) storage[STORAGE_CRED] = credentialId;
      if (pqPublicKeyHex) storage[STORAGE_PQ_PUB] = pqPublicKeyHex;

      if (authMode === "password-vault") {
        if (!password) throw new Error("Password required to store vault.");
        const payload: VaultPayloadV2 = {
          v: 2,
          mnemonic: words.join(" "),
          pqPublicKeyHex,
          pqSecretKeyHex,
        };
        storage[STORAGE_VAULT] = await encryptSecretAtRest(
          JSON.stringify(payload),
          password,
        );
      }

      await setStorage(storage);
      await applySession({
        words,
        address,
        credentialId,
        authMode,
        pqPublicKeyHex: pqPublicKeyHex || undefined,
        pqSecretKeyHex: pqSecretKeyHex || undefined,
      });
      sendResponse({ ok: true, everydayAddress: address });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  /** Website tab completed WebAuthn; content script forwards the Everyday session. */
  if (msg?.type === "EXT_AUTH_SESSION") {
    (async () => {
      const origin = String(msg.origin ?? "");
      if (!isTrustedWebOrigin(origin)) {
        throw new Error(`Untrusted origin for extension auth: ${origin}`);
      }
      const words = Array.isArray(msg.words) ? msg.words.map(String) : [];
      const address = String(msg.address ?? "").trim();
      if (words.length < 12 || !address) {
        throw new Error("Invalid extension auth payload.");
      }
      const credentialId = String(msg.credentialId ?? "").trim() || undefined;
      const pqPublicKeyHex = String(msg.pqPublicKeyHex ?? "").trim();
      const pqSecretKeyHex = String(msg.pqSecretKeyHex ?? "").trim();
      const rawSeed = msg.seedUtxo as
        | { txHash?: string; outputIndex?: number }
        | null
        | undefined;
      const seedUtxo =
        rawSeed?.txHash != null && rawSeed.outputIndex != null
          ? {
              txHash: String(rawSeed.txHash),
              outputIndex: Number(rawSeed.outputIndex),
            }
          : undefined;
      await verifyEverydayAddress(words, address);
      await setStorage({
        [STORAGE_MODE]: "passkey-prf" as AuthMode,
        [STORAGE_ADDR]: address,
        [STORAGE_WEB_ORIGIN]: origin,
        ...(credentialId ? { [STORAGE_CRED]: credentialId } : {}),
        ...(pqPublicKeyHex ? { [STORAGE_PQ_PUB]: pqPublicKeyHex } : {}),
      });
      await applySession({
        words,
        address,
        credentialId,
        authMode: "passkey-prf",
        pqPublicKeyHex: pqPublicKeyHex || undefined,
        pqSecretKeyHex: pqSecretKeyHex || undefined,
        seedUtxo,
      });
      sendResponse({ ok: true, everydayAddress: address });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_SET_WEB_ORIGIN") {
    (async () => {
      const origin = String(msg.origin ?? "").trim().replace(/\/$/, "");
      if (!isTrustedWebOrigin(origin)) {
        throw new Error(
          `Website origin must be localhost or ${PUBLIC_WEB_ORIGIN}.`,
        );
      }
      await setStorage({ [STORAGE_WEB_ORIGIN]: origin });
      sendResponse({ ok: true, origin });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_UNLOCK") {
    (async () => {
      const vault = await getStorage<EncryptedVault>(STORAGE_VAULT);
      if (!vault) throw new Error("No encrypted wallet found. Restore first.");
      const plaintext = await decryptSecretAtRest(
        vault,
        String(msg.password ?? ""),
      );
      let words: string[] = [];
      let pqPublicKeyHex = "";
      let pqSecretKeyHex = "";
      try {
        const parsed = JSON.parse(plaintext) as VaultPayloadV2;
        if (parsed?.v === 2 && typeof parsed.mnemonic === "string") {
          words = parsed.mnemonic.trim().split(/\s+/).filter(Boolean);
          pqPublicKeyHex = String(parsed.pqPublicKeyHex ?? "").trim();
          pqSecretKeyHex = String(parsed.pqSecretKeyHex ?? "").trim();
        } else {
          words = plaintext.trim().split(/\s+/).filter(Boolean);
        }
      } catch {
        words = plaintext.trim().split(/\s+/).filter(Boolean);
      }
      const addr =
        (await getStorage<string>(STORAGE_ADDR)) ??
        unlockedAddress ??
        "";
      if (!addr) throw new Error("Missing Everyday address for vault.");
      await applySession({
        words,
        address: addr,
        authMode: "password-vault",
        pqPublicKeyHex: pqPublicKeyHex || undefined,
        pqSecretKeyHex: pqSecretKeyHex || undefined,
      });
      sendResponse({ ok: true, everydayAddress: addr });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_LOCK") {
    clearSession()
      .then(() => sendResponse({ ok: true }))
      .catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    return true;
  }

  // Cheap ping so the popup can wake a cold service worker before heavy work.
  if (msg?.type === "POPUP_PING") {
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "POPUP_GET_BALANCE") {
    (async () => {
      await restoreSessionFromMemory();
      await ensureBfKeySeeded();
      const bfKey = await getBfKey();
      const hasKey = isUsableBfKey(bfKey);
      const connected = hasKey ? await pingBlockfrost(bfKey) : false;
      const address =
        unlockedAddress ?? (await getStorage<string>(STORAGE_ADDR)) ?? null;
      if (!address || !hasKey) {
        sendResponse({
          ok: true,
          balanceAda: null,
          connected,
          hasKey,
          assets: [] as BalanceAssetView[],
          address,
        });
        return;
      }

      let balanceAda: string | null = null;
      let assets: BalanceAssetView[] = [];

      if (unlockedWords) {
        const viaMesh = await fetchBalanceViaMesh();
        if (viaMesh) {
          balanceAda = viaMesh.balanceAda;
          assets = viaMesh.assets;
        }
      }
      if (!balanceAda) {
        const viaBf = await fetchAddressAssets(address, bfKey);
        if (viaBf) {
          balanceAda = viaBf.balanceAda;
          assets = viaBf.assets;
        } else if (connected) {
          balanceAda = "0.00 ADA";
        }
      }

      sendResponse({
        ok: true,
        balanceAda,
        connected,
        hasKey,
        assets,
        address,
      });
    })().catch(() =>
      sendResponse({
        ok: false,
        balanceAda: null,
        connected: false,
        hasKey: false,
        assets: [] as BalanceAssetView[],
        address: null,
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_SEND_ADA") {
    (async () => {
      const to = String(msg.to ?? "").trim();
      const amountAda = String(msg.amountAda ?? "").trim();
      if (!to.startsWith("addr")) {
        throw new Error("Enter a valid Cardano address.");
      }
      const ada = Number(amountAda);
      if (!Number.isFinite(ada) || ada <= 0) {
        throw new Error("Enter a positive ADA amount.");
      }
      const lovelace = String(Math.round(ada * 1_000_000));
      const { wallet, provider } = await getWalletAndProvider();
      const changeAddress = await wallet.getChangeAddress();
      const utxos = await wallet.getUtxos();
      if (!utxos.length) {
        throw new Error("No UTxOs available to send from.");
      }
      const txBuilder = new MeshTxBuilder({
        fetcher: provider,
        submitter: provider,
      });
      const unsigned = await txBuilder
        .txOut(to, [{ unit: "lovelace", quantity: lovelace }])
        .selectUtxosFrom(utxos)
        .changeAddress(changeAddress)
        .complete();
      const signed = await wallet.signTx(unsigned);
      const txHash = await wallet.submitTx(signed);
      void appendLocalActivity({
        at: Date.now(),
        title: "Sent ADA",
        amount: `${amountAda} ADA`,
        txHash,
        kind: "send",
      });
      sendResponse({ ok: true, txHash });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_GET_ACTIVITY") {
    (async () => {
      await restoreSessionFromMemory();
      await ensureBfKeySeeded();
      const bfKey = await getBfKey();
      const address =
        unlockedAddress ?? (await getStorage<string>(STORAGE_ADDR)) ?? null;
      if (!address || !isUsableBfKey(bfKey)) {
        sendResponse({ ok: true, items: [] });
        return;
      }
      const local = (await getStorage<ActivityLogItem[]>(STORAGE_ACTIVITY)) ?? [];
      let onChain: ActivityLogItem[] = [];
      try {
        onChain = await fetchOnChainActivity(address, bfKey);
      } catch {
        onChain = [];
      }
      const byHash = new Map<string, ActivityLogItem>();
      for (const item of [...local, ...onChain]) {
        byHash.set(item.txHash, item);
      }
      const items = [...byHash.values()].sort((a, b) => b.at - a.at).slice(0, 30);
      sendResponse({ ok: true, items });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        items: [],
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_DEX_TOKENS") {
    (async () => {
      const bfKey = await getBfKey();
      if (!bfKey) throw new Error("Blockfrost Preprod key missing.");
      const tokens = await listDexTokens({
        blockfrost: bfKey,
        limit: 40,
      });
      sendResponse({ ok: true, tokens });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        tokens: [],
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_DEX_QUOTE") {
    (async () => {
      const bfKey = await getBfKey();
      if (!bfKey) throw new Error("Blockfrost Preprod key missing.");
      const tokenIn = String(msg.tokenIn ?? DEX_ADA_UNIT).trim() || DEX_ADA_UNIT;
      const tokenOut = String(msg.tokenOut ?? "").trim();
      const amountIn = BigInt(String(msg.amountIn ?? "0"));
      const outDecimals = Math.max(0, Number(msg.outDecimals ?? 6) || 6);
      const slippageBps = Math.max(
        1,
        Math.min(5_000, Number(msg.slippageBps ?? 100) || 100),
      );
      if (!tokenOut) throw new Error("Pick a token to receive.");
      if (amountIn <= 0n) throw new Error("Enter an amount to swap.");
      const quote = await quoteSwap({
        blockfrost: bfKey,
        tokenIn,
        tokenOut,
        amountIn,
        slippageBps,
        preferredDex: "auto",
      });
      const best = quote.best;
      if (!best) {
        throw new Error("No Preprod pool for this pair. Try USDCx or another listed token.");
      }
      sendResponse({
        ok: true,
        quote: {
          tokenIn: quote.tokenIn,
          tokenOut: quote.tokenOut,
          amountIn: quote.amountIn.toString(),
          slippageBps: quote.slippageBps,
          venueLabel: best.venueLabel,
          amountOut: best.amountOut.toString(),
          minAmountOut: best.minAmountOut.toString(),
          amountOutHuman: formatDexAmount(best.amountOut, outDecimals),
          minAmountOutHuman: formatDexAmount(best.minAmountOut, outDecimals),
          priceImpactBps: best.priceImpactBps,
          feeLovelace: best.feeLovelace.toString(),
        },
      });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_DEX_SWAP") {
    (async () => {
      await restoreSessionFromMemory();
      if (!unlockedWords || !unlockedAddress) {
        throw new Error("Unlock the wallet to swap.");
      }
      const bfKey = await getBfKey();
      if (!bfKey) throw new Error("Blockfrost Preprod key missing.");
      const tokenIn = String(msg.tokenIn ?? DEX_ADA_UNIT).trim() || DEX_ADA_UNIT;
      const tokenOut = String(msg.tokenOut ?? "").trim();
      const amountIn = BigInt(String(msg.amountIn ?? "0"));
      const slippageBps = Math.max(
        1,
        Math.min(5_000, Number(msg.slippageBps ?? 100) || 100),
      );
      if (!tokenOut) throw new Error("Pick a token to receive.");
      if (amountIn <= 0n) throw new Error("Enter an amount to swap.");
      const { prepared, route } = await prepareDexSwap({
        blockfrostProjectId: bfKey,
        everydayWords: unlockedWords,
        sender: unlockedAddress,
        tokenIn,
        tokenOut,
        amountIn,
        slippageBps,
        preferredDex: "auto",
      });
      const { txHash } = await prepared.signAndSubmit();
      void appendLocalActivity({
        at: Date.now(),
        title: `Swap · ${route.venueLabel}`,
        txHash,
        kind: "swap",
      });
      sendResponse({
        ok: true,
        txHash,
        venueLabel: route.venueLabel,
      });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_PROTECTED_STATE") {
    (async () => {
      await restoreSessionFromMemory();
      if (!unlockedWords) throw new Error("Unlock the wallet first.");
      const protocol = await getCetoneProtocol();
      const { provider } = await getWalletAndProvider();
      const discovered = await protocol.discoverProtectedWalletOnChain((path) =>
        provider.get(path),
      );
      if (discovered.seedUtxo) {
        unlockedSeed = discovered.seedUtxo;
        await chrome.storage.session.set({ [SESSION_SEED]: unlockedSeed });
        protocol.setSeedUtxo(discovered.seedUtxo);
      }
      if (!discovered.seedUtxo) {
        sendResponse({
          ok: true,
          registered: discovered.isRegistered,
          vaultExists: false,
          address: null,
          balanceAda: null,
          totalLovelace: "0",
        });
        return;
      }
      const bal = await protocol.getProtectedBalance();
      sendResponse({
        ok: true,
        registered: true,
        vaultExists: true,
        address: bal.walletAddress,
        balanceAda: formatAdaFromLovelace(bal.totalLovelace),
        totalLovelace: bal.totalLovelace.toString(),
      });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_PROTECTED_DEPOSIT") {
    (async () => {
      await restoreSessionFromMemory();
      if (!unlockedWords) throw new Error("Unlock the wallet first.");
      const amountAda = String(msg.amountAda ?? "").trim();
      const ada = Number(amountAda);
      if (!Number.isFinite(ada) || ada < 1) {
        throw new Error("Enter at least 1 ADA.");
      }
      const lovelace = BigInt(Math.round(ada * 1_000_000));
      const protocol = await getCetoneProtocol();
      if (!unlockedSeed) {
        const { provider } = await getWalletAndProvider();
        const discovered = await protocol.discoverProtectedWalletOnChain((path) =>
          provider.get(path),
        );
        if (!discovered.seedUtxo) {
          throw new Error("Protected vault is not set up yet.");
        }
        unlockedSeed = discovered.seedUtxo;
        await chrome.storage.session.set({ [SESSION_SEED]: unlockedSeed });
        protocol.setSeedUtxo(discovered.seedUtxo);
      }
      const prepared = await protocol.prepareMoveToProtected(lovelace);
      const { txHash, feeLovelace } = await prepared.signAndSubmit();
      void appendLocalActivity({
        at: Date.now(),
        title: "Deposit to Protected",
        amount: `${amountAda} ADA`,
        txHash,
        kind: "deposit",
      });
      sendResponse({
        ok: true,
        txHash,
        feeAda: formatAdaFromLovelace(feeLovelace),
      });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_PROTECTED_SETUP") {
    (async () => {
      await restoreSessionFromMemory();
      if (!unlockedWords) throw new Error("Unlock the wallet first.");
      if (!unlockedPq?.secretKeyHex) {
        throw new Error("Protected setup needs a full unlock (passkey or recovery).");
      }
      const amountAda = String(msg.amountAda ?? "3").trim();
      const ada = Number(amountAda);
      if (!Number.isFinite(ada) || ada < 2) {
        throw new Error("Initial Protected amount must be at least 2 ADA.");
      }
      const lovelace = BigInt(Math.round(ada * 1_000_000));
      const protocol = await getCetoneProtocol();
      const prepared = await protocol.prepareSetupProtected(lovelace);
      const result = await prepared.execute();
      unlockedSeed = result.seedUtxo;
      await chrome.storage.session.set({ [SESSION_SEED]: unlockedSeed });
      void appendLocalActivity({
        at: Date.now(),
        title: "Protected vault created",
        txHash: result.mintTxHash,
        kind: "setup",
      });
      sendResponse({
        ok: true,
        mintTxHash: result.mintTxHash,
        registerTxHash: result.registerTxHash,
        address: result.walletAddress,
      });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_SET_BF_KEY") {
    const trimmed = String(msg.key ?? "").trim();
    const next = isUsableBfKey(trimmed)
      ? trimmed
      : isUsableBfKey(BAKED_BF_KEY)
        ? BAKED_BF_KEY
        : trimmed;
    setStorage({ [STORAGE_BF_KEY]: next }).then(() => {
      cachedWallet = null;
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg?.type === "POPUP_RESOLVE_APPROVAL") {
    if (pendingApproval && pendingApproval.id === msg.id) {
      const resolver = pendingApproval.resolve;
      pendingApproval = null;
      resolver(Boolean(msg.approved));
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
