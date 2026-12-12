/**
 * SLH-DSA-SHA2-128s (FIPS 205) post-quantum credential & transaction signer.
 *
 * Uses the unchanged third-party `slh_dsa_wallet_v3` UPLC script
 * (Apache-2.0, github.com/cardanobikes/cardano-slh-dsa-wallet, commit 877da2c)
 * as a withdraw-0 credential, parameterized by the user's 32-byte PQ public key.
 *
 * Signing uses `@noble/post-quantum/slh-dsa.js` (`slh_dsa_sha2_128s`) in pure
 * FIPS 205 mode with empty context — 100% pure TypeScript/JS, works identically
 * in Node and browser with zero backend.
 */

import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import {
  applyParamsToScript,
  builtinByteString,
  core,
  type PlutusScript,
  resolveScriptHash,
} from "@meshsdk/core";

import { SLH_DSA_WALLET_V3_FLAT_HEX } from "../blueprint.generated.js";
import { LANGUAGE_VERSION, type PqKeyPair, type SlotTiming } from "../types.js";
import { bytesToHex, computeSlhDsaV3Intent, hexToBytes } from "./pdata.js";

/** Fixed 7,856-byte FIPS 205 SLH-DSA-SHA2-128s signature size. */
export const SLH_DSA_SIG_BYTES = 7856;

/** Dummy 7,856-byte zero signature used in Pass 1 to lock exact tx size & fee. */
export const DUMMY_SLH_DSA_SIG_HEX = "00".repeat(SLH_DSA_SIG_BYTES);

/**
 * Declared exUnits for `slh_dsa_wallet_v3` verification, fixed BEFORE signing
 * (never rebalanced after signing because fee is inside the signed intent).
 * WOTS+ verification cost varies with the signed digest (typical 1.89B–2.25B
 * CPU, 2.62M–2.95M mem); 2.6B CPU / 3.3M mem covers worst-case digests safely.
 */
export const PQ_VERIFY_EX_UNITS = {
  mem: 3_300_000,
  steps: 2_600_000_000,
};

/** Wrap raw flat UPLC hex in a single CBOR byte string (CIP-57 compiledCode format). */
export function flatHexToSingleCbor(flatHex: string): string {
  const bytes = hexToBytes(flatHex);
  const writer = new core.CborWriter();
  writer.writeByteString(bytes);
  return writer.encodeAsHex();
}

/** Generate a fresh (or deterministic from 48-byte seed) SLH-DSA-SHA2-128s keypair. */
export function keygenPqKeyPair(seed?: Uint8Array): PqKeyPair {
  const { publicKey, secretKey } = slh_dsa_sha2_128s.keygen(seed);
  return {
    publicKeyHex: bytesToHex(publicKey),
    secretKeyHex: bytesToHex(secretKey),
  };
}

/** Sign a 32-byte digest with SLH-DSA-SHA2-128s (FIPS 205 pure mode, empty context). */
export function signSlhDsa128s(
  message: Uint8Array,
  secretKeyHex: string,
): Uint8Array {
  return slh_dsa_sha2_128s.sign(message, hexToBytes(secretKeyHex));
}

/** Verify an SLH-DSA-SHA2-128s signature locally. */
export function verifySlhDsa128s(
  signature: Uint8Array,
  message: Uint8Array,
  publicKeyHex: string,
): boolean {
  return slh_dsa_sha2_128s.verify(signature, message, hexToBytes(publicKeyHex));
}

/**
 * Parameterize the unchanged `slh_dsa_wallet_v3` script with the user's 32-byte
 * SLH-DSA-SHA2-128s public key, returning the Plutus V3 script & its script hash.
 */
