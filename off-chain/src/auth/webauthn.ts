/**
 * WebAuthn PRF Passkey integration (`rpId = current hostname`).
 *
 * Uses the W3C WebAuthn Level 3 `prf` extension to obtain a deterministic
 * 32-byte hardware-bound PRF output without ever storing secret key material
 * in browser storage.
 *
 * If the browser or authenticator does not support the PRF extension, throws
 * `PrfUnsupportedError` so the UI can show a clear message and offer
 * recovery-code-only mode.
 */

import { sha256 } from "@noble/hashes/sha2.js";

const textEncoder = new TextEncoder();

/** Deterministic 32-byte salt evaluated by the authenticator's PRF extension. */
export const WEBAUTHN_PRF_SALT_V1: Uint8Array = sha256(
  textEncoder.encode("cetone/v1/webauthn-prf-salt"),
);

export class PrfUnsupportedError extends Error {
  readonly code = "PRF_UNSUPPORTED" as const;
  constructor(
    message = "This browser or passkey authenticator does not support the WebAuthn PRF extension. Use Recovery-Code-Only mode instead.",
  ) {
    super(message);
    this.name = "PrfUnsupportedError";
  }
}

export type PrfSupportStatus = {
  supported: boolean;
  /** True when the browser definitively confirmed PRF support via `getClientCapabilities`. */
  confirmedByCapabilities: boolean;
  rpId: string;
  reason?: string;
};

export type PasskeyPrfResult = {
  /** Base64url-encoded WebAuthn credential ID (public identifier, not a secret). */
  credentialId: string;
  /** Raw 32-byte PRF output (kept in memory only; caller should zero after derivation). */
  prfOutput: Uint8Array;
  rpId: string;
};

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(str: string): Uint8Array {
  const padded =
    str.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function extractPrfFirst(
  ext: AuthenticationExtensionsClientOutputs | undefined,
): Uint8Array | null {
  const raw = ext?.prf?.results?.first;
  if (!raw) return null;
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else {
    bytes = new Uint8Array(raw as ArrayBuffer);
  }
  if (bytes.length !== 32) {
    throw new PrfUnsupportedError(
      `Unexpected WebAuthn PRF output length: expected 32 bytes, got ${bytes.length}.`,
    );
  }
  return new Uint8Array(bytes);
}

/** Resolve the current hostname to use as WebAuthn `rpId`. */
export function currentRpId(): string {
  // Chrome extension pages use the extension ID as rpId (not hostname).
  try {
    const chromeApi = (
      globalThis as {
        chrome?: { runtime?: { id?: string } };
      }
    ).chrome;
    if (
      chromeApi?.runtime?.id &&
      typeof location !== "undefined" &&
      location.protocol === "chrome-extension:"
    ) {
      return chromeApi.runtime.id;
    }
  } catch {
    // ignore
  }
  if (typeof window !== "undefined" && window.location?.hostname) {
    return window.location.hostname;
  }
  return "localhost";
}

/**
 * Inspect browser WebAuthn + PRF availability before prompting the user.
 * Note: even when the browser supports PRF, an individual authenticator (e.g.
 * older security key or password manager) may still return `prf.enabled: false`
 * during registration — `createPasskeyWithPrf` catches that too.
 */
export async function detectPrfSupport(
  rpIdOverride?: string,
): Promise<PrfSupportStatus> {
  const rpId = rpIdOverride ?? currentRpId();
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return {
      supported: false,
      confirmedByCapabilities: false,
      rpId,
      reason: "WebAuthn is only available in a browser context.",
    };
  }
  if (!window.isSecureContext) {
    return {
      supported: false,
      confirmedByCapabilities: false,
      rpId,
      reason:
        "WebAuthn requires a secure context (HTTPS or localhost). Use Recovery-Code-Only mode or open over HTTPS/localhost.",
    };
  }
  if (
    typeof PublicKeyCredential === "undefined" ||
    !navigator.credentials?.create ||
    !navigator.credentials?.get
  ) {
    return {
      supported: false,
      confirmedByCapabilities: false,
      rpId,
      reason:
        "This browser does not expose WebAuthn (PublicKeyCredential). Use Recovery-Code-Only mode instead.",
    };
  }

  // WebAuthn Level 3 capability probe (Chrome 133+, Safari 18+, Firefox 139+)
  const pkc = PublicKeyCredential as unknown as {
    getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
  };
  if (typeof pkc.getClientCapabilities === "function") {
    try {
      const caps = await pkc.getClientCapabilities();
      if (caps["extension:prf"] === false) {
        return {
          supported: false,
          confirmedByCapabilities: false,
          rpId,
          reason:
            "This browser reports that the WebAuthn PRF extension is unsupported. Use Recovery-Code-Only mode instead.",
        };
      }
      if (caps["extension:prf"] === true) {
        return {
          supported: true,
          confirmedByCapabilities: true,
          rpId,
        };
      }
    } catch {
      // Fall through to optimistic detection; create() will verify PRF support.
    }
  }

  return {
    supported: true,
    confirmedByCapabilities: false,
    rpId,
  };
}

