/**
 * Encrypts & decrypts the Everyday account mnemonic at rest using WebCrypto
 * PBKDF2-SHA256 (310,000 iterations) + AES-256-GCM.
 * Plaintext keys are NEVER stored in chrome.storage.local.
 */

export interface EncryptedVault {
  version: 1;
  saltHex: string;
  ivHex: string;
  ciphertextHex: string;
}

const PBKDF2_ITERATIONS = 310_000;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function deriveAesKey(
  password: string,
  salt: Uint8Array,
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptSecretAtRest(
  plaintext: string,
  password: string,
): Promise<EncryptedVault> {
  if (password.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(password, salt);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return {
    version: 1,
    saltHex: toHex(salt),
    ivHex: toHex(iv),
    ciphertextHex: toHex(new Uint8Array(ct)),
  };
}

export async function decryptSecretAtRest(
  vault: EncryptedVault,
  password: string,
): Promise<string> {
  const salt = fromHex(vault.saltHex);
  const iv = fromHex(vault.ivHex);
  const ct = fromHex(vault.ciphertextHex);
  const key = await deriveAesKey(password, salt);
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ct as BufferSource,
    );
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error("Wrong password or corrupted vault.");
  }
}
