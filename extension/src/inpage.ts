/**
 * MAIN-world CIP-30 provider (`window.cardano.cetone`).
 * Contains ZERO keys or secrets — every call is forwarded via `window.postMessage`
 * to `content.ts` -> `background.ts`.
 */

const CHANNEL_REQ = "CETONE_CIP30_REQ";
const CHANNEL_RES = "CETONE_CIP30_RES";

const pending = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (e: unknown) => void }
>();

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || msg.channel !== CHANNEL_RES || typeof msg.id !== "string") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.error) {
    entry.reject(msg.error);
  } else {
    entry.resolve(msg.result);
  }
});

function callBackground(method: string, params: unknown[] = []): Promise<unknown> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    window.postMessage(
      { channel: CHANNEL_REQ, id, method, params },
      window.location.origin,
    );
  });
}

function createEnabledApi() {
  return {
    getNetworkId: () => callBackground("getNetworkId"),
    getUtxos: (amount?: string, paginate?: { page: number; limit: number }) =>
      callBackground("getUtxos", [amount ?? null, paginate ?? null]),
    getBalance: () => callBackground("getBalance"),
    getUsedAddresses: (paginate?: { page: number; limit: number }) =>
      callBackground("getUsedAddresses", [paginate ?? null]),
    getUnusedAddresses: () => callBackground("getUnusedAddresses"),
    getChangeAddress: () => callBackground("getChangeAddress"),
    getRewardAddresses: () => callBackground("getRewardAddresses"),
    getCollateral: (params?: { amount?: string }) =>
      callBackground("getCollateral", [params ?? null]),
    signTx: (tx: string, partialSign = false) =>
      callBackground("signTx", [tx, Boolean(partialSign)]),
    signData: (addr: string, payload: string) =>
      callBackground("signData", [addr, payload]),
    submitTx: (tx: string) => callBackground("submitTx", [tx]),
    getExtensions: async () => [],
  };
}

const CETONE_ICON =
  "data:image/svg+xml;base64," +
  btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1849a9"/><text x="32" y="42" text-anchor="middle" font-family="sans-serif" font-size="30" font-weight="700" fill="#fff">C</text></svg>',
  );

const provider = {
  name: "Cetone",
  icon: CETONE_ICON,
  apiVersion: "0.1.0",
  supportedExtensions: [] as Array<{ cip: number }>,
  enable: async (_extensions?: unknown) => {
    await callBackground("enable");
    return createEnabledApi();
  },
  isEnabled: () => callBackground("isEnabled"),
};

const win = window as unknown as { cardano?: Record<string, unknown> };
win.cardano = win.cardano ?? {};
win.cardano.cetone = provider;