/**
 * Create a discoverable passkey with the WebAuthn PRF extension
 * (`rpId = current hostname`) and return its 32-byte PRF output.
 *
 * Handles both authenticators that return `prf.results.first` directly on
 * `create()` and those that return `prf.enabled: true` on `create()` and
 * evaluate `prf.results.first` on an immediate `get()`.
 */
export async function createPasskeyWithPrf(options?: {
  rpId?: string;
  rpName?: string;
  userName?: string;
  displayName?: string;
  credentialsContainer?: Pick<CredentialsContainer, "create" | "get">;
}): Promise<PasskeyPrfResult> {
  const rpId = options?.rpId ?? currentRpId();
  const rpName = options?.rpName ?? "Cetone Post-Quantum Wallet";
  const userName = options?.userName ?? `cetone-${Date.now()}`;
  const displayName = options?.displayName ?? "Cetone Wallet";
  const creds =
    options?.credentialsContainer ??
    (typeof navigator !== "undefined" ? navigator.credentials : undefined);

  if (!creds?.create || !creds?.get) {
    throw new PrfUnsupportedError(
      "WebAuthn credentials API is unavailable in this browser.",
    );
  }

  const challenge = new Uint8Array(32);
  globalThis.crypto.getRandomValues(challenge);
  const userId = new Uint8Array(32);
  globalThis.crypto.getRandomValues(userId);

  const createOptions: CredentialCreationOptions = {
    publicKey: {
      challenge: toArrayBuffer(challenge),
      rp: { id: rpId, name: rpName },
      user: {
        id: toArrayBuffer(userId),
        name: userName,
        displayName,
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 }, // ES256
        { type: "public-key", alg: -257 }, // RS256
      ],
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      attestation: "none",
      extensions: {
        prf: {
          eval: {
            first: toArrayBuffer(WEBAUTHN_PRF_SALT_V1),
          },
        },
      } as AuthenticationExtensionsClientInputs,
    },
  };

  const created = (await creds.create(
    createOptions,
  )) as PublicKeyCredential | null;
  if (!created) {
    throw new Error("Passkey creation was cancelled.");
  }

  const ext = created.getClientExtensionResults();
  const credentialId = base64UrlEncode(new Uint8Array(created.rawId));

  // Case 1: Authenticator returned PRF output directly during create()
  const immediateOutput = extractPrfFirst(ext);
  if (immediateOutput) {
    return { credentialId, prfOutput: immediateOutput, rpId };
  }

  // Case 2: Authenticator explicitly does NOT support PRF
  if (ext?.prf?.enabled !== true) {
    throw new PrfUnsupportedError(
      "Your browser or authenticator created a passkey, but it does not support the WebAuthn PRF extension needed to derive deterministic wallet keys. Use Recovery-Code-Only mode instead.",
    );
  }

  // Case 3: PRF enabled on create(), now evaluate PRF via get() on the new credential
  return unlockPasskeyWithPrf({
    rpId,
    credentialId,
    credentialsContainer: creds,
  });
}

/**
 * Unlock an existing passkey with the WebAuthn PRF extension
 * (`rpId = current hostname`) and return its deterministic 32-byte PRF output.
 */
export async function unlockPasskeyWithPrf(options?: {
  rpId?: string;
  credentialId?: string;
  credentialsContainer?: Pick<CredentialsContainer, "get">;
}): Promise<PasskeyPrfResult> {
  const rpId = options?.rpId ?? currentRpId();
  const creds =
    options?.credentialsContainer ??
    (typeof navigator !== "undefined" ? navigator.credentials : undefined);

  if (!creds?.get) {
    throw new PrfUnsupportedError(
      "WebAuthn credentials API is unavailable in this browser.",
    );
  }

  const challenge = new Uint8Array(32);
  globalThis.crypto.getRandomValues(challenge);

  const allowCredentials: PublicKeyCredentialDescriptor[] | undefined =
    options?.credentialId
      ? [
          {
            type: "public-key",
            id: toArrayBuffer(base64UrlDecode(options.credentialId)),
          },
        ]
      : undefined;

  const getOptions: CredentialRequestOptions = {
    publicKey: {
      challenge: toArrayBuffer(challenge),
      rpId,
      userVerification: "required",
      ...(allowCredentials ? { allowCredentials } : {}),
      extensions: {
        prf: {
          eval: {
            first: toArrayBuffer(WEBAUTHN_PRF_SALT_V1),
          },
        },
      } as AuthenticationExtensionsClientInputs,
    },
  };

  const assertion = (await creds.get(getOptions)) as PublicKeyCredential | null;
  if (!assertion) {
    throw new Error("Passkey sign-in was cancelled.");
  }

  const ext = assertion.getClientExtensionResults();
  const prfOutput = extractPrfFirst(ext);
  if (!prfOutput) {
    throw new PrfUnsupportedError(
      "This authenticator did not return a WebAuthn PRF output. Restore your accounts with your Recovery Code instead.",
    );
  }

  const credentialId = base64UrlEncode(new Uint8Array(assertion.rawId));
  return { credentialId, prfOutput, rpId };
}
