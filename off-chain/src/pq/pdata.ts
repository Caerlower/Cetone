/**
 * Plutus Data CBOR encoding matching the on-chain `serialiseData` builtin
 * (ported from cardanobikes/cardano-slh-dsa-wallet@877da2c offchain/pdata.py)
 * and Plutus V3 TxInfo intent hashing for `slh_dsa_wallet_v3`.
 */

import { blake2b } from "@noble/hashes/blake2.js";
import { core } from "@meshsdk/core";
import type { SlotTiming } from "../types.js";

export const SLH_DSA_V3_DOMAIN = new TextEncoder().encode(
  "BIKES/slh-dsa-wallet/v3",
);

export type PData =
  | { kind: "constr"; tag: number; fields: PData[] }
  | { kind: "map"; pairs: [PData, PData][] }
  | { kind: "list"; items: PData[] }
  | { kind: "int"; value: bigint }
  | { kind: "bytes"; value: Uint8Array }
  | { kind: "raw"; cbor: Uint8Array };

export const pConstr = (tag: number, fields: PData[]): PData => ({
  kind: "constr",
  tag,
  fields,
});
export const pMap = (pairs: [PData, PData][]): PData => ({
  kind: "map",
  pairs,
});
export const pList = (items: PData[]): PData => ({ kind: "list", items });
export const pInt = (value: bigint | number): PData => ({
  kind: "int",
  value: BigInt(value),
});
export const pBytes = (value: Uint8Array): PData => ({ kind: "bytes", value });
export const pRaw = (cbor: Uint8Array): PData => ({ kind: "raw", cbor });

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) {
    throw new Error(`Invalid hex string length: ${clean.length}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function cborHead(major: number, n: bigint): Uint8Array {
  if (n < 24n) return new Uint8Array([(major << 5) | Number(n)]);
  if (n < 1n << 8n) return new Uint8Array([(major << 5) | 24, Number(n)]);
  if (n < 1n << 16n) {
    const v = Number(n);
    return new Uint8Array([(major << 5) | 25, (v >> 8) & 0xff, v & 0xff]);
  }
  if (n < 1n << 32n) {
    const v = Number(n);
    return new Uint8Array([
      (major << 5) | 26,
      (v >>> 24) & 0xff,
      (v >>> 16) & 0xff,
      (v >>> 8) & 0xff,
      v & 0xff,
    ]);
  }
  if (n < 1n << 64n) {
    const out = new Uint8Array(9);
    out[0] = (major << 5) | 27;
    let x = n;
    for (let i = 8; i >= 1; i--) {
      out[i] = Number(x & 0xffn);
      x >>= 8n;
    }
    return out;
  }
  throw new Error(`CBOR head value too large: ${n}`);
}

function encodeBytes(b: Uint8Array): Uint8Array {
  if (b.length <= 64) {
    return concatBytes([cborHead(2, BigInt(b.length)), b]);
  }
  const chunks: Uint8Array[] = [new Uint8Array([0x5f])];
  for (let i = 0; i < b.length; i += 64) {
    const slice = b.subarray(i, Math.min(i + 64, b.length));
    chunks.push(cborHead(2, BigInt(slice.length)), slice);
  }
  chunks.push(new Uint8Array([0xff]));
  return concatBytes(chunks);
}

function encodeList(items: PData[]): Uint8Array {
  if (items.length === 0) return new Uint8Array([0x80]);
  const chunks: Uint8Array[] = [new Uint8Array([0x9f])];
  for (const item of items) chunks.push(encodePData(item));
  chunks.push(new Uint8Array([0xff]));
  return concatBytes(chunks);
}

function bigIntToBytes(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array([0]);
  const hex = n.toString(16);
  return hexToBytes(hex.length % 2 === 0 ? hex : "0" + hex);
}

/**
 * Canonical Plutus Data CBOR encoding matching the on-chain `serialiseData`
 * builtin (definite empty list 0x80, indefinite non-empty lists 0x9f..0xff,
 * 64-byte chunked indefinite byte strings when > 64 bytes).
 */
export function encodePData(d: PData): Uint8Array {
  switch (d.kind) {
    case "raw":
      return d.cbor;
    case "constr": {
      const t = d.tag;
      if (t >= 0 && t < 7) {
        return concatBytes([cborHead(6, BigInt(121 + t)), encodeList(d.fields)]);
      }
      if (t >= 7 && t < 128) {
        return concatBytes([
          cborHead(6, BigInt(1280 + t - 7)),
          encodeList(d.fields),
        ]);
      }
      return concatBytes([
        cborHead(6, 102n),
        new Uint8Array([0x82]),
        encodePData(pInt(t)),
        encodeList(d.fields),
      ]);
    }
    case "map": {
      const chunks: Uint8Array[] = [cborHead(5, BigInt(d.pairs.length))];
      for (const [k, v] of d.pairs) {
        chunks.push(encodePData(k), encodePData(v));
      }
      return concatBytes(chunks);
    }
    case "list":
      return encodeList(d.items);
    case "int": {
      const v = d.value;
      const limit = 1n << 64n;
      if (v >= 0n && v < limit) return cborHead(0, v);
      if (v < 0n && v >= -limit) return cborHead(1, -1n - v);
      const mag = v >= 0n ? v : -1n - v;
      return concatBytes([
        cborHead(6, v >= 0n ? 2n : 3n),
        encodeBytes(bigIntToBytes(mag)),
      ]);
    }
    case "bytes":
      return encodeBytes(d.value);
  }
}

/** Decode CBOR Plutus Data (direct port of `third_party/slh-dsa/pdata.py` `decode`). */
export function decodePData(buf: Uint8Array): PData {
  const [val, next] = decodeAt(buf, 0);
  if (next !== buf.length) {
    throw new Error(`Trailing bytes after CBOR PlutusData: ${next} vs ${buf.length}`);
  }
  return val;
}

function readArg(buf: Uint8Array, i: number): [bigint | null, number] {
  const ai = buf[i]! & 31;
  if (ai < 24) return [BigInt(ai), i + 1];
  if (ai === 24) return [BigInt(buf[i + 1]!), i + 2];
  if (ai === 25) return [BigInt((buf[i + 1]! << 8) | buf[i + 2]!), i + 3];
  if (ai === 26) {
    let n = 0n;
    for (let k = 1; k <= 4; k++) n = (n << 8n) | BigInt(buf[i + k]!);
    return [n, i + 5];
  }
  if (ai === 27) {
    let n = 0n;
    for (let k = 1; k <= 8; k++) n = (n << 8n) | BigInt(buf[i + k]!);
    return [n, i + 9];
  }
  if (ai === 31) return [null, i + 1];
  throw new Error(`Unsupported CBOR additional info ${ai} at offset ${i}`);
}

function bytesToBigInt(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = 0; i < b.length; i++) n = (n << 8n) | BigInt(b[i]!);
  return n;
}

function decodeAt(buf: Uint8Array, i: number): [PData, number] {
  const major = buf[i]! >> 5;
  const [n, start] = readArg(buf, i);
  let j = start;
  if (major === 0) return [pInt(n!), j];
  if (major === 1) return [pInt(-1n - n!), j];
  if (major === 2) {
    if (n !== null) {
      const len = Number(n);
      return [pBytes(buf.slice(j, j + len)), j + len];
    }
    const chunks: Uint8Array[] = [];
    while (buf[j] !== 0xff) {
      const [chunk, next] = decodeAt(buf, j);
      if (chunk.kind !== "bytes") throw new Error("Expected bytes chunk");
      chunks.push(chunk.value);
      j = next;
    }
    return [pBytes(concatBytes(chunks)), j + 1];
  }
  if (major === 4) {
    const items: PData[] = [];
    if (n === null) {
      while (buf[j] !== 0xff) {
        const [item, next] = decodeAt(buf, j);
        items.push(item);
        j = next;
      }
      return [pList(items), j + 1];
    }
    const count = Number(n);
    for (let k = 0; k < count; k++) {
      const [item, next] = decodeAt(buf, j);
      items.push(item);
      j = next;
    }
    return [pList(items), j];
  }
  if (major === 5) {
    const pairs: [PData, PData][] = [];
    const count = Number(n!);
    for (let k = 0; k < count; k++) {
      const [key, nextK] = decodeAt(buf, j);
      const [val, nextV] = decodeAt(buf, nextK);
      pairs.push([key, val]);
      j = nextV;
    }
    return [pMap(pairs), j];
  }
  if (major === 6) {
    const [inner, next] = decodeAt(buf, j);
    const tag = Number(n!);
    if (tag >= 121 && tag < 128) {
      if (inner.kind !== "list") throw new Error("Expected list inside Constr");
      return [pConstr(tag - 121, inner.items), next];
    }
    if (tag >= 1280 && tag < 1401) {
      if (inner.kind !== "list") throw new Error("Expected list inside Constr");
      return [pConstr(tag - 1280 + 7, inner.items), next];
    }
    if (tag === 102) {
      if (
        inner.kind !== "list" ||
        inner.items.length !== 2 ||
        inner.items[0]!.kind !== "int" ||
        inner.items[1]!.kind !== "list"
      ) {
        throw new Error("Malformed tag-102 Constr");
      }
      return [pConstr(Number(inner.items[0]!.value), inner.items[1]!.items), next];
    }
    if (tag === 2) {
      if (inner.kind !== "bytes") throw new Error("Expected bytes for bignum");
      return [pInt(bytesToBigInt(inner.value)), next];
    }
    if (tag === 3) {
      if (inner.kind !== "bytes") throw new Error("Expected bytes for neg bignum");
      return [pInt(-1n - bytesToBigInt(inner.value)), next];
    }
  }
  throw new Error(`Unsupported CBOR major=${major} at offset ${i}`);
}

const P_NONE = pConstr(1, []);
const pSome = (x: PData) => pConstr(0, [x]);
const P_FALSE = pConstr(0, []);
const P_TRUE = pConstr(1, []);

function encodeCredential(cred: { type: number; hash: string }): PData {
  // Cardano SDK CredentialType: KeyHash = 0, ScriptHash = 1
  return pConstr(cred.type === 0 ? 0 : 1, [pBytes(hexToBytes(cred.hash))]);
}

function encodeAddress(bech32OrHex: string): PData {
  const addr = core.Address.fromBech32(bech32OrHex);
  const props = addr.getProps();
  if (!props.paymentPart) {
    throw new Error(`Unsupported Byron/non-Shelley address: ${bech32OrHex}`);
  }
  const payment = encodeCredential({
    type: props.paymentPart.type,
    hash: props.paymentPart.hash.toString(),
  });
  let staking: PData = P_NONE;
  if (props.delegationPart) {
    // Some(Inline(Credential)) -> Constr 0 [Constr 0 [cred]]
    staking = pSome(
      pConstr(0, [
        encodeCredential({
          type: props.delegationPart.type,
          hash: props.delegationPart.hash.toString(),
        }),
      ]),
    );
  }
  return pConstr(0, [payment, staking]);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

function encodeValue(
  coins: bigint,
  assetsMap?: Map<string, bigint>,
  includeZeroAda = false,
): PData {
  // Group by policyId -> [assetNameHex, qty]
  const policies = new Map<string, [Uint8Array, bigint][]>();
  if (coins !== 0n || includeZeroAda) {
    policies.set("", [[new Uint8Array(0), coins]]);
  }
  if (assetsMap) {
    for (const [assetId, qty] of assetsMap.entries()) {
      if (qty === 0n) continue;
      const policyHex = assetId.slice(0, 56);
      const nameHex = assetId.slice(56);
      const list = policies.get(policyHex) ?? [];
      list.push([hexToBytes(nameHex), qty]);
      policies.set(policyHex, list);
    }
  }
  const sortedPolicies = [...policies.entries()].sort(([a], [b]) =>
    compareBytes(hexToBytes(a), hexToBytes(b)),
  );
  const pairs: [PData, PData][] = sortedPolicies.map(([policyHex, tokens]) => {
    tokens.sort(([a], [b]) => compareBytes(a, b));
    return [
      pBytes(hexToBytes(policyHex)),
      pMap(tokens.map(([name, qty]) => [pBytes(name), pInt(qty)])),
    ];
  });
  return pMap(pairs);
}

function encodeCertificate(cert: ReturnType<typeof core.Certificate.prototype.toCore>): PData {
  // Plutus V3 TxCert:
  // 0: RegStaking(Credential, Option<Lovelace>)
  // 1: UnRegStaking(Credential, Option<Lovelace>)
  // 2: DelegStaking(Credential, Delegatee)
  // 3: RegDeleg(Credential, Delegatee, Lovelace)
  switch (cert.__typename) {
    case core.CertificateType.Registration: {
      const cred = encodeCredential({
        type: cert.stakeCredential.type,
        hash: cert.stakeCredential.hash.toString(),
      });
      return pConstr(0, [cred, pSome(pInt(cert.deposit))]);
    }
    case core.CertificateType.StakeRegistration: {
      const cred = encodeCredential({
        type: cert.stakeCredential.type,
        hash: cert.stakeCredential.hash.toString(),
      });
      return pConstr(0, [cred, P_NONE]);
    }
    case core.CertificateType.Unregistration: {
      const cred = encodeCredential({
        type: cert.stakeCredential.type,
        hash: cert.stakeCredential.hash.toString(),
      });
      return pConstr(1, [cred, pSome(pInt(cert.deposit))]);
    }
    case core.CertificateType.StakeDeregistration: {
      const cred = encodeCredential({
        type: cert.stakeCredential.type,
        hash: cert.stakeCredential.hash.toString(),
      });
      return pConstr(1, [cred, P_NONE]);
    }
    default:
      throw new Error(`Unsupported certificate type for PQ intent: ${cert.__typename}`);
  }
}

function slotToPosixMs(slot: number, timing: SlotTiming): bigint {
  return (
    BigInt(timing.zeroTime) +
    BigInt(slot - timing.zeroSlot) * BigInt(timing.slotLengthMs)
  );
}

function encodeValidityRange(
  startSlot: number | undefined,
  ttlSlot: number | undefined,
  timing: SlotTiming,
): PData {
  // LowerBound(bound_type, is_inclusive)
  const lower =
    startSlot === undefined
      ? pConstr(0, [pConstr(0, []), P_TRUE]) // NegInf, True
      : pConstr(0, [pConstr(1, [pInt(slotToPosixMs(startSlot, timing))]), P_TRUE]);
  // UpperBound: Cardano ttl is exclusive in Plutus V3 -> Finite(posix), False
  const upper =
    ttlSlot === undefined
      ? pConstr(0, [pConstr(2, []), P_TRUE]) // PosInf, True
      : pConstr(0, [pConstr(1, [pInt(slotToPosixMs(ttlSlot, timing))]), P_FALSE]);
  return pConstr(0, [lower, upper]);
}

/**
 * Compute the exact 32-byte `slh_dsa_wallet_v3` intent digest for a finalized
 * Cardano transaction CBOR hex:
 *
 *   blake2b_256(
 *     "BIKES/slh-dsa-wallet/v3" ||
 *     serialiseData([
 *       input_refs, outputs, fee, mint, certificates, withdrawals,
 *       validity_range, votes, proposals, donation
 *     ])
 *   )
 */
export function computeSlhDsaV3Intent(
  txHex: string,
  timing: SlotTiming,
): Uint8Array {
  const tx = core.Transaction.fromCbor(core.HexBlob(txHex));
  const body = tx.body();

  // 1. Input references — sorted canonically by (txId bytes, outputIndex)
  // as the Cardano ledger sorts txInfoInputs by TxIn.
  const rawInputs = body.inputs().values();
  const sortedInputs = [...rawInputs].sort((a, b) => {
    const cmp = compareBytes(
      hexToBytes(a.transactionId().toString()),
      hexToBytes(b.transactionId().toString()),
    );
    if (cmp !== 0) return cmp;
    return Number(a.index()) - Number(b.index());
  });
  const inputRefs = pList(
    sortedInputs.map((inp) =>
      pConstr(0, [
        pBytes(hexToBytes(inp.transactionId().toString())),
        pInt(inp.index()),
      ]),
    ),
  );

  // 2. Outputs — in exact tx body order
  const outputs = pList(
    body.outputs().map((out) => {
      const addrData = encodeAddress(out.address().toBech32());
      const val = out.amount();
      const multi = val.multiasset();
      const assetsMap = new Map<string, bigint>();
      if (multi) {
        for (const [assetId, qty] of multi.entries()) {
          assetsMap.set(assetId.toString(), qty);
        }
      }
      const valueData = encodeValue(val.coin(), assetsMap, false);

      // OutputDatum: 0 = NoOutputDatum, 1 = OutputDatumHash(hash), 2 = OutputDatum(data)
      let datumData: PData = pConstr(0, []);
      const datum = out.datum();
      if (datum) {
        const inline = datum.asInlineData();
        const hash = datum.asDataHash();
        if (inline) {
          datumData = pConstr(2, [pRaw(hexToBytes(inline.toCbor().toString()))]);
        } else if (hash) {
          datumData = pConstr(1, [pBytes(hexToBytes(hash.toString()))]);
        }
      }

      // ReferenceScript: Option<ScriptHash>
      let refScriptData: PData = P_NONE;
      const refScript = out.scriptRef();
      if (refScript) {
        refScriptData = pSome(pBytes(hexToBytes(refScript.hash().toString())));
      }

      return pConstr(0, [addrData, valueData, datumData, refScriptData]);
    }),
  );

  // 3. Fee
  const fee = pInt(body.fee());

  // 4. Mint (Plutus V3: NO zero-ADA entry; empty map if none)
  const mintMap = body.mint();
  const mintAssets = new Map<string, bigint>();
  if (mintMap) {
    for (const [assetId, qty] of mintMap.entries()) {
      mintAssets.set(assetId.toString(), qty);
    }
  }
  const mintData = encodeValue(0n, mintAssets, false);

  // 5. Certificates
  const certs = body.certs()?.values() ?? [];
  const certsData = pList(certs.map((c) => encodeCertificate(c.toCore())));

  // 6. Withdrawals — Map<Credential, Lovelace> sorted by credential bytes
  const rawWithdrawals = body.withdrawals();
  const wEntries: { cred: PData; sortKey: Uint8Array; amount: bigint }[] = [];
  if (rawWithdrawals) {
    for (const [rewardAddr, amount] of rawWithdrawals.entries()) {
      const addr = core.Address.fromBech32(rewardAddr.toString());
      const props = addr.getProps();
      const credObj = props.paymentPart!;
      const cred = encodeCredential({
        type: credObj.type,
        hash: credObj.hash.toString(),
      });
      // Ledger sorts Map<Credential, Lovelace> by (type tag, hash bytes)
      const hashBytes = hexToBytes(credObj.hash.toString());
      const sortKey = new Uint8Array(1 + hashBytes.length);
      sortKey[0] = credObj.type === 0 ? 0 : 1;
      sortKey.set(hashBytes, 1);
      wEntries.push({ cred, sortKey, amount });
    }
    wEntries.sort((a, b) => compareBytes(a.sortKey, b.sortKey));
  }
  const withdrawalsData = pMap(
    wEntries.map((e) => [e.cred, pInt(e.amount)]),
  );

  // 7. Validity range
  const validityData = encodeValidityRange(
    body.validityStartInterval(),
    body.ttl(),
    timing,
  );

  // 8. Votes (empty map)
  const votesData = pMap([]);

  // 9. Proposals (empty list)
  const proposalsData = pList([]);

  // 10. Treasury donation (Option<Lovelace>)
  const donationVal = body.donation();
  const donationData =
    donationVal !== undefined && donationVal > 0n
      ? pSome(pInt(donationVal))
      : P_NONE;

  const payload = encodePData(
    pList([
      inputRefs,
      outputs,
      fee,
      mintData,
      certsData,
      withdrawalsData,
      validityData,
      votesData,
      proposalsData,
      donationData,
    ]),
  );

  return blake2b(concatBytes([SLH_DSA_V3_DOMAIN, payload]), { dkLen: 32 });
}
