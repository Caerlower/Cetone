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

const STORAGE_VAULT = "cetone_vault_v1";
const STORAGE_ADDR = "cetone_everyday_addr_v1";
const STORAGE_ORIGINS = "cetone_approved_origins_v1";
const STORAGE_BF_KEY = "cetone_blockfrost_key_v1";
const STORAGE_MODE = "cetone_auth_mode_v1";
const STORAGE_CRED = "cetone_passkey_cred_v1";
const STORAGE_WEB_ORIGIN = "cetone_web_origin_v1";
const SESSION_WORDS = "cetone_session_words_v1";
const SESSION_ADDR = "cetone_session_addr_v1";
const DEFAULT_WEB_ORIGIN = "http://localhost:4200";

type AuthMode = "passkey-prf" | "password-vault";

/** Origins allowed to push a website-passkey session into the extension. */
function isTrustedWebOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return true;
    // Production Cetone hosts can be added here later.
    return false;
  } catch {
    return false;
  }
}

async function applySession(opts: {
  words: string[];
  address: string;
  credentialId?: string;
  authMode: AuthMode;
}): Promise<void> {
  unlockedWords = opts.words;
  unlockedAddress = opts.address;
  // Survive MV3 service-worker restarts without re-deriving.
  await chrome.storage.session.set({
    [SESSION_WORDS]: opts.words,
    [SESSION_ADDR]: opts.address,
  });
}

async function clearSession(): Promise<void> {
  unlockedWords = null;
  unlockedAddress = null;
  await chrome.storage.session.remove([SESSION_WORDS, SESSION_ADDR]);
}

async function restoreSessionFromMemory(): Promise<void> {
  if (unlockedWords) return;
  const res = await chrome.storage.session.get([SESSION_WORDS, SESSION_ADDR]);
  const words = res[SESSION_WORDS];
  const addr = res[SESSION_ADDR];
  if (Array.isArray(words) && words.length >= 12 && typeof addr === "string") {
    unlockedWords = words.map(String);
    unlockedAddress = addr;
  }
}

