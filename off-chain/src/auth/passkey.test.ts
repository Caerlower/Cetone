import { MeshWallet } from "@meshsdk/core";
import { validateMnemonic } from "@scure/bip39";
import { wordlist as englishWordlist } from "@scure/bip39/wordlists/english.js";
import { describe, expect, it } from "vitest";

import {
  decodeRecoveryCode,
  deriveAccountsFromMasterSecret,
  encodeRecoveryCode,
  EVERYDAY_ENTROPY_BYTES,
  generateRecoveryOnlySecret,
  HKDF_LABEL_EVERYDAY_BIP39,
  HKDF_LABEL_PQ_SEED,
  PQ_SEED_BYTES,
  restoreAccountsFromRecoveryCode,
} from "./kdf.js";
import {
  createPasskeyWithPrf,
  PrfUnsupportedError,
  unlockPasskeyWithPrf,
} from "./webauthn.js";
import { signSlhDsa128s, verifySlhDsa128s } from "../pq/slh_dsa.js";

function makeFakeCredential(
  rawIdBytes: Uint8Array,
  extResults: Record<string, unknown>,
): PublicKeyCredential {
  return {
    id: "fake-id",
    type: "public-key",
    rawId: rawIdBytes.buffer.slice(
      rawIdBytes.byteOffset,
      rawIdBytes.byteOffset + rawIdBytes.byteLength,
    ),
    response: {} as AuthenticatorResponse,
    authenticatorAttachment: "platform",
    getClientExtensionResults: () => extResults as AuthenticationExtensionsClientOutputs,
    toJSON: () => ({}),
  } as unknown as PublicKeyCredential;
}

