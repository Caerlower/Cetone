import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export const CIP20_LABEL = 674;
export const CETONE_REF_PREFIX = "cetone:ref:";

export interface PaymentRequest {
  /** Bech32 Cardano address (addr1... or addr_test1...). */
  recipient: string;
  /** Positive integer amount in base units (lovelace for ADA, raw integer for native tokens). */
  amount: string;
  /** "lovelace" or lowercase hex policyId (56 chars) + hex assetName. */
  asset: string;
  /** Random 16-byte reference as 32 lowercase hex chars. */
  ref: string;
  /** Optional human-readable note (max 180 chars). */
  note?: string;
  /** Optional creation timestamp (ms) for UI display. */
  createdAt?: number;
}

export interface CreatePaymentRequestInput {
  recipient: string;
  amount: bigint | string | number;
  asset?: string;
  note?: string;
  /** Optional explicit 32-hex ref (for deterministic tests). Defaults to random 16 bytes. */
  ref?: string;
}

export interface ObservedPaymentOutput {
  address: string;
  amount: Array<{ unit: string; quantity: string }>;
}

export interface ObservedPaymentTx {
  txHash: string;
  outputs: ObservedPaymentOutput[];
  /** CIP-20 metadata (label 674) JSON value, e.g. { msg: ["cetone:ref:..."] }. */
  metadata674?: { msg?: unknown } | unknown;
}

export type PaymentRequestStatus =
  | {
      status: "paid";
      txHash: string;
      paidAmount: string;
    }
  | {
      status: "pending";
      reason?: string;
    };

const ADDRESS_RE = /^(addr|addr_test)1[0-9a-z]{20,120}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const HEX_REF_RE = /^[0-9a-f]{32}$/;
const NATIVE_ASSET_RE = /^[0-9a-f]{56,120}$/;

export function generatePaymentRef(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    throw new Error("Secure random generator unavailable for payment reference.");
  }
  return bytesToHex(bytes);
}

export function validatePaymentRequest(req: PaymentRequest): void {
  if (!req || typeof req !== "object") {
    throw new Error("Invalid payment request.");
  }
  if (!ADDRESS_RE.test(req.recipient)) {
    throw new Error("Invalid recipient address in payment request.");
  }
  if (!POSITIVE_INT_RE.test(req.amount)) {
    throw new Error("Payment request amount must be a positive integer.");
  }
  if (req.asset !== "lovelace" && !NATIVE_ASSET_RE.test(req.asset)) {
    throw new Error(
      "Payment request asset must be 'lovelace' or a hex policyId + assetName.",
    );
  }
  if (!HEX_REF_RE.test(req.ref)) {
    throw new Error(
      "Payment request reference must be a 16-byte (32-char) lowercase hex string.",
    );
  }
  if (req.note !== undefined && req.note.length > 180) {
    throw new Error("Payment request note must be 180 characters or fewer.");
  }
}

function computeRequestChecksum(req: PaymentRequest): string {
  const canonical = [
    "cetone-pay-v1",
    req.recipient,
    req.amount,
    req.asset,
    req.ref,
    req.note ?? "",
  ].join("|");
  return bytesToHex(sha256(utf8ToBytes(canonical))).slice(0, 12);
}

export function createPaymentRequest(
  input: CreatePaymentRequestInput,
): PaymentRequest {
  const amountStr =
    typeof input.amount === "bigint"
      ? input.amount.toString()
      : typeof input.amount === "number"
        ? Number.isInteger(input.amount)
          ? String(input.amount)
          : "invalid"
        : input.amount.trim();

  const req: PaymentRequest = {
    recipient: input.recipient.trim(),
    amount: amountStr,
    asset: (input.asset ?? "lovelace").trim().toLowerCase(),
    ref: (input.ref ?? generatePaymentRef()).trim().toLowerCase(),
    ...(input.note && input.note.trim() ? { note: input.note.trim() } : {}),
    createdAt: Date.now(),
  };
  validatePaymentRequest(req);
  return req;
}

/**
 * Encode a PaymentRequest into a shareable off-chain link with an integrity checksum
 * so accidental or malicious edits to any parameter are detected and rejected.
 */
export function encodePaymentRequestUrl(
  req: PaymentRequest,
  baseUrl: string,
): string {
  validatePaymentRequest(req);
  const url = new URL(baseUrl);
  url.searchParams.set("pay", "1");
  url.searchParams.set("to", req.recipient);
  url.searchParams.set("amt", req.amount);
  url.searchParams.set("asset", req.asset);
  url.searchParams.set("ref", req.ref);
  if (req.note) {
    url.searchParams.set("note", req.note);
  } else {
    url.searchParams.delete("note");
  }
  url.searchParams.set("chk", computeRequestChecksum(req));
  return url.toString();
}

/**
 * Parse and strictly validate a payment request URL or query string.
 * Rejects missing fields, malformed values, or any edited/tampered parameters.
 */
export function parsePaymentRequestUrl(urlOrSearch: string): PaymentRequest {
  let params: URLSearchParams;
  try {
    if (urlOrSearch.startsWith("http://") || urlOrSearch.startsWith("https://")) {
      params = new URL(urlOrSearch).searchParams;
    } else {
      const q = urlOrSearch.startsWith("?") ? urlOrSearch : `?${urlOrSearch}`;
      params = new URLSearchParams(q);
    }
  } catch {
    throw new Error("Malformed payment request URL.");
  }

  if (params.get("pay") !== "1") {
    throw new Error("Not a valid Cetone payment request link (missing pay=1).");
  }

  const recipient = params.get("to") ?? "";
  const amount = params.get("amt") ?? "";
  const asset = params.get("asset") ?? "";
  const ref = params.get("ref") ?? "";
  const noteRaw = params.get("note");
  const chk = params.get("chk") ?? "";

  const req: PaymentRequest = {
    recipient,
    amount,
    asset,
    ref,
    ...(noteRaw ? { note: noteRaw } : {}),
  };

  validatePaymentRequest(req);

  const expectedChk = computeRequestChecksum(req);
  if (!chk || chk !== expectedChk) {
    throw new Error(
      "Payment request link failed integrity check (link was edited or corrupted).",
    );
  }

  return req;
}

