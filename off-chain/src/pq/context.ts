/**
 * TypeScript port of `third_party/slh-dsa/context.py` and the v3 intent
 * builder from `cardanobikes/cardano-slh-dsa-wallet@877da2c`.
 */

import { blake2b } from "@noble/hashes/blake2.js";
import {
  encodePData,
  pBytes,
  pConstr,
  pInt,
  pList,
  pMap,
  type PData,
  SLH_DSA_V3_DOMAIN,
} from "./pdata.js";

export const NONE: PData = pConstr(1, []);
export const some = (x: PData): PData => pConstr(0, [x]);
export const vkCred = (h: Uint8Array): PData => pConstr(0, [pBytes(h)]);
export const scriptCred = (h: Uint8Array): PData => pConstr(1, [pBytes(h)]);

export const address = (payment: PData, stake?: PData): PData =>
  pConstr(0, [payment, stake !== undefined ? some(pConstr(0, [stake])) : NONE]);

export const lovelace = (n: bigint | number): PData =>
  pMap([[pBytes(new Uint8Array(0)), pMap([[pBytes(new Uint8Array(0)), pInt(n)]])]]);

export const NO_DATUM: PData = pConstr(0, []);
export const inlineDatum = (d: PData): PData => pConstr(2, [d]);

export const output = (
  addr: PData,
  value: PData,
  datum: PData = NO_DATUM,
  refScript: PData = NONE,
): PData => pConstr(0, [addr, value, datum, refScript]);

export const outRef = (txid: Uint8Array, index: bigint | number): PData =>
  pConstr(0, [pBytes(txid), pInt(index)]);

export const txIn = (ref: PData, out: PData): PData => pConstr(0, [ref, out]);
export const spendPurpose = (ref: PData): PData => pConstr(1, [ref]);

export const EVERYTHING: PData = pConstr(0, [
  pConstr(0, [pConstr(0, []), pConstr(1, [])]),
  pConstr(0, [pConstr(2, []), pConstr(1, [])]),
]);

export const txInfo = (
  inputs: PData[],
  outputs: PData[],
  fee: bigint | number,
  redeemers: [PData, PData][],
  txid: Uint8Array,
  referenceInputs: PData[] = [],
): PData =>
  pConstr(0, [
    pList(inputs),
    pList(referenceInputs),
    pList(outputs),
    pInt(fee),
    pMap([]),
    pList([]),
    pMap([]),
    EVERYTHING,
    pList([]),
    pMap(redeemers),
    pMap([]),
    pBytes(txid),
    pMap([]),
    pList([]),
    NONE,
    NONE,
  ]);

export const spendingContext = (
  info: PData,
  redeemer: PData,
  ownRef: PData,
  datum?: PData,
): PData =>
  pConstr(0, [
    info,
    redeemer,
    pConstr(1, [ownRef, datum !== undefined ? some(datum) : NONE]),
  ]);

/** Indices of TxInfo fields signed by slh_dsa_wallet_v3 (after input refs). */
const SIGNED_FIELD_INDICES = [2, 3, 4, 5, 6, 7, 12, 13, 15] as const;

/**
 * Compute the exact v3 signed intent digest directly from a Plutus V3
 * ScriptContext (Constr 0 [txInfo, redeemer, scriptInfo]):
 *
 *   blake2b_256(
 *     "BIKES/slh-dsa-wallet/v3" ||
 *     serialiseData([input_refs, outputs, fee, mint, certificates, withdrawals,
 *                    validity_range, votes, proposals, donation])
 *   )
 */
export function intentV3OfContext(
  ctx: PData,
  domain: Uint8Array = SLH_DSA_V3_DOMAIN,
): Uint8Array {
  if (ctx.kind !== "constr" || ctx.tag !== 0 || ctx.fields.length < 1) {
    throw new Error("Expected ScriptContext Constr 0");
  }
  const info = ctx.fields[0]!;
  if (info.kind !== "constr" || info.tag !== 0 || info.fields.length < 16) {
    throw new Error("Expected TxInfo Constr 0 with 16 fields");
  }
  const inputsField = info.fields[0]!;
  if (inputsField.kind !== "list") {
    throw new Error("Expected TxInfo.inputs to be a list");
  }
  const inputRefs = pList(
    inputsField.items.map((txInInfo) => {
      if (txInInfo.kind !== "constr" || txInInfo.fields.length < 1) {
        throw new Error("Expected TxInInfo Constr");
      }
      return txInInfo.fields[0]!;
    }),
  );

  const signedList = pList([
    inputRefs,
    ...SIGNED_FIELD_INDICES.map((k) => info.fields[k]!),
  ]);
  const encoded = encodePData(signedList);
  const preimage = new Uint8Array(domain.length + encoded.length);
  preimage.set(domain, 0);
  preimage.set(encoded, domain.length);
  return blake2b(preimage, { dkLen: 32 });
}
