/**
 * Cetone Everyday extension popup.
 * Tabs: Home · Spending · Swap · Pay · Settings
 */

import { MeshWallet } from "@meshsdk/core";
import {
  createPasskeyWithPrf,
  createPaymentRequest,
  currentRpId,
  DEX_ADA_UNIT,
  deriveAccountsFromMasterSecret,
  detectPrfSupport,
  encodePaymentRequestUrl,
  formatDexAmount,
  listDexTokens,
  parseDexAmountToBase,
  PrfUnsupportedError,
  quoteSwap,
  restoreAccountsFromRecoveryCode,
  unlockPasskeyWithPrf,
  type DexToken,
} from "cetone-off-chain";
import QRCode from "qrcode";

declare const __CETONE_BF_KEY__: string;

const POPUP_BAKED_BF =
  typeof __CETONE_BF_KEY__ === "string" ? __CETONE_BF_KEY__.trim() : "";

const LOCAL_WEB_ORIGIN = "http://localhost:4200";
const PUBLIC_WEB_ORIGIN = "https://cetone-wallet.vercel.app";
const STORAGE_WEB_ORIGIN = "cetone_web_origin_v1";

type TabId =
  | "home"
  | "everyday"
  | "protected"
  | "swap"
  | "pay"
  | "activity"
  | "settings";

type ActivityItem = {
  id: string;
  at: number;
  title: string;
  amount?: string;
  txHash: string;
  kind: "send" | "swap" | "deposit" | "receive" | "setup" | "other";
};

interface PopupState {
  hasVault: boolean;
  hasPasswordVault: boolean;
  authMode: "passkey-prf" | "password-vault" | null;
  unlocked: boolean;
  everydayAddress: string | null;
  blockfrostKey: string;
  blockfrostBaked?: boolean;
  hasProtectedKeys?: boolean;
  approvedOrigins: string[];
  balanceAda: string | null;
  credentialId: string | null;
  webOrigin: string;
  pendingApproval: {
    id: string;
    kind: "connect" | "signTx" | "signData";
    origin: string;
    summary: string;
    detail?: string;
  } | null;
}

type ProtectedView = {
  registered: boolean;
  vaultExists: boolean;
  address: string | null;
  balanceAda: string | null;
  totalLovelace: string;
};

type SwapQuoteView = {
  venueLabel: string;
  amountOutHuman: string;
  minAmountOutHuman: string;
  priceImpactBps: number;
  feeLovelace: string;
};

const root = document.getElementById("root")!;
const shell = document.getElementById("shell")!;
const footNote = document.getElementById("foot-note");

let errorText: string | null = null;
let busyText: string | null = null;
let showRecovery = false;
let prfReason: string | null = null;
let waitingWebAuth = false;
let activeTab: TabId = "home";
let liveBalance: string | null = null;
let liveAssets: Array<{ unit: string; quantity: string; ticker: string }> = [];
let chainConnected: boolean | null = null;
let liveSpendingAddress: string | null = null;
let sendOpen = false;

function hasChain(state: PopupState): boolean {
  return Boolean(
    state.blockfrostKey ||
      state.blockfrostBaked ||
      POPUP_BAKED_BF ||
      chainConnected,
  );
}

function bfKeyFor(state: PopupState): string {
  return (state.blockfrostKey || POPUP_BAKED_BF).trim();
}

function parseAdaDisplay(label: string | null | undefined): number {
  if (!label) return 0;
  const n = Number(String(label).replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function formatPortfolioTotal(spending: string, protectedBal: string): string {
  const total = parseAdaDisplay(spending) + parseAdaDisplay(protectedBal);
  if (total <= 0 && spending === "- ADA" && protectedBal === "-") return "- ADA";
  return `${total.toFixed(2)} ADA`;
}

function activityDayLabel(at: number): string {
  const d = new Date(at);
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  if (sameDay) return "Today";
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "Yesterday";
  }
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function renderAppHead(state: PopupState): string {
  const chain = hasChain(state);
  const online =
    chainConnected === true || (chain && chainConnected !== false);
  const netLabel = !chain
    ? "Add Blockfrost key"
    : online
      ? "Preprod"
      : "Reconnecting...";
  const activityActive = activeTab === "activity";
  return `
    <header class="app-head">
      <div class="app-head-left">
        <span class="avatar" aria-hidden="true">
          <span></span><span></span><span></span><span></span>
        </span>
        <div>
          <h1>Cetone</h1>
          <p class="head-net ${online ? "" : "is-offline"}">${netLabel}</p>
        </div>
      </div>
      <div class="app-head-actions">
        <button type="button" class="icon-btn ${activityActive ? "is-active" : ""}" id="btn-head-activity" title="Activity" aria-label="Activity">
          ${icon('<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 1.5"/>')}
        </button>
        <button type="button" class="icon-btn" id="btn-head-settings" title="Settings" aria-label="Settings">
          ${icon('<circle cx="12" cy="12" r="3"/><path d="M12 4.5v2M12 17.5v2M4.5 12h2M17.5 12h2"/>')}
        </button>
        <button type="button" class="icon-btn" id="btn-head-receive" title="Copy Spending address" aria-label="Copy address">
          ${icon('<rect x="8" y="8" width="11" height="13" rx="1.5"/><path d="M6 15H5V5h10v1"/>')}
        </button>
      </div>
    </header>
  `;
}

function copyRowHtml(id: string, fullAddr: string, label = "Copy"): string {
  if (!fullAddr) return "";
  return `
    <div class="copy-row">
      <code class="copy-row-addr" title="${fullAddr}">${shortAddr(fullAddr)}</code>
      <button type="button" class="copy-row-btn" id="${id}" data-copy-addr="${fullAddr}">${label}</button>
    </div>
  `;
}

async function loadSwapTokensLocal(state: PopupState): Promise<void> {
  if (swapTokensLoading) return;
  swapTokensLoading = true;
  swapStatus = swapStatus || "Loading tokens...";
  const bf = bfKeyFor(state);
  if (!bf) {
    swapStatus = "Blockfrost key missing. Rebuild the extension.";
    swapTokensLoaded = true;
    swapTokensLoading = false;
    if (activeTab === "swap") void render();
    return;
  }
  try {
    const tokens = await listDexTokens({ blockfrost: bf, limit: 40 });
    if (!tokens.length) {
      throw new Error("No Preprod swap tokens found.");
    }
    swapTokens = tokens;
    swapTokensLoaded = true;
    swapStatus = "";
    if (!swapTokenOut) {
      const prefer =
        tokens.find((t) => /usdcx/i.test(t.ticker)) ??
        tokens.find((t) => t.unit !== DEX_ADA_UNIT);
      if (prefer) swapTokenOut = prefer.unit;
    }
    if (!findToken(swapTokenIn)) swapTokenIn = DEX_ADA_UNIT;
  } catch (err) {
    swapTokensLoaded = true;
    swapStatus = err instanceof Error ? err.message : String(err);
  } finally {
    swapTokensLoading = false;
    if (activeTab === "swap") void render();
  }
}

async function loadActivity(force: boolean): Promise<void> {
  if (activityLoading) return;
  if (activityLoaded && !force) return;
  activityLoading = true;
  try {
    const res = await sendMsg<{ ok: boolean; error?: string; items?: ActivityItem[] }>(
      { type: "POPUP_GET_ACTIVITY" },
    );
    activityLoaded = true;
    if (res.ok && res.items) {
      activityItems = res.items;
    } else {
      activityItems = [];
    }
  } catch {
    activityItems = [];
    activityLoaded = true;
  } finally {
    activityLoading = false;
    if (activeTab === "activity") void render();
  }
}

let swapTokens: DexToken[] = [];
let swapTokensLoaded = false;
let swapTokensLoading = false;
let swapTokenIn = DEX_ADA_UNIT;
let swapTokenOut = "";
let swapAmount = "";
let swapQuote: SwapQuoteView | null = null;
let swapStatus = "";

let payAmount = "";
let payNote = "";
let payUrl = "";
let payQr = "";
let payStatus = "";

let protectedView: ProtectedView | null = null;
let protectedLoading = false;
let protectedFetched = false;
let protectedDepositAmt = "";
let protectedSetupAmt = "3";
let protectedStatus = "";

let activityItems: ActivityItem[] = [];
let activityLoading = false;
let activityLoaded = false;
let activityFilter: "all" | ActivityItem["kind"] = "all";

function isPortClosedError(message: string): boolean {
  return /message port closed|receiving end does not exist/i.test(message);
}

async function sendMsgOnce<T>(msg: Record<string, unknown>): Promise<T> {
  const response = (await chrome.runtime.sendMessage(msg)) as T | undefined;
  if (response == null) {
    throw new Error(
      "No response from extension worker. Try reloading the extension.",
    );
  }
  return response;
}

async function sendMsg<T>(msg: Record<string, unknown>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 200 * attempt));
        try {
          await chrome.runtime.sendMessage({ type: "POPUP_PING" });
        } catch {
          /* wake */
        }
      }
      return await sendMsgOnce<T>(msg);
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      if (!isPortClosedError(message) && !/no response/i.test(message)) {
        throw err;
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Extension worker did not respond.");
}