describe("Cetone HKDF key separation, recovery code, and WebAuthn PRF", () => {
  it("derives independent 48-byte SLH-DSA seed and 24-word Cardano BIP39 phrase with distinct HKDF labels", async () => {
    expect(HKDF_LABEL_PQ_SEED).not.toBe(HKDF_LABEL_EVERYDAY_BIP39);

    const prfOutput = new Uint8Array(32);
    for (let i = 0; i < 32; i++) prfOutput[i] = i + 1;

    const derived = deriveAccountsFromMasterSecret(prfOutput);
    expect(derived.pqSeed.length).toBe(PQ_SEED_BYTES); // 48 bytes
    expect(derived.everydayEntropy.length).toBe(EVERYDAY_ENTROPY_BYTES); // 32 bytes
    expect(derived.everydayWords.length).toBe(24);
    expect(validateMnemonic(derived.everydayMnemonic, englishWordlist)).toBe(true);

    // Sibling HKDF outputs must be completely distinct (Everyday entropy shares no prefix/bytes with PQ seed)
    expect(Buffer.from(derived.pqSeed.subarray(0, 32)).equals(Buffer.from(derived.everydayEntropy))).toBe(
      false,
    );
    expect(Buffer.from(derived.everydayEntropy).equals(Buffer.from(prfOutput))).toBe(
      false,
    );

    // PQ keypair derived from the 48-byte seed signs & verifies FIPS 205 SLH-DSA-SHA2-128s
    const msg = new Uint8Array(32).fill(0xab);
    const sig = signSlhDsa128s(msg, derived.pqKeyPair.secretKeyHex);
    expect(sig.length).toBe(7856);
    expect(verifySlhDsa128s(sig, msg, derived.pqKeyPair.publicKeyHex)).toBe(true);

    // Standard Cardano derivation via MeshWallet produces a valid deterministic preprod address
    const wallet1 = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words: derived.everydayWords },
    });
    await wallet1.init();
    const addr1 = await wallet1.getChangeAddress();
    expect(addr1).toMatch(/^addr_test1[0-9a-z]+$/);

    // Deriving again from the same master secret is 100% deterministic
    const derivedAgain = deriveAccountsFromMasterSecret(prfOutput);
    expect(derivedAgain.pqKeyPair.publicKeyHex).toBe(derived.pqKeyPair.publicKeyHex);
    expect(derivedAgain.pqScriptHash).toBe(derived.pqScriptHash);
    expect(derivedAgain.everydayMnemonic).toBe(derived.everydayMnemonic);

    // Wiping zeroes mutable secret buffers in memory
    derived.wipe();
    expect(derived.pqSeed.every((b) => b === 0)).toBe(true);
    expect(derived.everydayEntropy.every((b) => b === 0)).toBe(true);
  });

  it("recovery code restores BOTH accounts identically and catches typos/corruption", () => {
    const masterSecret = generateRecoveryOnlySecret();
    const original = deriveAccountsFromMasterSecret(masterSecret);
    const code = encodeRecoveryCode(masterSecret);

    expect(code).toBe(original.recoveryCode);
    expect(code).toMatch(/^CTN1(-[0-9A-HJKMNP-TV-Z]{4}){14}$/);

    // Case-insensitive and whitespace/hyphen tolerant restore
    const restored = restoreAccountsFromRecoveryCode(
      `  ${code.toLowerCase().replace(/-/g, " ")}  `,
    );
    expect(restored.pqKeyPair.publicKeyHex).toBe(original.pqKeyPair.publicKeyHex);
    expect(restored.pqKeyPair.secretKeyHex).toBe(original.pqKeyPair.secretKeyHex);
    expect(restored.pqScriptHash).toBe(original.pqScriptHash);
    expect(restored.everydayMnemonic).toBe(original.everydayMnemonic);
    expect(restored.everydayWords).toEqual(original.everydayWords);

    // Flip a single character -> checksum rejects
    const lastChar = code[code.length - 1]!;
    const badChar = lastChar === "0" ? "1" : "0";
    const tampered = code.slice(0, -1) + badChar;
    expect(() => decodeRecoveryCode(tampered)).toThrow(/checksum/i);

    // Wrong prefix / length rejected
    expect(() => decodeRecoveryCode("BAD1-" + code.slice(5))).toThrow(/CTN1/);
    expect(() => decodeRecoveryCode("CTN1-ABCD")).toThrow(/length/i);
  });

  it("creates passkey with rpId=hostname and handles both immediate PRF and 2-step create->get PRF", async () => {
    const rawId = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const prfBytes = new Uint8Array(32).fill(0x55);

    // Case A: authenticator returns prf.results.first directly on create()
    let seenCreateRpId = "";
    const credsImmediate = {
      create: async (opts?: CredentialCreationOptions) => {
        seenCreateRpId = opts?.publicKey?.rp?.id ?? "";
        return makeFakeCredential(rawId, {
          prf: { enabled: true, results: { first: prfBytes.buffer } },
        });
      },
      get: async () => null,
    };

    const resA = await createPasskeyWithPrf({
      rpId: "cetone.example",
      credentialsContainer: credsImmediate,
    });
    expect(seenCreateRpId).toBe("cetone.example");
    expect(resA.rpId).toBe("cetone.example");
    expect(Buffer.from(resA.prfOutput).equals(Buffer.from(prfBytes))).toBe(true);

    // Case B: authenticator returns prf.enabled=true on create(), then results.first on get()
    let seenGetRpId = "";
    const credsTwoStep = {
      create: async () =>
        makeFakeCredential(rawId, { prf: { enabled: true } }),
      get: async (opts?: CredentialRequestOptions) => {
        seenGetRpId = opts?.publicKey?.rpId ?? "";
        return makeFakeCredential(rawId, {
          prf: { results: { first: prfBytes.buffer } },
        });
      },
    };

    const resB = await createPasskeyWithPrf({
      rpId: "localhost",
      credentialsContainer: credsTwoStep,
    });
    expect(seenGetRpId).toBe("localhost");
    expect(Buffer.from(resB.prfOutput).equals(Buffer.from(prfBytes))).toBe(true);

    // Unlocking with the same passkey reproduces the exact same BOTH accounts as the recovery code
    const unlocked = await unlockPasskeyWithPrf({
      rpId: "localhost",
      credentialId: resB.credentialId,
      credentialsContainer: credsTwoStep,
    });
    const fromPasskey = deriveAccountsFromMasterSecret(unlocked.prfOutput);
    const fromRecovery = restoreAccountsFromRecoveryCode(fromPasskey.recoveryCode);
    expect(fromRecovery.pqScriptHash).toBe(fromPasskey.pqScriptHash);
    expect(fromRecovery.everydayMnemonic).toBe(fromPasskey.everydayMnemonic);
  });

  it("throws PrfUnsupportedError when authenticator does not support WebAuthn PRF", async () => {
    const rawId = new Uint8Array([9, 8, 7, 6]);
    const credsNoPrf = {
      create: async () =>
        makeFakeCredential(rawId, { prf: { enabled: false } }),
      get: async () => null,
    };

    await expect(
      createPasskeyWithPrf({
        rpId: "localhost",
        credentialsContainer: credsNoPrf,
      }),
    ).rejects.toBeInstanceOf(PrfUnsupportedError);
  });
});