/** Split a string into <= 64-byte UTF-8 chunks for Cardano CIP-20 metadata. */
function chunkCip20String(text: string): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const ch of text) {
    const candidate = current + ch;
    if (utf8ToBytes(candidate).length > 64) {
      if (current) chunks.push(current);
      current = ch;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Build CIP-20 (label 674) metadata `msg` lines carrying the 16-byte payment reference
 * and optional note.
 */
export function buildCip20RequestMetadata(
  ref: string,
  note?: string,
): { msg: string[] } {
  const normalizedRef = ref.trim().toLowerCase();
  if (!HEX_REF_RE.test(normalizedRef)) {
    throw new Error("Invalid 16-byte hex reference for CIP-20 metadata.");
  }
  const msg = [`${CETONE_REF_PREFIX}${normalizedRef}`];
  if (note && note.trim()) {
    msg.push(...chunkCip20String(note.trim()));
  }
  return { msg };
}

/**
 * Extract all `cetone:ref:<32-hex>` references from a CIP-20 (label 674) metadata object.
 */
export function extractCip20Refs(metadata674: unknown): string[] {
  if (!metadata674 || typeof metadata674 !== "object") return [];
  const msg = (metadata674 as { msg?: unknown }).msg;
  if (!Array.isArray(msg)) return [];
  const refs: string[] = [];
  for (const line of msg) {
    if (typeof line !== "string") continue;
    if (line.startsWith(CETONE_REF_PREFIX)) {
      const candidate = line.slice(CETONE_REF_PREFIX.length).trim().toLowerCase();
      if (HEX_REF_RE.test(candidate)) {
        refs.push(candidate);
      }
    }
  }
  return refs;
}

/**
 * Check whether a PaymentRequest has been paid in the observed transactions.
 * - Verifies CIP-20 metadata label 674 contains `cetone:ref:<ref>`.
 * - Verifies output to `req.recipient` has `>= req.amount` of `req.asset`.
 * - Enforces single-use via `consumedRefs`: a reference already marked paid
 *   cannot be marked paid a second time.
 */
export function checkPaymentRequestStatus(
  req: PaymentRequest,
  observedTxs: ObservedPaymentTx[],
  consumedRefs?: Set<string>,
): PaymentRequestStatus {
  validatePaymentRequest(req);

  if (consumedRefs?.has(req.ref)) {
    return {
      status: "pending",
      reason: "Reference already consumed by a previously settled request.",
    };
  }

  const requiredAmount = BigInt(req.amount);

  for (const tx of observedTxs) {
    const refs = extractCip20Refs(tx.metadata674);
    if (!refs.includes(req.ref)) continue;

    let totalPaidForAsset = 0n;
    for (const out of tx.outputs) {
      if (out.address !== req.recipient) continue;
      for (const item of out.amount) {
        if (item.unit.toLowerCase() === req.asset) {
          totalPaidForAsset += BigInt(item.quantity);
        }
      }
    }

    if (totalPaidForAsset >= requiredAmount) {
      consumedRefs?.add(req.ref);
      return {
        status: "paid",
        txHash: tx.txHash,
        paidAmount: totalPaidForAsset.toString(),
      };
    }
  }

  return { status: "pending" };
}

/**
 * Fetch recent transactions for `recipient` from Blockfrost and check payment request status.
 */
export async function watchPaymentRequestOnBlockfrost(
  blockfrostProjectId: string,
  req: PaymentRequest,
  consumedRefs?: Set<string>,
  network: "preprod" | "mainnet" = "preprod",
): Promise<PaymentRequestStatus> {
  const base =
    network === "mainnet"
      ? "https://cardano-mainnet.blockfrost.io/api/v0"
      : "https://cardano-preprod.blockfrost.io/api/v0";
  const headers = { project_id: blockfrostProjectId };

  const txListResp = await fetch(
    `${base}/addresses/${req.recipient}/transactions?count=20&order=desc`,
    { headers },
  );
  if (!txListResp.ok) {
    if (txListResp.status === 404) return { status: "pending" };
    throw new Error(`Blockfrost address tx lookup failed (${txListResp.status}).`);
  }
  const txList = (await txListResp.json()) as Array<{ tx_hash: string }>;
  const observed: ObservedPaymentTx[] = [];

  for (const item of txList) {
    const metaResp = await fetch(`${base}/txs/${item.tx_hash}/metadata`, {
      headers,
    });
    if (!metaResp.ok) continue;
    const metaArr = (await metaResp.json()) as Array<{
      label: string;
      json_metadata: unknown;
    }>;
    const m674 = metaArr.find((m) => m.label === String(CIP20_LABEL));
    if (!m674) continue;
    if (!extractCip20Refs(m674.json_metadata).includes(req.ref)) continue;

    const utxoResp = await fetch(`${base}/txs/${item.tx_hash}/utxos`, {
      headers,
    });
    if (!utxoResp.ok) continue;
    const utxoData = (await utxoResp.json()) as {
      outputs: ObservedPaymentOutput[];
    };
    observed.push({
      txHash: item.tx_hash,
      outputs: utxoData.outputs ?? [],
      metadata674: m674.json_metadata,
    });
  }

  return checkPaymentRequestStatus(req, observed, consumedRefs);
}