function shortAddr(addr: string): string {
  if (addr.length < 20) return addr;
  return `${addr.slice(0, 10)}…${addr.slice(-8)}`;
}

function icon(paths: string): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">${paths}</svg>`;
}

function markHtml(): string {
  return `<div class="unlock-mark" aria-hidden="true"><span></span><span></span><span></span><span></span></div>`;
}

async function deriveEverydayAddress(words: string[]): Promise<string> {
  const wallet = new MeshWallet({
    networkId: 0,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet.getChangeAddress();
}

async function installSession(opts: {
  words: string[];
  address: string;
  credentialId?: string;
  authMode: "passkey-prf" | "password-vault";
  password?: string;
  pqPublicKeyHex?: string;
  pqSecretKeyHex?: string;
}): Promise<void> {
  const res = await sendMsg<{ ok: boolean; error?: string }>({
    type: "POPUP_SET_SESSION",
    words: opts.words,
    address: opts.address,
    credentialId: opts.credentialId,
    authMode: opts.authMode,
    password: opts.password,
    pqPublicKeyHex: opts.pqPublicKeyHex,
    pqSecretKeyHex: opts.pqSecretKeyHex,
  });
  if (!res.ok) throw new Error(res.error ?? "Failed to unlock extension");
}

async function openWalletOnWeb(pane?: string): Promise<void> {
  const state = await sendMsg<PopupState>({ type: "POPUP_GET_STATE" });
  const base = state.webOrigin.replace(/\/$/, "");
  const url = pane
    ? `${base}/?pane=${encodeURIComponent(pane)}#wallet`
    : `${base}/#wallet`;
  await chrome.tabs.create({ url, active: true });
}

async function unlockFromPrf(
  kind: "create" | "sign-in",
  credentialId?: string | null,
): Promise<void> {
  errorText = null;
  busyText =
    kind === "create" ? "Creating passkey..." : "Waiting for passkey...";
  renderBusy();
  try {
    const rpId = currentRpId();
    const result =
      kind === "create"
        ? await createPasskeyWithPrf({
            rpId,
            rpName: "Cetone Everyday",
            displayName: "Cetone Everyday",
          })
        : await unlockPasskeyWithPrf({
            rpId,
            ...(credentialId ? { credentialId } : {}),
          });

    busyText = "Deriving Everyday account...";
    renderBusy();

    let accounts;
    try {
      accounts = deriveAccountsFromMasterSecret(result.prfOutput);
    } finally {
      result.prfOutput.fill(0);
    }
    const words = [...accounts.everydayWords];
    const pqPublicKeyHex = accounts.pqKeyPair.publicKeyHex;
    const pqSecretKeyHex = accounts.pqKeyPair.secretKeyHex;
    accounts.wipe();
    const address = await deriveEverydayAddress(words);
    await installSession({
      words,
      address,
      credentialId: result.credentialId,
      authMode: "passkey-prf",
      pqPublicKeyHex,
      pqSecretKeyHex,
    });
    activeTab = "home";
  } catch (err) {
    if (err instanceof PrfUnsupportedError) {
      prfReason = err.message;
      showRecovery = true;
    } else {
      errorText = err instanceof Error ? err.message : String(err);
    }
  } finally {
    busyText = null;
    await render();
  }
}

function websiteOriginChoice(origin: string): "hosted" | "local" {
  const o = origin.replace(/\/$/, "");
  if (o.includes("localhost") || o.includes("127.0.0.1")) return "local";
  return "hosted";
}

function websiteOriginPickerHtml(current: string): string {
  const choice = websiteOriginChoice(current);
  return `
    <div class="origin-pick" role="group" aria-label="Cetone website">
      <button type="button" class="origin-pick-btn ${choice === "hosted" ? "is-on" : ""}" id="btn-origin-hosted">
        Hosted
      </button>
      <button type="button" class="origin-pick-btn ${choice === "local" ? "is-on" : ""}" id="btn-origin-local">
        Localhost
      </button>
    </div>
    <p class="form-status origin-pick-url"><code>${current.replace(/\/$/, "")}</code></p>
  `;
}

async function setWebsiteOrigin(origin: string): Promise<boolean> {
  const clean = origin.trim().replace(/\/$/, "");
  try {
    await chrome.storage.local.set({ [STORAGE_WEB_ORIGIN]: clean });
  } catch {
    /* worker write is the fallback */
  }
  const res = await sendMsg<{ ok: boolean; error?: string }>({
    type: "POPUP_SET_WEB_ORIGIN",
    origin: clean,
  });
  if (!res.ok) {
    errorText = res.error ?? "Cannot use that website.";
    return false;
  }
  return true;
}

function bindWebsiteOriginPicker(scope: ParentNode): void {
  const hosted = scope.querySelector("#btn-origin-hosted");
  const local = scope.querySelector("#btn-origin-local");
  hosted?.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    errorText = null;
    const ok = await setWebsiteOrigin(PUBLIC_WEB_ORIGIN);
    if (!ok) errorText = errorText ?? "Could not switch to the hosted site.";
    await render();
  });
  local?.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    errorText = null;
    const ok = await setWebsiteOrigin(LOCAL_WEB_ORIGIN);
    if (!ok) errorText = errorText ?? "Could not switch to localhost.";
    await render();
  });
}

async function unlockViaWebsite(webOrigin: string): Promise<void> {
  errorText = null;
  const origin = webOrigin.replace(/\/$/, "");
  const saved = await setWebsiteOrigin(origin);
  if (!saved) {
    await render();
    return;
  }
  waitingWebAuth = true;
  const base = origin;
  await chrome.tabs.create({
    url: `${base}/?cetone_ext_auth=1#wallet`,
    active: true,
  });
  await render();

  const started = Date.now();
  while (Date.now() - started < 120_000) {
    await new Promise((r) => setTimeout(r, 800));
    try {
      const state = await sendMsg<PopupState>({ type: "POPUP_GET_STATE" });
      if (state.unlocked) {
        waitingWebAuth = false;
        activeTab = "home";
        await render();
        return;
      }
    } catch {
      /* keep polling */
    }
  }
  waitingWebAuth = false;
  errorText =
    "Timed out waiting for website passkey. Keep the Cetone tab open and try again.";
  await render();
}

