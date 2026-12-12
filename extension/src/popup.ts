/**
 * Cetone Everyday extension popup — wallet UI with bottom nav.
 * Tabs: Home · Everyday · Protected · Swap · Settings
 */

import { MeshWallet } from "@meshsdk/core";
import {
  createPasskeyWithPrf,
  currentRpId,
  deriveAccountsFromMasterSecret,
  detectPrfSupport,
  PrfUnsupportedError,
  restoreAccountsFromRecoveryCode,
  unlockPasskeyWithPrf,
} from "cetone-off-chain";

type TabId = "home" | "everyday" | "protected" | "swap" | "settings";

interface PopupState {
  hasVault: boolean;
  hasPasswordVault: boolean;
  authMode: "passkey-prf" | "password-vault" | null;
  unlocked: boolean;
  everydayAddress: string | null;
  blockfrostKey: string;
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
let sendOpen = false;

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
}): Promise<void> {
  const res = await sendMsg<{ ok: boolean; error?: string }>({
    type: "POPUP_SET_SESSION",
    words: opts.words,
    address: opts.address,
    credentialId: opts.credentialId,
    authMode: opts.authMode,
    password: opts.password,
  });
  if (!res.ok) throw new Error(res.error ?? "Failed to unlock extension");
}

async function openOperate(pane?: string): Promise<void> {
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
    kind === "create" ? "Creating passkey…" : "Waiting for passkey…";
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

    busyText = "Deriving Everyday account…";
    renderBusy();

    let accounts;
    try {
      accounts = deriveAccountsFromMasterSecret(result.prfOutput);
    } finally {
      result.prfOutput.fill(0);
    }
    const words = [...accounts.everydayWords];
    accounts.wipe();
    const address = await deriveEverydayAddress(words);
    await installSession({
      words,
      address,
      credentialId: result.credentialId,
      authMode: "passkey-prf",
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

async function unlockViaWebsite(webOrigin: string): Promise<void> {
  errorText = null;
  waitingWebAuth = true;
  const base = webOrigin.replace(/\/$/, "");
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
      <h2 style="margin:0 0 8px;font-size:16px;font-weight:650">${busyText ?? "Working…"}</h2>
      <p style="margin:0;color:var(--dim);font-size:13px">Approve the passkey prompt if your device asks.</p>
    </div>
  `;
}

function appendRecoveryForm(parent: HTMLElement) {
  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <label for="rec-code">Recovery code (CTN1-…)</label>
    <textarea id="rec-code" placeholder="CTN1-..."></textarea>
    <label for="new-pass">Encryption password</label>
    <input id="new-pass" type="password" placeholder="••••••••" />
    <div class="row">
      <button class="btn btn-primary" id="btn-restore">Restore Everyday</button>
    </div>
    <p class="page-sub">Paste the same <code>CTN1-…</code> from the Cetone website.</p>
  `;
  parent.appendChild(wrap);
  wrap.querySelector("#btn-restore")!.addEventListener("click", async () => {
    errorText = null;
    busyText = "Restoring from recovery code…";
    renderBusy();
    try {
      const recoveryCode = (
        wrap.querySelector("#rec-code") as HTMLTextAreaElement
      ).value;
      const password = (wrap.querySelector("#new-pass") as HTMLInputElement)
        .value;
      const accounts = restoreAccountsFromRecoveryCode(recoveryCode.trim());
      const words = [...accounts.everydayWords];
      accounts.wipe();
      const address = await deriveEverydayAddress(words);
      await installSession({
        words,
        address,
        authMode: "password-vault",
        password,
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

function tabBarHtml(): string {
  const tabs: Array<{ id: TabId; label: string; path: string }> = [
    {
      id: "home",
      label: "Home",
      path: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1v-9.5Z"/>',
    },
    {
      id: "everyday",
      label: "Everyday",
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
      id: "settings",
      label: "Settings",
      path: '<circle cx="12" cy="12" r="3"/><path d="M12 4.5v2M12 17.5v2M4.5 12h2M17.5 12h2M6.4 6.4l1.4 1.4M16.2 16.2l1.4 1.4M17.6 6.4l-1.4 1.4M7.8 16.2l-1.4 1.4"/>',
    },
  ];
  return `<nav class="tabbar" aria-label="Wallet">${tabs
    .map(
      (t) => `
    <button class="tab ${activeTab === t.id ? "is-active" : ""}" data-tab="${t.id}">
      ${icon(t.path)}
      <span>${t.label}</span>
    </button>`,
    )
    .join("")}</nav>`;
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

function refreshBalanceUi(scope: ParentNode) {
  void sendMsg<{ ok: boolean; balanceAda: string | null }>({
    type: "POPUP_GET_BALANCE",
  })
    .then((bal) => {
      if (!bal?.balanceAda) return;
      liveBalance = bal.balanceAda;
      scope.querySelectorAll("[data-balance]").forEach((n) => {
        n.textContent = bal.balanceAda;
      });
    })
    .catch(() => undefined);
}

function renderHome(state: PopupState): string {
  const bal = liveBalance ?? state.balanceAda ?? "— ADA";
  const addr = state.everydayAddress ?? "";
  return `
    <div class="hero">
      <p class="hero-label">Total balance</p>
      <p class="hero-balance" data-balance>${bal}</p>
      <button class="hero-addr" id="btn-copy" title="Copy address">
        ${shortAddr(addr)}
        ${icon('<path d="M8 8h10v12H8z"/><path d="M6 16H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>')}
      </button>
    </div>

    <div class="actions">
      <button class="action" id="act-receive">
        <span class="action-ico">${icon('<path d="M12 4v12M8 12l4 4 4-4M5 19h14"/>')}</span>
        <span>Receive</span>
      </button>
      <button class="action" id="act-send">
        <span class="action-ico">${icon('<path d="M12 20V8M8 12l4-4 4 4M5 5h14"/>')}</span>
        <span>Send</span>
      </button>
      <button class="action" id="act-swap">
        <span class="action-ico">${icon('<path d="M7 8h11l-2.5-2.5M17 16H6l2.5 2.5"/>')}</span>
        <span>Swap</span>
      </button>
      <button class="action" id="act-more">
        <span class="action-ico">${icon('<circle cx="6" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.5" fill="currentColor" stroke="none"/>')}</span>
        <span>More</span>
      </button>
    </div>

    <div class="dual">
      <button class="stat" data-goto="everyday">
        <em>Everyday</em>
        <strong data-balance>${bal}</strong>
        <p>Fees, apps, CIP-30</p>
      </button>
      <button class="stat is-protected" data-goto="protected">
        <em>Protected</em>
        <strong>Vault</strong>
        <p>Long-term holdings</p>
      </button>
    </div>

    <p class="section-label">Assets</p>
    <div class="asset">
      <div class="asset-ico">₳</div>
      <div>
        <strong>Cardano</strong>
        <em>ADA · Preprod</em>
      </div>
      <div class="amt" data-balance>${bal}</div>
    </div>
    <button class="list-row" data-goto="protected" style="width:100%;appearance:none;color:inherit;font:inherit;cursor:pointer;text-align:left">
      <div class="list-ico is-lock">P</div>
      <div>
        <strong>Protected</strong>
        <em>Post-quantum vault</em>
      </div>
      <div class="amt">Open</div>
    </button>

    <div class="status">
      <span class="dot ${state.blockfrostKey ? "on" : ""}"></span>
      ${state.blockfrostKey ? "Preprod connected" : "Add Blockfrost key in Settings"}
    </div>
  `;
}

function renderEveryday(state: PopupState): string {
  const bal = liveBalance ?? state.balanceAda ?? "— ADA";
  const addr = state.everydayAddress ?? "";
  return `
    <h1 class="page-title">Everyday</h1>
    <p class="page-sub">Spending wallet for fees, dApps, and CIP-30. Same account as Operate.</p>

    <div class="card">
      <p class="hero-label" style="text-align:left">Balance</p>
      <p class="hero-balance" style="font-size:28px;text-align:left" data-balance>${bal}</p>
      <div class="mono" style="margin-top:12px">${addr || "—"}</div>
      <div class="row">
        <button class="btn" id="btn-copy">Copy address</button>
        <button class="btn btn-primary" id="btn-toggle-send">${sendOpen ? "Hide send" : "Send ADA"}</button>
      </div>
      <div id="send-box" class="${sendOpen ? "" : "hidden"}">
        <label for="send-to">To address</label>
        <textarea id="send-to" placeholder="addr_test1..."></textarea>
        <label for="send-amt">Amount (ADA)</label>
        <input id="send-amt" type="text" placeholder="1.0" />
        <div class="row">
          <button class="btn btn-primary" id="btn-send">Send</button>
        </div>
      </div>
    </div>

    <p class="section-label">Connected dApps</p>
    <div class="card">
      <p>${
        state.approvedOrigins.length
          ? state.approvedOrigins.map((o) => `<code>${o}</code>`).join("<br/>")
          : "No dApps connected yet. Sites use window.cardano.cetone."
      }</p>
    </div>

    <div class="stack">
      <button class="btn" id="btn-stake">Stake in Operate</button>
      <button class="btn" id="btn-pay">Pay / QR in Operate</button>
    </div>
  `;
}

function renderProtected(_state: PopupState): string {
  return `
    <h1 class="page-title">Protected</h1>
    <p class="page-sub">Long-term vault with post-quantum credentials. Full setup and transfers run in Operate with your same Everyday session.</p>

    <div class="list-row">
      <div class="list-ico is-lock">P</div>
      <div>
        <strong>Protected vault</strong>
        <em>SLH-DSA · on-chain script</em>
      </div>
      <div class="amt">Secure</div>
    </div>

    <div class="card">
      <h2>What lives here</h2>
      <p>Holdings you don’t want on Everyday. Setup mints a wallet NFT, deposits ADA, and registers the PQ key — confirm each step in Operate.</p>
      <div class="stack">
        <button class="btn btn-primary" id="btn-open-protected">Open Protected in Operate</button>
        <button class="btn" id="btn-open-balances">View balances</button>
      </div>
    </div>

    <div class="feature-grid" style="margin-top:12px">
      <button class="feature" id="btn-streams">
        <strong>Streams</strong>
        <span>Vesting payroll & claim flows</span>
      </button>
      <button class="feature" id="btn-chat">
        <strong>Intent chat</strong>
        <span>Natural-language transfers</span>
      </button>
    </div>
  `;
}

function renderSwap(_state: PopupState): string {
  return `
    <h1 class="page-title">Swap</h1>
    <p class="page-sub">Limit-style swap orders from Everyday or Protected. Solver fills on Preprod.</p>

    <div class="list-row">
      <div class="list-ico is-swap">⇄</div>
      <div>
        <strong>Open swap desk</strong>
        <em>Create & manage orders</em>
      </div>
      <div class="amt">Operate</div>
    </div>

    <div class="card">
      <h2>Quick path</h2>
      <p>Opens Cetone Operate on the Swap pane with your unlocked Everyday account already available via the extension bridge / website session.</p>
      <div class="stack">
        <button class="btn btn-primary" id="btn-open-swap">Open Swap in Operate</button>
        <button class="btn" id="btn-open-orders">View open orders</button>
      </div>
    </div>

    <p class="section-label">Also in Operate</p>
    <div class="feature-grid">
      <button class="feature" id="btn-streams2">
        <strong>Streams</strong>
        <span>Time-locked ADA</span>
      </button>
      <button class="feature" id="btn-stake2">
        <strong>Stake</strong>
        <span>Delegate Everyday</span>
      </button>
    </div>
  `;
}

function renderSettings(state: PopupState): string {
  return `
    <h1 class="page-title">Settings</h1>
    <p class="page-sub">Network, website bridge, and security.</p>

    <div class="card">
      <h2>Network</h2>
      <p>Blockfrost Preprod project ID for balances and CIP-30 submits.</p>
      <label for="bf-key">Project ID</label>
      <input id="bf-key" type="password" value="${state.blockfrostKey}" placeholder="preprod..." />
      <label for="web-origin">Cetone website</label>
      <input id="web-origin" type="text" value="${state.webOrigin}" placeholder="http://localhost:4200" />
      <div class="row">
        <button class="btn btn-primary" id="btn-save">Save</button>
      </div>
      <div class="status">
        <span class="dot ${state.blockfrostKey ? "on" : ""}"></span>
        ${state.blockfrostKey ? "Preprod ready" : "Offline until key is set"}
      </div>
    </div>

    <div class="card">
      <h2>Operate</h2>
      <p>Full Chat, Streams, Stake, and Pay live in the Cetone website — same Everyday keys.</p>
      <div class="stack">
        <button class="btn" id="btn-open-operate">Open Operate</button>
        <button class="btn" id="btn-open-chat">Open Chat</button>
        <button class="btn" id="btn-open-stake">Open Stake</button>
        <button class="btn" id="btn-open-pay">Open Pay</button>
      </div>
    </div>

    <div class="card">
      <h2>Security</h2>
      <p>Auth: <code>${state.authMode ?? "—"}</code></p>
      <div class="stack">
        <button class="btn btn-danger" id="btn-lock">Lock wallet</button>
      </div>
    </div>
  `;
}

function bindUnlocked(page: HTMLElement, state: PopupState) {
  const copy = async () => {
    if (!state.everydayAddress) return;
    await navigator.clipboard.writeText(state.everydayAddress);
  };

  page.querySelector("#btn-copy")?.addEventListener("click", () => void copy());
  page.querySelector("#act-receive")?.addEventListener("click", () => {
    activeTab = "everyday";
    render();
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
  page.querySelector("#act-more")?.addEventListener("click", () => {
    activeTab = "settings";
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
    busyText = "Sending…";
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

  const openers: Array<[string, string | undefined]> = [
    ["#btn-open-protected", "balances"],
    ["#btn-open-balances", "balances"],
    ["#btn-streams", "streams"],
    ["#btn-streams2", "streams"],
    ["#btn-chat", "chat"],
    ["#btn-open-swap", "swap"],
    ["#btn-open-orders", "swap"],
    ["#btn-stake", "stake"],
    ["#btn-stake2", "stake"],
    ["#btn-pay", "pay"],
    ["#btn-open-operate", undefined],
    ["#btn-open-chat", "chat"],
    ["#btn-open-stake", "stake"],
    ["#btn-open-pay", "pay"],
  ];
  for (const [sel, pane] of openers) {
    page.querySelector(sel)?.addEventListener("click", () => {
      void openOperate(pane);
    });
  }

  page.querySelector("#btn-save")?.addEventListener("click", async () => {
    const key = (page.querySelector("#bf-key") as HTMLInputElement).value;
    const origin = (page.querySelector("#web-origin") as HTMLInputElement)
      .value;
    await sendMsg({ type: "POPUP_SET_BF_KEY", key });
    const webRes = await sendMsg<{ ok: boolean; error?: string }>({
      type: "POPUP_SET_WEB_ORIGIN",
      origin,
    });
    errorText = webRes.ok ? null : (webRes.error ?? "Invalid website origin");
    liveBalance = null;
    render();
  });

  page.querySelector("#btn-lock")?.addEventListener("click", async () => {
    await sendMsg({ type: "POPUP_LOCK" });
    liveBalance = null;
    activeTab = "home";
    render();
  });

  if (state.blockfrostKey) refreshBalanceUi(page);
}

async function renderUnlocked(state: PopupState) {
  shell.classList.add("is-app");
  if (footNote) footNote.classList.add("hidden");

  const pageHtml =
    activeTab === "home"
      ? renderHome(state)
      : activeTab === "everyday"
        ? renderEveryday(state)
        : activeTab === "protected"
          ? renderProtected(state)
          : activeTab === "swap"
            ? renderSwap(state)
            : renderSettings(state);

  root.innerHTML = `
    <div class="app">
      <div class="app-scroll" id="page">${pageHtml}</div>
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
      <h2 style="margin:0 0 8px;font-size:16px;font-weight:650">Waiting for website passkey…</h2>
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
    card.className = "card";
    card.style.margin = "0 16px";
    card.innerHTML = `
      <h2>${
        req.kind === "connect"
          ? "Connect dApp?"
          : req.kind === "signTx"
            ? "Sign transaction?"
            : "Sign data?"
      }</h2>
      <p><strong style="color:#f4f7fb">${req.origin}</strong></p>
      <p>${req.summary}</p>
      ${req.detail ? `<div class="mono">${req.detail}</div>` : ""}
      ${
        !state.unlocked
          ? `<p style="color:#f87171">Unlock first, then approve.</p>`
          : ""
      }
      <div class="row">
        <button class="btn btn-primary" id="btn-approve" ${!state.unlocked ? "disabled" : ""}>Approve</button>
        <button class="btn btn-danger" id="btn-reject">Reject</button>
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
    const panel = document.createElement("div");
    panel.className = "unlock";

    if (!state.hasVault) {
      panel.innerHTML = `
        ${markHtml()}
        <h2>Open Cetone</h2>
        <p class="unlock-lead">Everyday, Protected, Swap — same account as the website.</p>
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

      const webBtn = document.createElement("button");
      webBtn.className = prfReason ? "btn btn-primary" : "btn";
      webBtn.textContent = "Use website passkey";
      webBtn.addEventListener("click", () => unlockViaWebsite(state.webOrigin));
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
      <h2>Unlock Everyday</h2>
      <p class="unlock-lead">Sign in to open Home, Protected, Swap, and Settings.</p>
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

    const webBtn = document.createElement("button");
    webBtn.className =
      passkeyPrimary && !prfReason ? "btn" : "btn btn-primary";
    webBtn.textContent = "Use website passkey";
    webBtn.addEventListener("click", () => unlockViaWebsite(state.webOrigin));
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

(async () => {
  await sendMsg({ type: "POPUP_PING" }).catch(() => undefined);
  await render();
})().catch((err) => {
  root.innerHTML = `<div class="err">${
    err instanceof Error ? err.message : String(err)
  }</div>`;
});
