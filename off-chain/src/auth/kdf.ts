/**
 * Cetone Key Derivation & Dual-Account Recovery Code.
 *
 * All key material is held strictly in memory (never written to localStorage,
 * sessionStorage, IndexedDB, cookies, or URLs).
 *
 * From a single 32-byte `masterSecret` (produced either by WebAuthn PRF or by
 * CSPRNG in recovery-code-only mode), HKDF-SHA256 with two DISTINCT domain
 * labels derives completely independent sibling secrets:
 *   1. `cetone/v1/slh-dsa-sha2-128s-seed`          -> 48-byte SLH-DSA-SHA2-128s seed
 *   2. `cetone/v1/everyday-cardano-bip39-entropy`  -> 32-byte BIP39 entropy (24 words)
 *
 * Because HKDF-SHA256 is a one-way PRF, compromising or exporting the Everyday
 * 24-word BIP39 phrase reveals ZERO information about `masterSecret` or the
 * 48-byte SLH-DSA post-quantum seed.
 */

import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { entropyToMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist as englishWordlist } from "@scure/bip39/wordlists/english.js";

import { keygenPqKeyPair, pqCredentialScript } from "../pq/slh_dsa.js";
import type { PqKeyPair } from "../types.js";

const textEncoder = new TextEncoder();

export const MASTER_SECRET_BYTES = 32;
export const PQ_SEED_BYTES = 48;
export const EVERYDAY_ENTROPY_BYTES = 32;

export const HKDF_SALT = textEncoder.encode("cetone/v1/hkdf-salt");
export const HKDF_LABEL_PQ_SEED = "cetone/v1/slh-dsa-sha2-128s-seed";
export const HKDF_LABEL_EVERYDAY_BIP39 =
  "cetone/v1/everyday-cardano-bip39-entropy";

const RECOVERY_PREFIX = "CTN1";
const RECOVERY_VERSION = 0x01;
const RECOVERY_CHECKSUM_BYTES = 2;
const RECOVERY_PAYLOAD_BYTES =
  1 + MASTER_SECRET_BYTES + RECOVERY_CHECKSUM_BYTES; // 35 bytes = 280 bits = 56 Base32 chars

// Crockford Base32 alphabet (omits I, L, O, U to avoid visual confusion)
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_DECODE: Record<string, number> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
    map[CROCKFORD_ALPHABET[i]!] = i;
  }
  return map;
})();

export type DerivedCetoneAccounts = {
  /** 48-byte SLH-DSA-SHA2-128s seed derived with `HKDF_LABEL_PQ_SEED`. */
  pqSeed: Uint8Array;
  /** SLH-DSA-SHA2-128s public & secret keypair (FIPS 205). */
  pqKeyPair: PqKeyPair;
  /** Script hash of the parameterized `slh_dsa_wallet_v3` withdraw-0 credential. */
  pqScriptHash: string;
  /** 32-byte BIP39 entropy derived with `HKDF_LABEL_EVERYDAY_BIP39`. */
  everydayEntropy: Uint8Array;
  /** Standard 24-word English BIP39 phrase for the Everyday Cardano account. */
  everydayWords: string[];
  everydayMnemonic: string;
  /** Checksummed recovery code encoding the 32-byte master secret (restores BOTH accounts). */
  recoveryCode: string;
  /** Zero all mutable byte buffers held by this object in memory. */
  wipe: () => void;
};

/** Generate a fresh 32-byte master secret for recovery-code-only mode. */
export function generateRecoveryOnlySecret(): Uint8Array {
  const secret = new Uint8Array(MASTER_SECRET_BYTES);
  globalThis.crypto.getRandomValues(secret);
  return secret;
}

/**
 * Derive both the 48-byte SLH-DSA-SHA2-128s seed and the 24-word Everyday
 * BIP39 mnemonic from a 32-byte master secret (WebAuthn PRF output or
 * recovery-code secret) using HKDF-SHA256 with two distinct labels.
 */