function renderBusy() {
  shell.classList.remove("is-app");
  if (footNote) footNote.classList.remove("hidden");
  root.innerHTML = `
    <div class="busy">
      <div class="spinner" aria-hidden="true"></div>
      <h2 style="margin:0 0 8px;font-size:16px;font-weight:650">${busyText ?? "Working..."}</h2>
      <p style="margin:0;color:var(--dim);font-size:13px">Approve the passkey prompt if your device asks.</p>
    </div>
  `;
}

function appendRecoveryForm(parent: HTMLElement) {
  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <label for="rec-code">Recovery code (CTN1-...)</label>
    <textarea id="rec-code" placeholder="CTN1-..."></textarea>
    <label for="new-pass">Encryption password</label>
    <input id="new-pass" type="password" placeholder="••••••••" />
    <div class="row">
      <button class="btn btn-primary" id="btn-restore">Restore Everyday</button>
    </div>
    <p class="page-sub">Paste the same <code>CTN1-...</code> from the Cetone website.</p>
  `;
  parent.appendChild(wrap);
  wrap.querySelector("#btn-restore")!.addEventListener("click", async () => {
    errorText = null;
    busyText = "Restoring from recovery code...";
    renderBusy();
    try {
      const recoveryCode = (
        wrap.querySelector("#rec-code") as HTMLTextAreaElement
      ).value;
      const password = (wrap.querySelector("#new-pass") as HTMLInputElement)
        .value;
      const accounts = restoreAccountsFromRecoveryCode(recoveryCode.trim());
      const words = [...accounts.everydayWords];
      const pqPublicKeyHex = accounts.pqKeyPair.publicKeyHex;
      const pqSecretKeyHex = accounts.pqKeyPair.secretKeyHex;
      accounts.wipe();
      const address = await deriveEverydayAddress(words);
      await installSession({
        words,
        address,
        authMode: "password-vault",
        password,
        pqPublicKeyHex,
        pqSecretKeyHex,
      });
      activeTab = "home";
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      busyText = null;
      await render();
    }
  });
}

function setTopbar(_unlocked: boolean, live: boolean) {
  const pill = document.getElementById("topbar-pill");
  if (pill) {
    pill.textContent = live ? "Preprod" : "Offline";
    pill.classList.toggle("is-live", live);
  }
}

function tabBarHtml(): string {
  const tabs: Array<{ id: TabId; label: string; path: string }> = [
    {
      id: "home",
      label: "Home",
      path: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1v-9.5Z"/>',
    },
    {
      id: "everyday",
      label: "Spending",
      path: '<rect x="4" y="6" width="16" height="12" rx="2.5"/><path d="M4 10h16"/>',
    },
    {
      id: "protected",
      label: "Protected",
      path: '<path d="M12 3 5 6.5v5.2c0 4.1 2.8 7.2 7 8.3 4.2-1.1 7-4.2 7-8.3V6.5L12 3Z"/>',
    },
    {
      id: "swap",
      label: "Swap",
      path: '<path d="M7 8h11l-2.5-2.5M17 16H6l2.5 2.5"/>',
    },
    {
      id: "pay",
      label: "Pay",
      path: '<rect x="4" y="6" width="16" height="12" rx="2"/><path d="M4 10h16"/><path d="M8 14h4"/>',
    },
  ];
  return `<nav class="tabbar" aria-label="Wallet">${tabs
    .map(
      (t) => `
    <button class="tab ${activeTab === t.id ? "is-active" : ""}" data-tab="${t.id}" type="button">
      ${icon(t.path)}
      <span>${t.label}</span>
    </button>`,
    )
    .join("")}</nav>`;
}

function findToken(unit: string): DexToken | undefined {
  return swapTokens.find((t) => t.unit === unit);
}

function tokenOptionsHtml(selected: string): string {
  if (!swapTokens.length) {
    return `<option value="">Loading tokens...</option>`;
  }
  return swapTokens
    .map(
      (t) =>
        `<option value="${t.unit}" ${t.unit === selected ? "selected" : ""}>${t.ticker}</option>`,
    )
    .join("");
}

function bindTabBar(app: HTMLElement) {
  app.querySelectorAll("[data-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      activeTab = (el as HTMLElement).dataset.tab as TabId;
      sendOpen = false;
      render();
    });
  });
}

function renderAssetsListHtml(): string {
  if (!liveAssets.length) return "";
  const rows = liveAssets
    .slice(0, 12)
    .map(
      (a) =>
        `<li class="asset-row"><span class="asset-ticker">${a.ticker}</span><span class="asset-qty">${a.quantity}</span></li>`,
    )
    .join("");
  return `
    <div class="card" style="margin-top:12px">
      <label>Tokens</label>
      <ul class="asset-list">${rows}</ul>
    </div>`;
}

function refreshBalanceUi(scope?: ParentNode) {
  void sendMsg<{
    ok: boolean;
    balanceAda: string | null;
    connected?: boolean;
    hasKey?: boolean;
    assets?: Array<{ unit: string; quantity: string; ticker: string }>;
    address?: string | null;
  }>({
    type: "POPUP_GET_BALANCE",
  })
    .then((bal) => {
      const prevBal = liveBalance;
      const prevConn = chainConnected;
      const prevAssets = liveAssets.length;
      if (bal?.connected != null) chainConnected = bal.connected;
      if (bal?.address) liveSpendingAddress = bal.address;
      if (Array.isArray(bal?.assets)) liveAssets = bal.assets;
      if (bal?.balanceAda) {
        liveBalance = bal.balanceAda;
      } else if (bal?.connected || bal?.hasKey) {
        liveBalance = "0.00 ADA";
      }
      const page = scope ?? document.getElementById("page");
      if (page && liveBalance) {
        page.querySelectorAll("[data-spending-balance], [data-balance]").forEach(
          (n) => {
            n.textContent = liveBalance;
          },
        );
        const prot =
          protectedView?.balanceAda ??
          (protectedView?.vaultExists ? "0.00 ADA" : "0");
        const totalEl = page.querySelector("[data-total]");
        if (totalEl) {
          totalEl.textContent = formatPortfolioTotal(liveBalance, prot);
        }
      }
      if (
        liveBalance !== prevBal ||
        chainConnected !== prevConn ||
        liveAssets.length !== prevAssets
      ) {
        void render();
      }
    })
    .catch(() => {
      chainConnected = false;
      void render();
    });
}

async function loadProtectedState(force: boolean): Promise<void> {
  if (protectedLoading) return;
  if (protectedFetched && !force) return;
  protectedLoading = true;
  try {
    const res = await sendMsg<{
      ok: boolean;
      error?: string;
      registered?: boolean;
      vaultExists?: boolean;
      address?: string | null;
      balanceAda?: string | null;
      totalLovelace?: string;
    }>({ type: "POPUP_PROTECTED_STATE" });
    protectedFetched = true;
    if (!res.ok) {
      protectedStatus = res.error ?? "Could not load Protected.";
      return;
    }
    protectedView = {
      registered: Boolean(res.registered),
      vaultExists: Boolean(res.vaultExists),
      address: res.address ?? null,
      balanceAda: res.balanceAda ?? null,
      totalLovelace: res.totalLovelace ?? "0",
    };
  } catch (err) {
    protectedFetched = true;
    protectedStatus = err instanceof Error ? err.message : String(err);
  } finally {
    protectedLoading = false;
    if (activeTab === "home" || activeTab === "protected") {
      void render();
    }
  }
}

function renderHome(state: PopupState): string {
  const spending = liveBalance ?? state.balanceAda ?? "0.00 ADA";
  const protBal =
    protectedView?.balanceAda ??
    (protectedLoading ? "..." : protectedView?.vaultExists ? "0.00 ADA" : "Not set up");
  const total = formatPortfolioTotal(spending, protBal);
  const addr = state.everydayAddress ?? "";
  const protAddr = protectedView?.address ?? "";
  return `
    <div class="portfolio">
      <p class="portfolio-label">Total balance</p>
      <p class="portfolio-total" data-total>${total}</p>
    </div>

    <div class="account-pair">
      <button type="button" class="account-card is-spending" data-goto="everyday">
        <span class="account-tag">Spending</span>
        <strong class="account-bal" data-spending-balance>${spending}</strong>
        <em>dApps · fees · swaps</em>
        <code>${shortAddr(addr)}</code>
      </button>
      <button type="button" class="account-card is-protected" data-goto="protected">
        <span class="account-tag">Protected</span>
        <strong class="account-bal">${protectedView?.vaultExists ? protBal : "Set up"}</strong>
        <em>${protectedView?.vaultExists ? "Long-term vault" : "Create your vault"}</em>
        <code>${protAddr ? shortAddr(protAddr) : "Tap to open"}</code>
      </button>
    </div>

    <div class="actions">
      <button type="button" class="action" id="act-receive">
        <span class="action-ico">${icon('<path d="M12 4v12M8 12l4 4 4-4M5 19h14"/>')}</span>
        <span>Receive</span>
      </button>
      <button type="button" class="action" id="act-send">
        <span class="action-ico">${icon('<path d="M12 20V8M8 12l4-4 4 4M5 5h14"/>')}</span>
        <span>Send</span>
      </button>
      <button type="button" class="action" id="act-swap">
        <span class="action-ico">${icon('<path d="M7 8h11l-2.5-2.5M17 16H6l2.5 2.5"/>')}</span>
        <span>Swap</span>
      </button>
      <button type="button" class="action" id="act-deposit-prot">
        <span class="action-ico">${icon('<path d="M12 4v12M5 11l7 7 7-7"/>')}</span>
        <span>To Protected</span>
      </button>
    </div>

    <div class="card home-copy">
      <label>Spending address</label>
      ${copyRowHtml("btn-copy-home", addr)}
      ${
        liveSpendingAddress && addr && liveSpendingAddress !== addr
          ? `<p class="warn" style="margin-top:8px;font-size:12px">Chain address differs from saved session. Use Settings → Sync from website.</p>`
          : ""
      }
    </div>
    ${renderAssetsListHtml()}
  `;
}

function renderActivity(_state: PopupState): string {
  const filtered =
    activityFilter === "all"
      ? activityItems
      : activityItems.filter((a) => a.kind === activityFilter);
  const chips: Array<[typeof activityFilter, string]> = [
    ["all", "All"],
    ["send", "Send"],
    ["receive", "Receive"],
    ["swap", "Swap"],
    ["deposit", "Deposit"],
  ];
  const groups = new Map<string, ActivityItem[]>();
  for (const item of filtered) {
    const day = activityDayLabel(item.at);
    const list = groups.get(day) ?? [];
    list.push(item);
    groups.set(day, list);
  }
  return `
    <h1 class="page-title">Activity</h1>
    <p class="page-sub">Recent Spending transactions on Preprod.</p>

    <div class="activity-chips">
      ${chips
        .map(
          ([id, label]) =>
            `<button type="button" class="activity-chip ${activityFilter === id ? "is-active" : ""}" data-activity-filter="${id}">${label}</button>`,
        )
        .join("")}
    </div>

    ${
      activityLoading
        ? `<p class="form-status">Loading activity...</p>`
        : filtered.length === 0
          ? `<div class="activity-empty">
              <strong>No transactions yet</strong>
              <p>Send, swap, or deposit to Protected. They show up here.</p>
            </div>`
          : [...groups.entries()]
              .map(
                ([day, items]) => `
              <section class="activity-day">
                <h3 class="activity-day-label">${day}</h3>
                <ul class="activity-list">
                  ${items
                    .map(
                      (item) => `
                    <li class="activity-item">
                      <div>
                        <strong>${item.title}</strong>
                        <em>${item.txHash.slice(0, 10)}...${item.txHash.slice(-6)}</em>
                      </div>
                      <div class="activity-item-right">
                        ${item.amount ? `<strong>${item.amount}</strong>` : ""}
                        <em>${new Date(item.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</em>
                      </div>
                    </li>`,
                    )
                    .join("")}
                </ul>
              </section>`,
              )
              .join("")
    }
  `;
}

function renderEveryday(state: PopupState): string {
  const bal = liveBalance ?? state.balanceAda ?? "- ADA";
  const addr = state.everydayAddress ?? "";
  return `
    <h1 class="page-title">Spending</h1>
    <p class="page-sub">Your day-to-day balance for fees, dApps, and swaps.</p>

    <div class="hero" style="padding-top:8px;text-align:left">
      <p class="hero-balance" style="font-size:34px" data-balance>${bal}</p>
      ${copyRowHtml("btn-copy-spend", addr)}
    </div>

    <div class="actions" style="margin-top:16px">
      <button type="button" class="action" id="act-receive">
        <span class="action-ico">${icon('<path d="M12 4v12M8 12l4 4 4-4M5 19h14"/>')}</span>
        <span>Receive</span>
      </button>
      <button type="button" class="action" id="btn-toggle-send">
        <span class="action-ico">${icon('<path d="M12 20V8M8 12l4-4 4 4M5 5h14"/>')}</span>
        <span>${sendOpen ? "Close" : "Send"}</span>
      </button>
      <button type="button" class="action" id="btn-stake">
        <span class="action-ico">${icon('<path d="M12 3v18M7 8l5-5 5 5M7 16l5 5 5-5"/>')}</span>
        <span>Stake</span>
      </button>
      <button type="button" class="action" id="btn-pay">
        <span class="action-ico">${icon('<rect x="4" y="6" width="16" height="12" rx="2"/><path d="M4 10h16"/>')}</span>
        <span>Pay</span>
      </button>
    </div>

    <div id="send-box" class="card send-panel ${sendOpen ? "" : "hidden"}">
      <h2>Send ADA</h2>
      <label for="send-to">To address</label>
      <textarea id="send-to" placeholder="addr_test1..."></textarea>
      <label for="send-amt">Amount (ADA)</label>
      <input id="send-amt" type="text" inputmode="decimal" placeholder="1.0" />
      <div class="row">
        <button type="button" class="btn btn-primary" id="btn-send">Send</button>
      </div>
    </div>

    ${renderAssetsListHtml()}

    <div class="seg"><div class="seg-tabs"><span class="seg-tab is-active" style="cursor:default;border:0">Connected sites</span></div></div>
    <div class="card" style="margin-top:0">
      <p>${
        state.approvedOrigins.length
          ? state.approvedOrigins.map((o) => `<code>${o}</code>`).join("<br/>")
          : "No sites yet. dApps connect with <code>window.cardano.cetone</code>."
      }</p>
    </div>
  `;
}

function renderProtected(state: PopupState): string {
  const view = protectedView;
  const bal = view?.balanceAda ?? (protectedLoading ? "Loading..." : "- ADA");
  const addr = view?.address ?? "";
  if (!state.hasProtectedKeys && !view) {
    return `
      <h1 class="page-title">Protected</h1>
      <p class="page-sub">Unlock again with passkey or recovery to load Protected keys.</p>
      <div class="card">
        <p>Protected uses your post-quantum vault. Re-unlock once so this wallet can manage it.</p>
      </div>
    `;
  }
  if (protectedLoading && !view) {
    return `
      <h1 class="page-title">Protected</h1>
      <p class="page-sub">Loading vault...</p>
    `;
  }
  if (!view?.vaultExists) {
    return `
      <h1 class="page-title">Protected</h1>
      <p class="page-sub">Create your long-term vault from Spending.</p>
      <div class="card">
        <h2>Set up vault</h2>
        <p>Mints your Protected wallet NFT on Preprod. Needs a few ADA for deposits and fees.</p>
        <label for="prot-setup-amt">Initial amount (ADA)</label>
        <input id="prot-setup-amt" type="text" inputmode="decimal" value="${protectedSetupAmt}" placeholder="3" />
        <div class="stack">
          <button type="button" class="btn btn-primary" id="btn-prot-setup">Create Protected</button>
        </div>
        ${protectedStatus ? `<p class="form-status">${protectedStatus}</p>` : ""}
      </div>
      <div class="feature-grid" style="margin-top:12px">
        <button type="button" class="feature" id="btn-streams">
          <strong>Streams</strong>
          <span>Open on website</span>
        </button>
      </div>
    `;
  }
  return `
    <h1 class="page-title">Protected</h1>
    <p class="page-sub">Long-term vault. Deposit from Spending anytime.</p>

    <div class="hero" style="padding-top:8px;text-align:left">
      <p class="hero-balance" style="font-size:34px">${bal}</p>
      ${addr ? copyRowHtml("btn-copy-prot", addr) : ""}
    </div>

    <div class="card">
      <h2>Deposit from Spending</h2>
      <p>Sends ADA from Spending to your Protected address.</p>
      <label for="prot-dep-amt">Amount (ADA)</label>
      <input id="prot-dep-amt" type="text" inputmode="decimal" placeholder="5" value="${protectedDepositAmt}" />
      <div class="stack">
        <button type="button" class="btn btn-primary" id="btn-prot-deposit">Deposit</button>
        <button type="button" class="btn" id="btn-prot-refresh">Refresh</button>
      </div>
      ${protectedStatus ? `<p class="form-status">${protectedStatus}</p>` : ""}
    </div>

    <div class="feature-grid" style="margin-top:12px">
      <button type="button" class="feature" id="btn-streams">
        <strong>Streams</strong>
        <span>Open on website</span>
      </button>
    </div>
  `;
}

function renderSwap(state: PopupState): string {
  const outHuman = swapQuote?.amountOutHuman ?? "";
  const quoteReady = Boolean(swapQuote);
  return `
    <h1 class="page-title">Swap</h1>
    <p class="page-sub">Minswap V2 on Preprod from your Spending balance.</p>

    <div class="swap-card">
      <div class="swap-leg">
        <div class="swap-leg-top">
          <span>You pay</span>
          <select id="swap-in" aria-label="Token to sell">${tokenOptionsHtml(swapTokenIn)}</select>
        </div>
        <input id="swap-amt" type="text" inputmode="decimal" placeholder="0.0" value="${swapAmount}" />
      </div>

      <button type="button" class="swap-flip" id="swap-flip" aria-label="Flip tokens">
        ${icon('<path d="M7 8h11l-2.5-2.5M17 16H6l2.5 2.5"/>')}
      </button>

      <div class="swap-leg">
        <div class="swap-leg-top">
          <span>You get</span>
          <select id="swap-out" aria-label="Token to buy">${tokenOptionsHtml(swapTokenOut)}</select>
        </div>
        <input id="swap-out-amt" type="text" readonly placeholder="Quote" value="${outHuman}" />
      </div>

      ${
        quoteReady
          ? `<div class="quote-meta">
              <div><span>Route</span><strong>${swapQuote!.venueLabel}</strong></div>
              <div><span>Min received</span><strong>${swapQuote!.minAmountOutHuman}</strong></div>
              <div><span>Impact</span><strong>${(swapQuote!.priceImpactBps / 100).toFixed(2)}%</strong></div>
            </div>`
          : ""
      }

      ${swapStatus ? `<p class="form-status">${swapStatus}</p>` : ""}

      <div class="stack" style="margin-top:14px">
        <button type="button" class="btn" id="btn-swap-quote" ${hasChain(state) ? "" : "disabled"}>Get quote</button>
        <button type="button" class="btn btn-primary" id="btn-swap-go" ${quoteReady ? "" : "disabled"}>Swap</button>
      </div>
    </div>
  `;
}

function renderPay(state: PopupState): string {
  const addr = state.everydayAddress ?? "";
  return `
    <h1 class="page-title">Pay</h1>
    <p class="page-sub">Build a payment link for your Spending address.</p>

    <div class="card">
      <label>Receiving address</label>
      <div class="mono">${addr || "Unlock to load address"}</div>
      <label for="pay-amt">Amount (ADA)</label>
      <input id="pay-amt" type="text" inputmode="decimal" placeholder="10" value="${payAmount}" />
      <label for="pay-note">Note (optional)</label>
      <input id="pay-note" type="text" placeholder="Invoice #42" value="${payNote.replace(/"/g, "&quot;")}" />
      <div class="stack">
        <button type="button" class="btn btn-primary" id="btn-pay-create" ${addr ? "" : "disabled"}>Create link</button>
      </div>
      ${payStatus ? `<p class="form-status">${payStatus}</p>` : ""}
    </div>

    ${
      payUrl
        ? `<div class="card pay-result">
            ${payQr ? `<img class="pay-qr" src="${payQr}" alt="Payment QR" />` : ""}
            <label>Payment link</label>
            <div class="mono" id="pay-url">${payUrl}</div>
            <div class="stack">
              <button type="button" class="btn btn-primary" id="btn-pay-copy">Copy link</button>
            </div>
          </div>`
        : ""
    }
  `;
}

function renderSettings(state: PopupState): string {
  return `
    <h1 class="page-title">Settings</h1>
    <p class="page-sub">Network, website, and lock.</p>

    <div class="card">
      <h2>Network</h2>
      <p>${
        state.blockfrostBaked
          ? "Blockfrost Preprod is connected from your project env. Override only if needed."
          : "Add a Blockfrost Preprod project ID, or rebuild with VITE_BLOCKFROST_PROJECT_ID set."
      }</p>
      <label for="bf-key">Project ID${state.blockfrostBaked ? " (override)" : ""}</label>
      <input id="bf-key" type="password" value="${state.blockfrostKey}" placeholder="preprod..." autocomplete="off" />
      <div class="row">
        <button type="button" class="btn btn-primary" id="btn-save">Save</button>
      </div>
      <p class="form-status">${hasChain(state) ? "Preprod ready" : "Offline until a key is set"}</p>
    </div>

    <div class="card">
      <h2>Website wallet</h2>
      <p>
        Link the same passkey as the Cetone site. Use the hosted wallet or a local
        <code>just frontend</code> tab. Passkeys are bound to that origin.
      </p>
      ${websiteOriginPickerHtml(state.webOrigin)}
      <div class="stack">
        <button type="button" class="btn btn-primary" id="btn-sync-website">
          Sign in via website
        </button>
        <button type="button" class="btn" id="btn-open-operate">Open website</button>
        <button type="button" class="btn" id="btn-streams">Open Streams</button>
      </div>
      <p class="form-status">
        Or on the site: Settings → Chrome extension → Link extension (while logged in).
      </p>
    </div>

    <div class="card">
      <h2>Security</h2>
      <p>Auth: <code>${state.authMode ?? "-"}</code></p>
      <div class="stack">
        <button type="button" class="btn btn-danger" id="btn-lock">Lock wallet</button>
      </div>
    </div>
  `;
}

function bindUnlocked(page: HTMLElement, state: PopupState) {
  const copySpending = async () => {
    if (!state.everydayAddress) return;
    await navigator.clipboard.writeText(state.everydayAddress);
  };

  page.querySelectorAll("[data-copy-addr]").forEach((el) => {
    el.addEventListener("click", async () => {
      const addr = (el as HTMLElement).dataset.copyAddr;
      if (!addr) return;
      await navigator.clipboard.writeText(addr);
      const btn = el as HTMLButtonElement;
      const prev = btn.textContent;
      btn.textContent = "Copied";
      window.setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    });
  });

  const flashCopied = (el: Element | null) => {
    if (!el) return;
    const prev = el.textContent;
    el.textContent = "Copied";
    window.setTimeout(() => {
      el.textContent = prev;
    }, 1200);
  };

  page.querySelector("#btn-head-receive")?.addEventListener("click", async () => {
    await copySpending();
  });
  page.querySelector("#btn-head-activity")?.addEventListener("click", () => {
    activeTab = "activity";
    activityLoaded = false;
    render();
  });
  page.querySelector("#btn-head-settings")?.addEventListener("click", () => {
    activeTab = "settings";
    render();
  });
  page.querySelector("#btn-sync-website")?.addEventListener("click", () => {
    void unlockViaWebsite(state.webOrigin);
  });
  page.querySelector("#act-receive")?.addEventListener("click", async () => {
    await copySpending();
    flashCopied(page.querySelector("#act-receive span:last-child"));
  });
  page.querySelector("#act-send")?.addEventListener("click", () => {
    activeTab = "everyday";
    sendOpen = true;
    render();
  });
  page.querySelector("#act-swap")?.addEventListener("click", () => {
    activeTab = "swap";
    render();
  });
  page.querySelector("#act-deposit-prot")?.addEventListener("click", () => {
    activeTab = "protected";
    render();
  });

  page.querySelectorAll("[data-goto]").forEach((el) => {
    el.addEventListener("click", () => {
      activeTab = (el as HTMLElement).dataset.goto as TabId;
      render();
    });
  });

  page.querySelector("#btn-toggle-send")?.addEventListener("click", () => {
    sendOpen = !sendOpen;
    render();
  });

  page.querySelector("#btn-send")?.addEventListener("click", async () => {
    errorText = null;
    const to = (page.querySelector("#send-to") as HTMLTextAreaElement)?.value;
    const amountAda = (page.querySelector("#send-amt") as HTMLInputElement)
      ?.value;
    busyText = "Sending...";
    renderBusy();
    try {
      const res = await sendMsg<{ ok: boolean; error?: string; txHash?: string }>(
        {
          type: "POPUP_SEND_ADA",
          to,
          amountAda,
        },
      );
      if (!res.ok) throw new Error(res.error ?? "Send failed");
      errorText = null;
      busyText = null;
      sendOpen = false;
      await render();
      const ok = document.createElement("div");
      ok.className = "ok-banner";
      ok.textContent = `Sent. Tx: ${res.txHash}`;
      page.prepend(ok);
    } catch (err) {
      busyText = null;
      errorText = err instanceof Error ? err.message : String(err);
      await render();
    }
  });

  page.querySelector("#btn-pay")?.addEventListener("click", () => {
    activeTab = "pay";
    render();
  });

  const syncSwapFields = () => {
    const inEl = page.querySelector("#swap-in") as HTMLSelectElement | null;
    const outEl = page.querySelector("#swap-out") as HTMLSelectElement | null;
    const amtEl = page.querySelector("#swap-amt") as HTMLInputElement | null;
    if (inEl) swapTokenIn = inEl.value;
    if (outEl) swapTokenOut = outEl.value;
    if (amtEl) swapAmount = amtEl.value.trim();
  };

  page.querySelector("#swap-in")?.addEventListener("change", () => {
    syncSwapFields();
    swapQuote = null;
    swapStatus = "";
  });
  page.querySelector("#swap-out")?.addEventListener("change", () => {
    syncSwapFields();
    swapQuote = null;
    swapStatus = "";
  });
  page.querySelector("#swap-amt")?.addEventListener("input", () => {
    syncSwapFields();
    swapQuote = null;
  });

  page.querySelector("#swap-flip")?.addEventListener("click", () => {
    syncSwapFields();
    const nextIn = swapTokenOut || DEX_ADA_UNIT;
    const nextOut = swapTokenIn;
    swapTokenIn = nextIn;
    swapTokenOut = nextOut;
    swapQuote = null;
    swapStatus = "";
    render();
  });

  page.querySelector("#btn-swap-quote")?.addEventListener("click", async () => {
    errorText = null;
    syncSwapFields();
    try {
      const inTok = findToken(swapTokenIn);
      const outTok = findToken(swapTokenOut);
      if (!outTok) throw new Error("Pick a token to receive.");
      if (!swapAmount) throw new Error("Enter an amount to swap.");
      if (swapTokenIn === swapTokenOut) {
        throw new Error("Pick two different tokens.");
      }
      const amountIn = parseDexAmountToBase(
        swapAmount,
        inTok?.decimals ?? 6,
      ).toString();
      swapStatus = "Fetching quote...";
      await render();
      const bf = bfKeyFor(state);
      if (!bf) throw new Error("Blockfrost key missing.");
      const quote = await quoteSwap({
        blockfrost: bf,
        tokenIn: swapTokenIn,
        tokenOut: swapTokenOut,
        amountIn: BigInt(amountIn),
        slippageBps: 100,
        preferredDex: "auto",
      });
      const best = quote.best;
      if (!best) {
        throw new Error("No Preprod pool for this pair.");
      }
      swapQuote = {
        venueLabel: best.venueLabel,
        amountOutHuman: formatDexAmount(best.amountOut, outTok.decimals),
        minAmountOutHuman: formatDexAmount(best.minAmountOut, outTok.decimals),
        priceImpactBps: best.priceImpactBps,
        feeLovelace: best.feeLovelace.toString(),
      };
      swapStatus = "";
    } catch (err) {
      swapQuote = null;
      swapStatus = "";
      errorText = err instanceof Error ? err.message : String(err);
    }
    await render();
  });

  page.querySelector("#btn-swap-go")?.addEventListener("click", async () => {
    errorText = null;
    syncSwapFields();
    if (!swapQuote) {
      errorText = "Get a quote first.";
      await render();
      return;
    }
    try {
      const inTok = findToken(swapTokenIn);
      const amountIn = parseDexAmountToBase(
        swapAmount,
        inTok?.decimals ?? 6,
      ).toString();
      busyText = "Submitting swap...";
      renderBusy();
      const res = await sendMsg<{
        ok: boolean;
        error?: string;
        txHash?: string;
        venueLabel?: string;
      }>({
        type: "POPUP_DEX_SWAP",
        tokenIn: swapTokenIn,
        tokenOut: swapTokenOut,
        amountIn,
        slippageBps: 100,
      });
      if (!res.ok) throw new Error(res.error ?? "Swap failed");
      busyText = null;
      swapQuote = null;
      swapAmount = "";
      swapStatus = `Submitted via ${res.venueLabel ?? "Minswap"}. Tx: ${res.txHash}`;
      await render();
    } catch (err) {
      busyText = null;
      errorText = err instanceof Error ? err.message : String(err);
      await render();
    }
  });

  page.querySelector("#btn-pay-create")?.addEventListener("click", async () => {
    errorText = null;
    payAmount = (
      page.querySelector("#pay-amt") as HTMLInputElement
    )?.value.trim();
    payNote = (
      page.querySelector("#pay-note") as HTMLInputElement
    )?.value.trim();
    try {
      if (!state.everydayAddress) throw new Error("No Spending address.");
      if (!payAmount) throw new Error("Enter an ADA amount.");
      const lovelace = parseDexAmountToBase(payAmount, 6);
      if (lovelace <= 0n) throw new Error("Enter a positive ADA amount.");
      const req = createPaymentRequest({
        recipient: state.everydayAddress,
        amount: lovelace,
        asset: "lovelace",
        ...(payNote ? { note: payNote } : {}),
      });
      const base = state.webOrigin.replace(/\/$/, "");
      const url = encodePaymentRequestUrl(req, `${base}/`);
      const qrDataUrl = await QRCode.toDataURL(url, {
        width: 180,
        margin: 1,
      });
      payUrl = url;
      payQr = qrDataUrl;
      payStatus = "Link ready.";
    } catch (err) {
      payUrl = "";
      payQr = "";
      payStatus = "";
      errorText = err instanceof Error ? err.message : String(err);
    }
    await render();
  });

  page.querySelector("#btn-pay-copy")?.addEventListener("click", async () => {
    if (!payUrl) return;
    await navigator.clipboard.writeText(payUrl);
    payStatus = "Link copied.";
    const status = page.querySelector(".form-status");
    if (status) status.textContent = payStatus;
  });

  const openers: Array<[string, string | undefined]> = [
    ["#btn-streams", "streams"],
    ["#btn-chat", "chat"],
    ["#btn-stake", "stake"],
    ["#btn-open-operate", undefined],
    ["#btn-open-chat", "chat"],
    ["#btn-open-stake", "stake"],
  ];
  for (const [sel, pane] of openers) {
    page.querySelector(sel)?.addEventListener("click", () => {
      void openWalletOnWeb(pane);
    });
  }

  page.querySelector("#btn-prot-refresh")?.addEventListener("click", () => {
    protectedView = null;
    protectedFetched = false;
    void loadProtectedState(true);
  });

  page.querySelector("#btn-prot-deposit")?.addEventListener("click", async () => {
    errorText = null;
    protectedDepositAmt = (
      page.querySelector("#prot-dep-amt") as HTMLInputElement
    )?.value.trim();
    busyText = "Depositing to Protected...";
    renderBusy();
    try {
      const res = await sendMsg<{
        ok: boolean;
        error?: string;
        txHash?: string;
        feeAda?: string;
      }>({
        type: "POPUP_PROTECTED_DEPOSIT",
        amountAda: protectedDepositAmt,
      });
      if (!res.ok) throw new Error(res.error ?? "Deposit failed");
      busyText = null;
      protectedDepositAmt = "";
      protectedStatus = `Deposited. Tx: ${res.txHash}`;
      protectedView = null;
      protectedFetched = false;
      await loadProtectedState(true);
    } catch (err) {
      busyText = null;
      errorText = err instanceof Error ? err.message : String(err);
      await render();
    }
  });

  page.querySelector("#btn-prot-setup")?.addEventListener("click", async () => {
    errorText = null;
    protectedSetupAmt = (
      page.querySelector("#prot-setup-amt") as HTMLInputElement
    )?.value.trim() || "3";
    busyText = "Creating Protected vault...";
    renderBusy();
    try {
      const res = await sendMsg<{
        ok: boolean;
        error?: string;
        mintTxHash?: string;
        address?: string;
      }>({
        type: "POPUP_PROTECTED_SETUP",
        amountAda: protectedSetupAmt,
      });
      if (!res.ok) throw new Error(res.error ?? "Setup failed");
      busyText = null;
      protectedStatus = `Vault ready. Tx: ${res.mintTxHash}`;
      protectedView = null;
      protectedFetched = false;
      await loadProtectedState(true);
    } catch (err) {
      busyText = null;
      errorText = err instanceof Error ? err.message : String(err);
      await render();
    }
  });

  bindWebsiteOriginPicker(page);

  page.querySelector("#btn-save")?.addEventListener("click", async () => {
    const key = (page.querySelector("#bf-key") as HTMLInputElement).value;
    await sendMsg({ type: "POPUP_SET_BF_KEY", key });
    errorText = null;
    liveBalance = null;
    swapTokensLoaded = false;
    render();
  });

  page.querySelector("#btn-lock")?.addEventListener("click", async () => {
    await sendMsg({ type: "POPUP_LOCK" });
    liveBalance = null;
    liveAssets = [];
    liveSpendingAddress = null;
    chainConnected = null;
    protectedView = null;
    protectedFetched = false;
    activeTab = "home";
    render();
  });

  if (state.unlocked) {
    refreshBalanceUi(page);
  }
  if (
    (activeTab === "home" || activeTab === "protected") &&
    state.unlocked &&
    hasChain(state)
  ) {
    void loadProtectedState(false);
  }

  page.querySelectorAll("[data-activity-filter]").forEach((el) => {
    el.addEventListener("click", () => {
      activityFilter = (el as HTMLElement).dataset
        .activityFilter as typeof activityFilter;
      render();
    });
  });

  if (activeTab === "activity" && state.unlocked && hasChain(state)) {
    void loadActivity(false);
  }

  if (
    activeTab === "swap" &&
    hasChain(state) &&
    !swapTokensLoaded &&
    !swapTokensLoading
  ) {
    void loadSwapTokensLocal(state);
  }
}

async function renderUnlocked(state: PopupState) {
  shell.classList.add("is-app");
  if (footNote) footNote.classList.add("hidden");
  setTopbar(true, hasChain(state));

  const bodyHtml =
    activeTab === "home"
      ? renderHome(state)
      : activeTab === "everyday"
        ? renderEveryday(state)
        : activeTab === "protected"
          ? renderProtected(state)
          : activeTab === "swap"
            ? renderSwap(state)
            : activeTab === "pay"
              ? renderPay(state)
              : activeTab === "activity"
                ? renderActivity(state)
                : renderSettings(state);

  root.innerHTML = `
    <div class="app">
      <div class="app-scroll" id="page">${renderAppHead(state)}${bodyHtml}</div>
      ${tabBarHtml()}
    </div>
  `;
  const app = root.querySelector(".app")!;
  const page = root.querySelector("#page")!;
  bindTabBar(app as HTMLElement);
  bindUnlocked(page as HTMLElement, state);
}

async function render() {
  const state = await sendMsg<PopupState>({ type: "POPUP_GET_STATE" });
  root.innerHTML = "";

  if (!prfReason) {
    const support = await detectPrfSupport(currentRpId());
    if (!support.supported) {
      prfReason = support.reason ?? "Passkeys unavailable here.";
    }
  }

  if (errorText) {
    const errEl = document.createElement("div");
    errEl.className = "err";
    errEl.textContent = errorText;
    root.appendChild(errEl);
  }

  if (waitingWebAuth && !state.unlocked) {
    shell.classList.remove("is-app");
    if (footNote) footNote.classList.remove("hidden");
    const wait = document.createElement("div");
    wait.className = "busy";
    wait.innerHTML = `
      <div class="spinner" aria-hidden="true"></div>
      <h2 style="margin:0 0 8px;font-size:16px;font-weight:650">Waiting for website passkey...</h2>
      <p style="margin:0;color:var(--dim);font-size:13px">
        Complete sign-in in the Cetone tab (<code>${state.webOrigin}</code>).
      </p>
      <div class="stack" style="margin-top:16px;padding:0 24px">
        <button class="btn" id="btn-cancel-wait">Cancel</button>
      </div>
    `;
    root.appendChild(wait);
    wait.querySelector("#btn-cancel-wait")!.addEventListener("click", () => {
      waitingWebAuth = false;
      render();
    });
    return;
  }

  if (state.pendingApproval) {
    const req = state.pendingApproval;
    const card = document.createElement("div");
    card.className = "approval";
    card.innerHTML = `
      <h2>${
        req.kind === "connect"
          ? "Connect dApp?"
          : req.kind === "signTx"
            ? "Sign transaction?"
            : "Sign data?"
      }</h2>
      <p class="origin">${req.origin}</p>
      <p style="color:var(--muted);font-size:13px;line-height:1.45;margin:0 0 10px">${req.summary}</p>
      ${req.detail ? `<div class="mono">${req.detail}</div>` : ""}
      ${
        !state.unlocked
          ? `<p style="color:var(--danger);font-size:13px">Unlock first, then approve.</p>`
          : ""
      }
      <div class="row">
        <button type="button" class="btn btn-primary" id="btn-approve" ${!state.unlocked ? "disabled" : ""}>Approve</button>
        <button type="button" class="btn btn-danger" id="btn-reject">Reject</button>
      </div>
    `;
    root.appendChild(card);
    card.querySelector("#btn-approve")!.addEventListener("click", async () => {
      await sendMsg({
        type: "POPUP_RESOLVE_APPROVAL",
        id: req.id,
        approved: true,
      });
      window.close();
    });
    card.querySelector("#btn-reject")!.addEventListener("click", async () => {
      await sendMsg({
        type: "POPUP_RESOLVE_APPROVAL",
        id: req.id,
        approved: false,
      });
      window.close();
    });
  }

  if (!state.unlocked) {
    shell.classList.remove("is-app");
    if (footNote) footNote.classList.remove("hidden");
    setTopbar(false, hasChain(state));
    const panel = document.createElement("div");
    panel.className = "unlock";

    if (!state.hasVault) {
      panel.innerHTML = `
        ${markHtml()}
        <h2>Welcome to Cetone</h2>
        <p class="unlock-lead">Spending for apps. Protected for long-term. Same account as the website.</p>
        ${
          prfReason
            ? `<div class="warn"><strong>Extension passkeys unavailable</strong><br/>${prfReason}</div>`
            : ""
        }
        <div class="unlock-stack" id="auth-stack"></div>
        <p class="unlock-meta">Preprod · <code>${currentRpId()}</code></p>
      `;
      root.appendChild(panel);
      const stack = panel.querySelector("#auth-stack")!;

      if (!prfReason) {
        const createBtn = document.createElement("button");
        createBtn.className = "btn btn-primary";
        createBtn.textContent = "Create with passkey";
        createBtn.addEventListener("click", () => unlockFromPrf("create"));
        stack.appendChild(createBtn);

        const signBtn = document.createElement("button");
        signBtn.className = "btn";
        signBtn.textContent = "Sign in with passkey";
        signBtn.addEventListener("click", () => unlockFromPrf("sign-in"));
        stack.appendChild(signBtn);
      }

      const originBox = document.createElement("div");
      originBox.innerHTML = `
        <p class="unlock-lead" style="margin:8px 0 6px;font-size:13px">Website passkey</p>
        ${websiteOriginPickerHtml(state.webOrigin || PUBLIC_WEB_ORIGIN)}
      `;
      stack.appendChild(originBox);
      bindWebsiteOriginPicker(originBox);

      const webBtn = document.createElement("button");
      webBtn.className = prfReason ? "btn btn-primary" : "btn";
      webBtn.textContent = "Use website passkey";
      webBtn.addEventListener("click", () =>
        unlockViaWebsite(state.webOrigin || PUBLIC_WEB_ORIGIN),
      );
      stack.appendChild(webBtn);

      const recBtn = document.createElement("button");
      recBtn.className = "btn";
      recBtn.textContent = showRecovery
        ? "Hide recovery code"
        : "Restore recovery code";
      recBtn.addEventListener("click", () => {
        showRecovery = !showRecovery;
        render();
      });
      stack.appendChild(recBtn);

      if (showRecovery || prfReason) appendRecoveryForm(stack);
      return;
    }

    const passkeyPrimary =
      state.authMode === "passkey-prf" ||
      Boolean(state.credentialId) ||
      !state.authMode;

    panel.innerHTML = `
      ${markHtml()}
      <h2>Unlock wallet</h2>
      <p class="unlock-lead">Sign in to use Spending, Swap, Pay, and Settings.</p>
      ${
        state.everydayAddress
          ? `<div class="mono" style="margin-bottom:14px">${state.everydayAddress}</div>`
          : ""
      }
      ${
        prfReason
          ? `<div class="warn"><strong>Extension passkeys unavailable</strong><br/>${prfReason}</div>`
          : ""
      }
      <div class="unlock-stack" id="auth-stack"></div>
      <p class="unlock-meta">Preprod · <code>${currentRpId()}</code></p>
    `;
    root.appendChild(panel);
    const stack = panel.querySelector("#auth-stack")!;

    if (passkeyPrimary && !prfReason) {
      const passkeyBtn = document.createElement("button");
      passkeyBtn.className = "btn btn-primary";
      passkeyBtn.textContent = "Sign in with passkey";
      passkeyBtn.addEventListener("click", () =>
        unlockFromPrf("sign-in", state.credentialId),
      );
      stack.appendChild(passkeyBtn);
    }

    const originBox = document.createElement("div");
    originBox.innerHTML = `
      <p class="unlock-lead" style="margin:8px 0 6px;font-size:13px">Website passkey</p>
      ${websiteOriginPickerHtml(state.webOrigin || PUBLIC_WEB_ORIGIN)}
    `;
    stack.appendChild(originBox);
    bindWebsiteOriginPicker(originBox);

    const webBtn = document.createElement("button");
    webBtn.className =
      passkeyPrimary && !prfReason ? "btn" : "btn btn-primary";
    webBtn.textContent = "Use website passkey";
    webBtn.addEventListener("click", () =>
      unlockViaWebsite(state.webOrigin || PUBLIC_WEB_ORIGIN),
    );
    stack.appendChild(webBtn);

    if (state.hasPasswordVault) {
      const passBox = document.createElement("div");
      if (passkeyPrimary && !prfReason) {
        const toggle = document.createElement("button");
        toggle.className = "btn";
        toggle.textContent = "Unlock with password instead";
        toggle.addEventListener("click", () =>
          passBox.classList.toggle("hidden"),
        );
        stack.appendChild(toggle);
        passBox.className = "hidden";
      }
      passBox.innerHTML = `
        <label for="unlock-pass">Password</label>
        <input id="unlock-pass" type="password" placeholder="••••••••" />
        <div class="row">
          <button class="btn btn-primary" id="btn-unlock">Unlock</button>
        </div>
      `;
      stack.appendChild(passBox);
      passBox.querySelector("#btn-unlock")!.addEventListener("click", async () => {
        errorText = null;
        try {
          const password = (
            passBox.querySelector("#unlock-pass") as HTMLInputElement
          ).value;
          const res = await sendMsg<{ ok: boolean; error?: string }>({
            type: "POPUP_UNLOCK",
            password,
          });
          if (!res.ok) throw new Error(res.error ?? "Unlock failed");
          activeTab = "home";
        } catch (err) {
          errorText = err instanceof Error ? err.message : String(err);
        }
        render();
      });
    }

    if (prfReason || showRecovery) {
      appendRecoveryForm(stack);
    } else {
      const recBtn = document.createElement("button");
      recBtn.className = "btn";
      recBtn.textContent = "Restore recovery code";
      recBtn.addEventListener("click", () => {
        showRecovery = true;
        render();
      });
      stack.appendChild(recBtn);
    }
    return;
  }

  await renderUnlocked(state);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "SESSION_UPDATED") {
    liveBalance = null;
    liveAssets = [];
    protectedFetched = false;
    void render();
  }
});

(async () => {
  await sendMsg({ type: "POPUP_PING" }).catch(() => undefined);
  await render();
})().catch((err) => {
  root.innerHTML = `<div class="err">${
    err instanceof Error ? err.message : String(err)
  }</div>`;
});
