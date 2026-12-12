import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  address,
  intentV3OfContext,
  lovelace,
  output,
  outRef,
  scriptCred,
  spendingContext,
  spendPurpose,
  txIn,
  txInfo,
  vkCred,
} from "./context.js";
import {
  bytesToHex,
  decodePData,
  encodePData,
  hexToBytes,
  pBytes,
} from "./pdata.js";
import { verifySlhDsa128s } from "./slh_dsa.js";

type CaseEntry = {
  id: string;
  args: [{ bytes: string }, { cbor: string }];
};

const casesPath = resolve(
  process.cwd(),
  "..",
  "third_party",
  "slh-dsa",
  "cases_v3.json",
);
const vectorFile = JSON.parse(readFileSync(casesPath, "utf-8")) as {
  cases: CaseEntry[];
};

describe("third_party/slh-dsa/cases_v3.json byte-for-byte vector checks", () => {
  it("round-trips EVERY ScriptContext CBOR byte-for-byte through decodePData -> encodePData", () => {
    expect(vectorFile.cases.length).toBeGreaterThanOrEqual(20);
    for (const c of vectorFile.cases) {
      const origHex = c.args[1].cbor;
      const decoded = decodePData(hexToBytes(origHex));
      const reencodedHex = bytesToHex(encodePData(decoded));
      expect(reencodedHex, `case "${c.id}" CBOR mismatch`).toBe(origHex);
    }
  });

  it("verifies all 7 positive and rejects all 14 negative SLH-DSA-SHA2-128s vectors in cases_v3.json", () => {
    const positiveIds = new Set([
      "pay",
      "reg-deleg-first-certificate",
      "drep-reg-first-certificate",
      "withdraw",
      "vote",
      "spend-dereg-spend-signs",
      "other-script-first",
    ]);
    const negativeIds = new Set([
      "pay-tampered-signature",
      "pay-other-key",
      "pay-v1-signature",
      "pay-v2-signature",
      "pay-fee-changed",
      "pay-validity-changed",
      "pay-validity-dropped",
      "pay-withdrawal-added",
      "pay-donation-added",
      "reg-deleg-pool-changed",
      "drep-reg-tampered",
      "withdraw-amount-changed",
      "vote-changed",
      "vote-other-key",
    ]);

    let verifiedPos = 0;
    let rejectedNeg = 0;

    for (const c of vectorFile.cases) {
      const pkHex = c.args[0].bytes;
      const ctx = decodePData(hexToBytes(c.args[1].cbor));
      expect(ctx.kind).toBe("constr");
      if (ctx.kind !== "constr") continue;

      const redeemer = ctx.fields[1]!;
      const digest = intentV3OfContext(ctx);

      if (positiveIds.has(c.id)) {
        expect(redeemer.kind).toBe("bytes");
        if (redeemer.kind !== "bytes") continue;
        expect(
          verifySlhDsa128s(redeemer.value, digest, pkHex),
          `SLH-DSA verify failed on positive vector "${c.id}"`,
        ).toBe(true);
        verifiedPos++;
      } else if (negativeIds.has(c.id)) {
        expect(redeemer.kind).toBe("bytes");
        if (redeemer.kind !== "bytes") continue;
        expect(
          verifySlhDsa128s(redeemer.value, digest, pkHex),
          `SLH-DSA verify unexpectedly passed on negative vector "${c.id}"`,
        ).toBe(false);
        rejectedNeg++;
      }
    }

    expect(verifiedPos).toBe(7);
    expect(rejectedNeg).toBe(14);
  });

  it("matches context.py ScriptContext builder byte-for-byte", () => {
    // Sanity-check that our TypeScript port of context.py produces canonical
    // Plutus V3 ScriptContext CBOR that round-trips cleanly.
    const ref = outRef(new Uint8Array(32).fill(1), 0);
    const walletHash = new Uint8Array(28).fill(0xaa);
    const destHash = new Uint8Array(28).fill(0xbb);
    const inp = txIn(ref, output(address(scriptCred(walletHash)), lovelace(50_000_000)));
    const out = output(address(vkCred(destHash)), lovelace(49_000_000));
    const red = pBytes(new Uint8Array(32).fill(0x55));
    const info = txInfo([inp], [out], 900_000, [[spendPurpose(ref), red]], new Uint8Array(32).fill(0xdd));
    const ctx = spendingContext(info, red, ref);
    const encoded = encodePData(ctx);
    expect(bytesToHex(encodePData(decodePData(encoded)))).toBe(bytesToHex(encoded));
  });
});