/** Light balance lookup — never init MeshWallet on popup state reads. */
async function fetchBalanceAda(
  address: string,
  bfKey: string,
): Promise<string | null> {
  try {
    const res = await fetch(
      `https://cardano-preprod.blockfrost.io/api/v0/addresses/${address}`,
      { headers: { project_id: bfKey } },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      amount?: Array<{ unit: string; quantity: string }>;
    };
    const lovelace = BigInt(
      data.amount?.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    return `${(Number(lovelace) / 1_000_000).toFixed(2)} ADA`;
  } catch {
    return null;
  }
}

// Warm session after SW cold start
void restoreSessionFromMemory();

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
    throw cip30Error(-3, "Cetone Everyday wallet is locked. Open the extension popup to unlock.");
  }
  const bfKey = (await getStorage<string>(STORAGE_BF_KEY))?.trim();
  if (!bfKey) {
    throw cip30Error(
      -2,
      "Blockfrost Preprod API key not set. Open the Cetone extension popup to add it.",
    );
  }
  const provider = new BlockfrostProvider(bfKey);
  const wallet = new MeshWallet({
    networkId: 0, // Cardano Preprod
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: unlockedWords },
  });
  await wallet.init();
  return { wallet, provider };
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
      // Prompt user to unlock & approve connection
      const ok = await requestUserApproval(
        "connect",
        origin,
        `Allow ${origin} to connect to your Cetone Everyday (Preprod) account?`,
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
        `Allow ${origin} to connect to your Cetone Everyday (Preprod) account?`,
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
      return [];
    }

    case "getRewardAddresses": {
      const rewards = await wallet.getRewardAddresses();
      return rewards.map(addressToHex);
    }

    case "getUtxos": {
      const utxos = await wallet.getUtxos();
      return utxos.map(utxoToCborHex);
    }

    case "getBalance": {
      const assets = await wallet.getBalance();
      return toValue(assets).toCbor();
    }

    case "getCollateral": {
      const utxos = await wallet.getUtxos();
      const pureAda = utxos
        .filter(
          (u) =>
            u.output.amount.length === 1 &&
            u.output.amount[0]?.unit === "lovelace" &&
            BigInt(u.output.amount[0].quantity) >= 5_000_000n,
        )
        .sort(
          (a, b) =>
            Number(BigInt(a.output.amount[0]!.quantity) - BigInt(b.output.amount[0]!.quantity)),
        );
      return pureAda.slice(0, 1).map(utxoToCborHex);
    }

    case "signTx": {
      const txHex = String(params[0] ?? "");
      const partialSign = Boolean(params[1]);
      if (!txHex) throw cip30Error(-1, "Missing transaction CBOR hex.");

      const ok = await requestUserApproval(
        "signTx",
        origin,
        `${origin} is requesting a transaction signature from your Everyday account.`,
        `Tx size: ${Math.floor(txHex.length / 2)} bytes · partialSign=${partialSign}`,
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
        `${origin} is requesting a CIP-8 data signature from your Everyday account.`,
        `Payload (${Math.floor(payloadHex.length / 2)} bytes): ${payloadHex.slice(0, 64)}${payloadHex.length > 64 ? "…" : ""}`,
      );
      if (!ok) {
        throw cip30Error(2, "User declined to sign data.");
      }

      const addr = await wallet.getChangeAddress();
      return wallet.signData(payloadHex, addr);
    }

    case "submitTx": {
      const txHex = String(params[0] ?? "");
      if (!txHex) throw cip30Error(-1, "Missing signed transaction CBOR hex.");
      return provider.submitTx(txHex);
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
      const [vault, addr, bfKey, mode, credId, origins, webOriginStored] =
        await Promise.all([
          getStorage<EncryptedVault>(STORAGE_VAULT),
          getStorage<string>(STORAGE_ADDR),
          getStorage<string>(STORAGE_BF_KEY),
          getStorage<AuthMode>(STORAGE_MODE),
          getStorage<string>(STORAGE_CRED),
          getApprovedOrigins(),
          getStorage<string>(STORAGE_WEB_ORIGIN),
        ]);
      const authMode = mode ?? (vault ? "password-vault" : null);
      const hasVault =
        authMode === "passkey-prf"
          ? Boolean(credId || addr)
          : Boolean(vault);

      const everydayAddress = unlockedAddress ?? addr ?? null;
      // Never await network here — slow Blockfrost calls close the message port.
      const balanceAda: string | null = null;

      let webOrigin = webOriginStored ?? DEFAULT_WEB_ORIGIN;
      // Migrate earlier default (5173) to the Cetone preview port (4200).
      if (webOrigin === "http://localhost:5173") {
        webOrigin = DEFAULT_WEB_ORIGIN;
        void setStorage({ [STORAGE_WEB_ORIGIN]: DEFAULT_WEB_ORIGIN });
      }

      sendResponse({
        hasVault,
        hasPasswordVault: Boolean(vault),
        authMode,
        unlocked: unlockedWords !== null,
        everydayAddress,
        blockfrostKey: bfKey ?? "",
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
        blockfrostKey: "",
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

      const storage: Record<string, unknown> = {
        [STORAGE_MODE]: authMode,
        [STORAGE_ADDR]: address,
      };
      if (credentialId) storage[STORAGE_CRED] = credentialId;

      if (authMode === "password-vault") {
        if (!password) throw new Error("Password required to store vault.");
        storage[STORAGE_VAULT] = await encryptSecretAtRest(
          words.join(" "),
          password,
        );
      }

      await setStorage(storage);
      await applySession({ words, address, credentialId, authMode });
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
      await setStorage({
        [STORAGE_MODE]: "passkey-prf" as AuthMode,
        [STORAGE_ADDR]: address,
        [STORAGE_WEB_ORIGIN]: origin,
        ...(credentialId ? { [STORAGE_CRED]: credentialId } : {}),
      });
      await applySession({
        words,
        address,
        credentialId,
        authMode: "passkey-prf",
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
    const origin = String(msg.origin ?? "").trim().replace(/\/$/, "");
    if (!isTrustedWebOrigin(origin)) {
      sendResponse({ ok: false, error: "Only localhost web origins are allowed." });
      return false;
    }
    setStorage({ [STORAGE_WEB_ORIGIN]: origin }).then(() =>
      sendResponse({ ok: true }),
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
      const words = plaintext.trim().split(/\s+/);
      const addr =
        (await getStorage<string>(STORAGE_ADDR)) ??
        unlockedAddress ??
        "";
      if (!addr) throw new Error("Missing Everyday address for vault.");
      await applySession({
        words,
        address: addr,
        authMode: "password-vault",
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
      const bfKey = (await getStorage<string>(STORAGE_BF_KEY))?.trim();
      const address =
        unlockedAddress ?? (await getStorage<string>(STORAGE_ADDR)) ?? null;
      if (!unlockedWords || !address || !bfKey) {
        sendResponse({ ok: true, balanceAda: null });
        return;
      }
      const balanceAda = await fetchBalanceAda(address, bfKey);
      sendResponse({ ok: true, balanceAda });
    })().catch(() => sendResponse({ ok: false, balanceAda: null }));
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
      sendResponse({ ok: true, txHash });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return true;
  }

  if (msg?.type === "POPUP_SET_BF_KEY") {
    setStorage({ [STORAGE_BF_KEY]: String(msg.key ?? "").trim() }).then(() =>
      sendResponse({ ok: true }),
    );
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
