import {
  applyCborEncoding,
  resolveScriptHash,
  serializePlutusScript,
} from "@meshsdk/core";
import { getBundledCetoneValidators, hasBundledBlueprint } from "./cetone.js";
import { keygenPqKeyPair, pqCredentialScript } from "./pq/slh_dsa.js";
import { LANGUAGE_VERSION } from "./types.js";

function main(): void {
  const cmd = process.argv[2] ?? "status";
  if (cmd === "status") {
    console.log("Cetone Off-Chain CLI");
    console.log("  Blueprint bundled:", hasBundledBlueprint());
    if (hasBundledBlueprint()) {
      const v = getBundledCetoneValidators();
      const swapCode = applyCborEncoding(v.swapOrderSpend);
      const swapHash = resolveScriptHash(swapCode, LANGUAGE_VERSION);
      const swapAddr = serializePlutusScript(
        { code: swapCode, version: LANGUAGE_VERSION },
        undefined,
        0,
      ).address;
      const vestCode = applyCborEncoding(v.pqVestingSpend);
      const vestHash = resolveScriptHash(vestCode, LANGUAGE_VERSION);
      const vestAddr = serializePlutusScript(
        { code: vestCode, version: LANGUAGE_VERSION },
        undefined,
        0,
      ).address;
      console.log("  swap_order hash:  ", swapHash);
      console.log("  swap_order addr:  ", swapAddr);
      console.log("  pq_vesting hash:  ", vestHash);
      console.log("  pq_vesting addr:  ", vestAddr);
    }
    return;
  }

  if (cmd === "keygen-pq") {
    const kp = keygenPqKeyPair();
    const { scriptHash } = pqCredentialScript(kp.publicKeyHex);
    console.log(JSON.stringify({ ...kp, pqScriptHash: scriptHash }, null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}. Use "status" or "keygen-pq".`);
  process.exit(1);
}

main();