export function deriveAccountsFromMasterSecret(
  masterSecret: Uint8Array,
): DerivedCetoneAccounts {
  if (masterSecret.length !== MASTER_SECRET_BYTES) {
    throw new Error(
      `Master secret must be exactly ${MASTER_SECRET_BYTES} bytes, got ${masterSecret.length}`,
    );
  }

  // a) 48-byte SLH-DSA-SHA2-128s seed
  const pqSeed = hkdf(
    sha256,
    masterSecret,
    HKDF_SALT,
    textEncoder.encode(HKDF_LABEL_PQ_SEED),
    PQ_SEED_BYTES,
  );
  const pqKeyPair = keygenPqKeyPair(pqSeed);
  const { scriptHash: pqScriptHash } = pqCredentialScript(
    pqKeyPair.publicKeyHex,
  );

  // b) 32-byte entropy -> 24-word BIP39 mnemonic (standard Cardano CIP-1852 derivation)
  const everydayEntropy = hkdf(
    sha256,
    masterSecret,
    HKDF_SALT,
    textEncoder.encode(HKDF_LABEL_EVERYDAY_BIP39),
    EVERYDAY_ENTROPY_BYTES,
  );
  const everydayMnemonic = entropyToMnemonic(everydayEntropy, englishWordlist);
  if (!validateMnemonic(everydayMnemonic, englishWordlist)) {
    throw new Error("Derived BIP39 mnemonic failed checksum validation");
  }
  const everydayWords = everydayMnemonic.split(" ");
  if (everydayWords.length !== 24) {
    throw new Error(`Expected 24 BIP39 words, got ${everydayWords.length}`);
  }

  const recoveryCode = encodeRecoveryCode(masterSecret);

  const wipe = () => {
    pqSeed.fill(0);
    everydayEntropy.fill(0);
  };

  return {
    pqSeed,
    pqKeyPair,
    pqScriptHash,
    everydayEntropy,
    everydayWords,
    everydayMnemonic,
    recoveryCode,
    wipe,
  };
}

function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return out;
}

function base32Decode(str: string): Uint8Array {
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]!;
    const idx = CROCKFORD_DECODE[ch];
    if (idx === undefined) {
      throw new Error(`Invalid character "${ch}" in recovery code`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new Error("Invalid trailing padding bits in recovery code");
  }
  return new Uint8Array(bytes);
}

/**
 * Encode a 32-byte master secret into a human-readable, checksummed recovery
 * code (`CTN1-XXXX-XXXX-...`) that restores BOTH accounts.
 */
export function encodeRecoveryCode(masterSecret: Uint8Array): string {
  if (masterSecret.length !== MASTER_SECRET_BYTES) {
    throw new Error(
      `Master secret must be ${MASTER_SECRET_BYTES} bytes, got ${masterSecret.length}`,
    );
  }
  const body = new Uint8Array(1 + MASTER_SECRET_BYTES);
  body[0] = RECOVERY_VERSION;
  body.set(masterSecret, 1);

  const hash = sha256(body);
  const payload = new Uint8Array(RECOVERY_PAYLOAD_BYTES);
  payload.set(body, 0);
  payload.set(hash.subarray(0, RECOVERY_CHECKSUM_BYTES), 1 + MASTER_SECRET_BYTES);

  const encoded = base32Encode(payload); // 56 chars (14 groups of 4)
  const groups: string[] = [];
  for (let i = 0; i < encoded.length; i += 4) {
    groups.push(encoded.slice(i, i + 4));
  }
  body.fill(0);
  payload.fill(0);
  return `${RECOVERY_PREFIX}-${groups.join("-")}`;
}

/**
 * Decode and verify a recovery code (`CTN1-...`), returning the exact 32-byte
 * master secret needed to restore BOTH accounts.
 */
export function decodeRecoveryCode(code: string): Uint8Array {
  const cleaned = code.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (!cleaned.startsWith(RECOVERY_PREFIX)) {
    throw new Error(`Recovery code must start with "${RECOVERY_PREFIX}-"`);
  }
  const dataPart = cleaned.slice(RECOVERY_PREFIX.length);
  if (dataPart.length !== 56) {
    throw new Error(
      `Recovery code has wrong length (expected 56 characters after ${RECOVERY_PREFIX}, got ${dataPart.length})`,
    );
  }
  const payload = base32Decode(dataPart);
  if (payload.length !== RECOVERY_PAYLOAD_BYTES) {
    throw new Error(
      `Decoded recovery payload has wrong length (${payload.length} bytes)`,
    );
  }
  const version = payload[0];
  if (version !== RECOVERY_VERSION) {
    throw new Error(`Unsupported recovery code version: ${version}`);
  }
  const body = payload.subarray(0, 1 + MASTER_SECRET_BYTES);
  const expected = sha256(body);
  for (let i = 0; i < RECOVERY_CHECKSUM_BYTES; i++) {
    if (payload[1 + MASTER_SECRET_BYTES + i] !== expected[i]) {
      throw new Error(
        "Recovery code checksum mismatch — please check for typos",
      );
    }
  }
  const secret = new Uint8Array(MASTER_SECRET_BYTES);
  secret.set(payload.subarray(1, 1 + MASTER_SECRET_BYTES));
  payload.fill(0);
  return secret;
}

/** Convenience: restore BOTH accounts directly from a recovery code string. */
export function restoreAccountsFromRecoveryCode(
  code: string,
): DerivedCetoneAccounts {
  const secret = decodeRecoveryCode(code);
  try {
    return deriveAccountsFromMasterSecret(secret);
  } finally {
    secret.fill(0);
  }
}
