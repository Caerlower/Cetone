import { describe, expect, it } from "vitest";
import {
  buildCip20RequestMetadata,
  checkPaymentRequestStatus,
  createPaymentRequest,
  encodePaymentRequestUrl,
  extractCip20Refs,
  parsePaymentRequestUrl,
  type ObservedPaymentTx,
} from "./payment_request.js";

const VALID_ADDR =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";
const OTHER_ADDR =
  "addr_test1qp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqpqz2fxv2umyhttkxyx";
const SAMPLE_TOKEN =
  "a0028f350aaabe0545fdcb56b039bfb08e4bb4d8c4d7c3c7d481c235484f534b59";

describe("Off-chain Payment Requests", () => {
  it("creates, encodes, and parses a valid payment request link (ADA & native token)", () => {
    const req = createPaymentRequest({
      recipient: VALID_ADDR,
      amount: 50_000_000n,
      note: "Invoice #42",
    });
    expect(req.ref).toMatch(/^[0-9a-f]{32}$/);
    expect(req.asset).toBe("lovelace");
    expect(req.amount).toBe("50000000");

    const url = encodePaymentRequestUrl(req, "https://cetone.app/");
    const parsed = parsePaymentRequestUrl(url);
    expect(parsed).toEqual({
      recipient: VALID_ADDR,
      amount: "50000000",
      asset: "lovelace",
      ref: req.ref,
      note: "Invoice #42",
    });

    const tokenReq = createPaymentRequest({
      recipient: VALID_ADDR,
      amount: 250n,
      asset: SAMPLE_TOKEN,
    });
    const tokenUrl = encodePaymentRequestUrl(tokenReq, "https://cetone.app/");
    const parsedToken = parsePaymentRequestUrl(tokenUrl);
    expect(parsedToken.asset).toBe(SAMPLE_TOKEN);
    expect(parsedToken.amount).toBe("250");
  });

  it("rejects bad or edited payment request links", () => {
    const req = createPaymentRequest({
      recipient: VALID_ADDR,
      amount: 50_000_000n,
      note: "Coffee",
    });
    const url = encodePaymentRequestUrl(req, "https://cetone.app/");

    // 1. Edited amount (tampering)
    const editedAmount = url.replace("amt=50000000", "amt=500000000");
    expect(() => parsePaymentRequestUrl(editedAmount)).toThrow(
      /integrity check/i,
    );

    // 2. Edited recipient (attacker swaps address)
    const editedRecipient = url.replace(VALID_ADDR, OTHER_ADDR);
    expect(() => parsePaymentRequestUrl(editedRecipient)).toThrow(
      /integrity check/i,
    );

    // 3. Edited note
    const editedNote = url.replace("note=Coffee", "note=Refund");
    expect(() => parsePaymentRequestUrl(editedNote)).toThrow(/integrity check/i);

    // 4. Missing checksum
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.delete("chk");
    expect(() => parsePaymentRequestUrl(parsedUrl.toString())).toThrow(
      /integrity check/i,
    );

    // 5. Bad input at creation (zero amount, bad address, bad ref)
    expect(() =>
      createPaymentRequest({ recipient: "not-an-address", amount: 10n }),
    ).toThrow(/recipient/i);
    expect(() =>
      createPaymentRequest({ recipient: VALID_ADDR, amount: 0n }),
    ).toThrow(/positive integer/i);
    expect(() =>
      createPaymentRequest({
        recipient: VALID_ADDR,
        amount: 10n,
        ref: "short",
      }),
    ).toThrow(/16-byte/i);
  });

  it("marks Paid for matching reference + amount + asset, keeps wrong amount/asset Pending, and prevents double-marking the same reference", () => {
    const req = createPaymentRequest({
      recipient: VALID_ADDR,
      amount: 50_000_000n,
      note: "Design sprint",
    });
    const meta = buildCip20RequestMetadata(req.ref, req.note);
    expect(extractCip20Refs(meta)).toEqual([req.ref]);

    // Wrong amount (49 ADA instead of 50 ADA) -> Pending
    const underpaidTx: ObservedPaymentTx = {
      txHash: "aa".repeat(32),
      outputs: [
        {
          address: VALID_ADDR,
          amount: [{ unit: "lovelace", quantity: "49000000" }],
        },
      ],
      metadata674: meta,
    };
    expect(checkPaymentRequestStatus(req, [underpaidTx])).toEqual({
      status: "pending",
    });

    // Wrong asset (token instead of lovelace for a token request) -> Pending
    const tokenReq = createPaymentRequest({
      recipient: VALID_ADDR,
      amount: 100n,
      asset: SAMPLE_TOKEN,
    });
    const wrongAssetTx: ObservedPaymentTx = {
      txHash: "bb".repeat(32),
      outputs: [
        {
          address: VALID_ADDR,
          amount: [{ unit: "lovelace", quantity: "100000000" }],
        },
      ],
      metadata674: buildCip20RequestMetadata(tokenReq.ref),
    };
    expect(checkPaymentRequestStatus(tokenReq, [wrongAssetTx])).toEqual({
      status: "pending",
    });

    // Exact match -> Paid, and same reference cannot be marked Paid twice
    const validTx: ObservedPaymentTx = {
      txHash: "cc".repeat(32),
      outputs: [
        {
          address: VALID_ADDR,
          amount: [{ unit: "lovelace", quantity: "50000000" }],
        },
      ],
      metadata674: meta,
    };
    const consumedRefs = new Set<string>();
    const first = checkPaymentRequestStatus(req, [validTx], consumedRefs);
    expect(first).toEqual({
      status: "paid",
      txHash: "cc".repeat(32),
      paidAmount: "50000000",
    });

    // Second check with the same reference in consumedRefs MUST NOT mark Paid again
    const second = checkPaymentRequestStatus(req, [validTx], consumedRefs);
    expect(second.status).toBe("pending");
    if (second.status === "pending") {
      expect(second.reason).toMatch(/already consumed/i);
    }
  });
});
