import { describe, expect, it } from "vitest";
import {
  getBundledCetoneValidators,
  hasBundledBlueprint,
  mergeAssets,
  subtractAssets,
} from "./cetone.js";
import {
  bytesToHex,
  encodePData,
  hexToBytes,
  pBytes,
  pConstr,
  pInt,
  pList,
  pMap,
} from "./pq/pdata.js";
import {
  keygenPqKeyPair,
  pqCredentialScript,
  signSlhDsa128s,
  SLH_DSA_SIG_BYTES,
  verifySlhDsa128s,
} from "./pq/slh_dsa.js";

describe("Cetone off-chain unit tests", () => {
  it("bundles pq_smart_wallet, swap_order, and pq_vesting validators", () => {
    expect(hasBundledBlueprint()).toBe(true);
    const v = getBundledCetoneValidators();
    expect(v.pqSmartWalletMint.length).toBeGreaterThan(20);
    expect(v.pqSmartWalletSpend.length).toBeGreaterThan(20);
    expect(v.swapOrderSpend.length).toBeGreaterThan(20);
    expect(v.pqVestingSpend.length).toBeGreaterThan(20);
  });

  it("generates SLH-DSA-SHA2-128s keys, signs 7856-byte FIPS 205 signatures, and derives PQ script hash", () => {
    const seed = new Uint8Array(48).fill(7);
    const kp = keygenPqKeyPair(seed);
    expect(kp.publicKeyHex).toHaveLength(64); // 32 bytes
    expect(kp.secretKeyHex).toHaveLength(128); // 64 bytes

    const msg = new Uint8Array(32).fill(0xab);
    const sig = signSlhDsa128s(msg, kp.secretKeyHex);
    expect(sig.length).toBe(SLH_DSA_SIG_BYTES);
    expect(verifySlhDsa128s(sig, msg, kp.publicKeyHex)).toBe(true);

    // Tampered message fails verification
    const badMsg = new Uint8Array(32).fill(0xac);
    expect(verifySlhDsa128s(sig, badMsg, kp.publicKeyHex)).toBe(false);

    // Parameterizes unchanged slh_dsa_wallet_v3 into a valid 28-byte script hash
    const { script, scriptHash } = pqCredentialScript(kp.publicKeyHex);
    expect(script.version).toBe("V3");
    expect(scriptHash).toMatch(/^[0-9a-f]{56}$/);
  });

  it("encodes Plutus Data matching serialiseData canonical CBOR", () => {
    // Empty list -> 0x80
    expect(bytesToHex(encodePData(pList([])))).toBe("80");
    // Non-empty list -> 0x9f ... 0xff
    expect(bytesToHex(encodePData(pList([pInt(1), pInt(2)])))).toBe("9f0102ff");
    // Constr 0 [] -> tag 121 (d879) + 80
    expect(bytesToHex(encodePData(pConstr(0, [])))).toBe("d87980");
    // Constr 1 [b"\xaa"] -> tag 122 (d87a) + 9f 41 aa ff
    expect(
      bytesToHex(encodePData(pConstr(1, [pBytes(hexToBytes("aa"))]))),
    ).toBe("d87a9f41aaff");
    // Empty map -> a0
    expect(bytesToHex(encodePData(pMap([])))).toBe("a0");
    // >64-byte bytestring uses indefinite chunked encoding 0x5f .. 0xff
    const big = new Uint8Array(70).fill(0x11);
    const encoded = encodePData(pBytes(big));
    expect(encoded[0]).toBe(0x5f);
    expect(encoded[encoded.length - 1]).toBe(0xff);
  });

  it("merges and subtracts multi-asset values safely", () => {
    const base = [
      { unit: "lovelace", quantity: "10000000" },
      { unit: "aabbcc", quantity: "5" },
    ];
    const merged = mergeAssets(base, [{ unit: "lovelace", quantity: "2500000" }]);
    expect(merged.find((a) => a.unit === "lovelace")?.quantity).toBe("12500000");

    const sub = subtractAssets(merged, [{ unit: "lovelace", quantity: "3000000" }]);
    expect(sub.find((a) => a.unit === "lovelace")?.quantity).toBe("9500000");

    expect(() =>
      subtractAssets(base, [{ unit: "aabbcc", quantity: "6" }]),
    ).toThrow();
  });
});
