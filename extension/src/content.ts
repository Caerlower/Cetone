/**
 * ISOLATED-world content script:
 * 1. Injects `inpage.js` into the page's MAIN world so `window.cardano.cetone` is available.
 * 2. Bridges `window.postMessage` <-> `chrome.runtime.sendMessage` to `background.ts`.
 * 3. Bridges website passkey unlock → extension session (CETONE_EXT_AUTH).
 */

const CHANNEL_REQ = "CETONE_CIP30_REQ";
const CHANNEL_RES = "CETONE_CIP30_RES";
const CHANNEL_EXT_AUTH = "CETONE_EXT_AUTH";
const CHANNEL_EXT_AUTH_RES = "CETONE_EXT_AUTH_RES";

// Inject inpage.js into MAIN world
const script = document.createElement("script");
script.src = chrome.runtime.getURL("inpage.js");
script.type = "text/javascript";
script.onload = () => script.remove();
(document.head || document.documentElement).appendChild(script);

function isPortClosedError(message: string): boolean {
  return /message port closed|receiving end does not exist/i.test(message);
}

/** Promise-only — avoids Unchecked runtime.lastError from callback+Promise dual API. */
async function sendToBackground(
  payload: Record<string, unknown>,
  retries = 5,
): Promise<unknown> {
  let lastErr: unknown;
  for (let i = 0; i < retries; i++) {
    try {
      if (i > 0) await new Promise((r) => setTimeout(r, 200 * i));
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      if (!isPortClosedError(message)) throw err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Extension worker did not respond.");
}

// Bridge RPC calls from MAIN world to background service worker
window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.channel === CHANNEL_REQ && typeof msg.id === "string") {
    void sendToBackground({
      type: "CIP30_RPC",
      method: msg.method,
      params: msg.params ?? [],
      origin: window.location.origin,
    })
      .then((response) => {
        const res = response as
          | { result?: unknown; error?: unknown }
          | undefined;
        window.postMessage(
          {
            channel: CHANNEL_RES,
            id: msg.id,
            result: res?.result,
            error: res?.error,
          },
          window.location.origin,
        );
      })
      .catch((err) => {
        window.postMessage(
          {
            channel: CHANNEL_RES,
            id: msg.id,
            error: {
              code: -1,
              info: err instanceof Error ? err.message : String(err),
            },
          },
          window.location.origin,
        );
      });
    return;
  }

  // Website completed passkey → push Everyday session into the extension
  if (msg.channel === CHANNEL_EXT_AUTH && msg.type === "SESSION") {
    void sendToBackground({
      type: "EXT_AUTH_SESSION",
      origin: window.location.origin,
      words: msg.words,
      address: msg.address,
      credentialId: msg.credentialId,
    })
      .then((response) => {
        const res = response as
          | { ok?: boolean; error?: string; everydayAddress?: string }
          | undefined;
        window.postMessage(
          {
            channel: CHANNEL_EXT_AUTH_RES,
            ok: Boolean(res?.ok),
            error: res?.error,
            everydayAddress: res?.everydayAddress,
          },
          window.location.origin,
        );
      })
      .catch((err) => {
        window.postMessage(
          {
            channel: CHANNEL_EXT_AUTH_RES,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          window.location.origin,
        );
      });
  }
});