export function pqCredentialScript(publicKeyHex: string): {
  script: PlutusScript;
  scriptHash: string;
} {
  if (!SLH_DSA_WALLET_V3_FLAT_HEX) {
    throw new Error(
      "SLH_DSA_WALLET_V3_FLAT_HEX was not bundled. Run `npm run bundle-blueprint`.",
    );
  }
  if (publicKeyHex.length !== 64) {
    throw new Error(
      `SLH-DSA-SHA2-128s public key must be 32 bytes (64 hex chars), got ${publicKeyHex.length}`,
    );
  }
  const singleCbor = flatHexToSingleCbor(SLH_DSA_WALLET_V3_FLAT_HEX);
  const code = applyParamsToScript(
    singleCbor,
    [builtinByteString(publicKeyHex)],
    "JSON",
  );
  const script: PlutusScript = { code, version: LANGUAGE_VERSION };
  const scriptHash = resolveScriptHash(code, LANGUAGE_VERSION);
  return { script, scriptHash };
}

/**
 * Pass 2 of the two-pass PQ transaction signer:
 *
 * 1. Computes the exact `slh_dsa_wallet_v3` intent digest from the finalized
 *    Pass 1 transaction CBOR.
 * 2. Signs the digest with SLH-DSA-SHA2-128s (7,856 bytes).
 * 3. Replaces the 7,856-byte zero placeholder redeemer in the witness set with
 *    the real signature (preserving exact tx byte length, fee, and exUnits).
 * 4. Recomputes `script_data_hash` on the tx body using the Plutus V3 cost
 *    model from the chain.
 *
 * Because `script_data_hash` is not part of `TxInfo`, the signed intent remains
 * 100% identical!
 */
export function patchAndSignPqTx(
  draftTxHex: string,
  pqSecretKeyHex: string,
  timing: SlotTiming,
  costModelV3: number[],
): { txHex: string; txHash: string; intentHex: string; signatureHex: string } {
  const intent = computeSlhDsaV3Intent(draftTxHex, timing);
  const signature = signSlhDsa128s(intent, pqSecretKeyHex);
  const signatureHex = bytesToHex(signature);

  const tx = core.Transaction.fromCbor(core.HexBlob(draftTxHex));
  const witnessSet = tx.witnessSet();
  const redeemersObj = witnessSet.redeemers();
  if (!redeemersObj) {
    throw new Error("Draft PQ transaction has no redeemers in witness set");
  }

  let patched = false;
  const updatedRedeemers = redeemersObj.values().map((r) => {
    const data = r.data();
    const asBytes = data.asBoundedBytes();
    if (
      asBytes &&
      asBytes.length === SLH_DSA_SIG_BYTES &&
      asBytes.every((b) => b === 0)
    ) {
      patched = true;
      return new core.Redeemer(
        r.tag(),
        r.index(),
        core.PlutusData.newBytes(signature),
        r.exUnits(),
      );
    }
    return r;
  });

  if (!patched) {
    throw new Error(
      "Could not find 7,856-byte zero placeholder redeemer in draft PQ transaction",
    );
  }

  const newRedeemers = core.Redeemers.fromCore(
    updatedRedeemers.map((r) => r.toCore()),
  );
  witnessSet.setRedeemers(newRedeemers);

  const costModels = new core.Costmdls();
  costModels.insert(core.CostModel.newPlutusV3(costModelV3));

  const datums = witnessSet.plutusData();
  const scriptDataHash = core.hashScriptData(
    costModels,
    newRedeemers,
    datums && datums.size() > 0 ? datums : undefined,
  );
  if (!scriptDataHash) {
    throw new Error("Failed to compute script_data_hash for PQ transaction");
  }

  const body = tx.body();
  body.setScriptDataHash(scriptDataHash);

  const finalTx = new core.Transaction(
    body,
    witnessSet,
    tx.auxiliaryData(),
  );
  const finalHex = finalTx.toCbor().toString();
  const txHash = finalTx.getId().toString();

  return {
    txHex: finalHex,
    txHash,
    intentHex: bytesToHex(intent),
    signatureHex,
  };
}
