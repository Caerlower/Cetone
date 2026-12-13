import { describe, expect, it } from "vitest";

import { resolvePreprodHandle } from "./handle.js";
import {
  CommandParseError,
  parseCommand,
  tryParseCommand,
} from "./parser.js";
import {
  parseCommandWithOptionalLlm,
  validateLlmCommandJson,
} from "./llm.js";

const SAMPLE_PREPROD_ADDR =
  "addr_test1qpz3qjc02ggpq3trzmfmr3rwe208gt35599eu97ezt7n4dr0hgpfq32uq98pgt6j4cqhxm6xwev47gm5g5yegcxkjklqud6xal";

const SAMPLE_MAINNET_ADDR =
  "addr1q9v4j2m0k8x7w6z5y4x3w2v1u0t9s8r7q6p5n4m3l2k1j0h9g8f7e6d5c4b3a2z1y0x9w8v7u6t5s4r3q2p1n0m9k8j7h6g5f";

describe("Strict Cetone command parser (no LLM)", () => {
  it("parses valid balance commands", () => {
    expect(parseCommand("balance")).toEqual({ kind: "balance" });
    expect(parseCommand("  BALANCE  ")).toEqual({ kind: "balance" });
  });

  it("parses valid move commands for protected and everyday", () => {
    expect(parseCommand("move 10 ADA to protected")).toEqual({
      kind: "move",
      amountAda: "10",
      lovelace: 10_000_000n,
      target: "protected",
    });

    expect(parseCommand("  MOVE   2.500001   ada   TO   EVERYDAY  ")).toEqual({
      kind: "move",
      amountAda: "2.500001",
      lovelace: 2_500_001n,
      target: "everyday",
    });
  });

  it("parses valid send commands with Preprod address and $handle", () => {
    expect(parseCommand(`send 5 ADA to ${SAMPLE_PREPROD_ADDR}`)).toEqual({
      kind: "send",
      amountAda: "5",
      lovelace: 5_000_000n,
      recipient: { kind: "address", address: SAMPLE_PREPROD_ADDR },
    });

    expect(parseCommand("send 12.34 ADA to $Alice_01")).toEqual({
      kind: "send",
      amountAda: "12.34",
      lovelace: 12_340_000n,
      recipient: {
        kind: "handle",
        handle: "$alice_01",
        handleName: "alice_01",
      },
    });
  });

  it("rejects empty, unknown, multi-line, and trailing-token bad inputs", () => {
    const badInputs = [
      "",
      "   ",
      "balance now",
      "balance protected",
      "swap 5 ADA to USDM",
      "send 5 ADA to $alice extra",
      "move 5 ADA to protected extra",
      "send 5 ADA to $alice\nmove 1 ADA to everyday",
      "send\t5 ADA to $alice",
      "send 5 to $alice",
      "send 5 USD to $alice",
      "send 5 ADA from $alice",
      "move 5 USD to protected",
      "move 5 ADA into protected",
      "move 5 ADA to vault",
      `move 5 ADA to ${SAMPLE_PREPROD_ADDR}`,
      "please send 5 ADA to $alice",
    ];

    for (const input of badInputs) {
      const res = tryParseCommand(input);
      expect(res.ok, `expected "${input}" to fail`).toBe(false);
      expect(() => parseCommand(input)).toThrow(CommandParseError);
    }
  });

  it("rejects invalid amounts (zero, negative, <1 ADA, >6 decimals, scientific, non-numeric)", () => {
    const badAmounts = [
      "0",
      "0.000000",
      "0.5",
      "0.999999",
      "-5",
      "+5",
      "1.1234567",
      ".5",
      "5.",
      "1,000",
      "1e5",
      "NaN",
      "Infinity",
      "five",
    ];

    for (const amt of badAmounts) {
      expect(
        tryParseCommand(`send ${amt} ADA to $test`).ok,
        `expected amount "${amt}" to fail`,
      ).toBe(false);
      expect(
        tryParseCommand(`move ${amt} ADA to protected`).ok,
        `expected move amount "${amt}" to fail`,
      ).toBe(false);
    }
  });

  it("rejects mainnet addresses, malformed addresses, and invalid $handles", () => {
    const badRecipients = [
      SAMPLE_MAINNET_ADDR,
      "addr_test1short",
      "addr_test1UPPERCASE0000000000000000000000000000000000000000",
      "addr_test1invalidcharb1io00000000000000000000000000000000000",
      "$",
      "$$alice",
      "$this_handle_is_way_too_long",
      "$bad!char",
      "$bad@char",
      "alice",
    ];

    // Check mainnet specifically gives clear error
    const mainnetRes = tryParseCommand(`send 5 ADA to ${SAMPLE_MAINNET_ADDR}`);
    expect(mainnetRes.ok).toBe(false);
    if (!mainnetRes.ok) {
      expect(mainnetRes.error).toMatch(/mainnet/i);
    }

    for (const rec of badRecipients) {
      expect(
        tryParseCommand(`send 5 ADA to ${rec}`).ok,
        `expected recipient "${rec}" to fail`,
      ).toBe(false);
    }
  });
});

describe("Preprod $handle resolution", () => {
  it("resolves preprod handle via preprod.api.handle.me and rejects mainnet responses", async () => {
    const fakeFetch = (async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        resolved_addresses: { ada: SAMPLE_PREPROD_ADDR },
      }),
    })) as unknown as typeof fetch;

    const resolved = await resolvePreprodHandle("$Test", {
      fetchImpl: fakeFetch,
    });
    expect(resolved).toEqual({
      handle: "$test",
      address: SAMPLE_PREPROD_ADDR,
      source: "handle.me-preprod",
    });

    // Must reject non-preprod address returned by any resolver
    const badFetch = (async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        resolved_addresses: { ada: SAMPLE_MAINNET_ADDR },
      }),
    })) as unknown as typeof fetch;

    await expect(
      resolvePreprodHandle("$test", { fetchImpl: badFetch }),
    ).rejects.toThrow(/Preprod address/i);
  });

  it("throws clearly on 404 and falls back to Blockfrost Preprod on API outage", async () => {
    const notFoundFetch = (async () => ({
      status: 404,
      ok: false,
    })) as unknown as typeof fetch;

    await expect(
      resolvePreprodHandle("$missing", { fetchImpl: notFoundFetch }),
    ).rejects.toThrow(/not found on Cardano Preprod/i);

    const outageFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const resolvedViaBf = await resolvePreprodHandle("$alice", {
      fetchImpl: outageFetch,
      blockfrostGet: async (path) => {
        if (path.includes("000de140")) {
          return [{ address: SAMPLE_PREPROD_ADDR, quantity: "1" }];
        }
        return [];
      },
    });
    expect(resolvedViaBf).toEqual({
      handle: "$alice",
      address: SAMPLE_PREPROD_ADDR,
      source: "blockfrost-preprod",
    });
  });
});

describe("Strict swap command & optional LLM JSON schema fallback", () => {
  it("parses valid strict swap commands and rejects invalid ones", () => {
    expect(parseCommand("swap 5 ADA for at least 10 CETUSD")).toEqual({
      kind: "swap",
      amountAda: "5",
      lovelace: 5_000_000n,
      minAmount: 10n,
      token: "CETUSD",
    });
    expect(parseCommand("SWAP 2.5 ada FOR AT LEAST 5 CETUSD")).toEqual({
      kind: "swap",
      amountAda: "2.5",
      lovelace: 2_500_000n,
      minAmount: 5n,
      token: "CETUSD",
    });

    for (const bad of [
      "swap 5 ADA for 10 CETUSD",
      "swap 5 ADA for at least 0 CETUSD",
      "swap 5 ADA for at least -2 CETUSD",
      "swap 0.5 ADA for at least 1 CETUSD",
      "swap 5 USD for at least 10 CETUSD",
    ]) {
      expect(() => parseCommand(bad)).toThrow(CommandParseError);
    }

    expect(
      parseCommand(`stream 300 ADA to ${SAMPLE_PREPROD_ADDR} over 3 months`),
    ).toEqual({
      kind: "stream",
      amountAda: "300",
      lovelace: 300_000_000n,
      recipient: { kind: "address", address: SAMPLE_PREPROD_ADDR },
      durationMs: 3 * 30 * 86_400_000,
      durationLabel: "3 months",
    });
    expect(parseCommand("stream 10 ADA to $alice over 2 weeks")).toEqual({
      kind: "stream",
      amountAda: "10",
      lovelace: 10_000_000n,
      recipient: { kind: "handle", handle: "$alice", handleName: "alice" },
      durationMs: 2 * 7 * 86_400_000,
      durationLabel: "2 weeks",
    });
    expect(() =>
      parseCommand(`stream 300 ADA to ${SAMPLE_PREPROD_ADDR} over 0 months`),
    ).toThrow(CommandParseError);
  });

  it("validates LLM JSON against the full Cetone intent schema and rejects anything else", () => {
    expect(validateLlmCommandJson({ action: "balance" })).toEqual({
      kind: "balance",
    });
    expect(
      validateLlmCommandJson({
        action: "move",
        amountAda: "3",
        target: "protected",
      }),
    ).toEqual({
      kind: "move",
      amountAda: "3",
      lovelace: 3_000_000n,
      target: "protected",
    });
    expect(
      validateLlmCommandJson({
        action: "send",
        amountAda: 2,
        recipient: "$test",
      }),
    ).toEqual({
      kind: "send",
      amountAda: "2",
      lovelace: 2_000_000n,
      recipient: { kind: "handle", handle: "$test", handleName: "test" },
    });
    expect(
      validateLlmCommandJson({
        action: "swap",
        amountAda: "5",
        minAmount: 10,
        token: "CETUSD",
      }),
    ).toEqual({
      kind: "swap",
      amountAda: "5",
      lovelace: 5_000_000n,
      minAmount: 10n,
      token: "CETUSD",
    });
    expect(
      validateLlmCommandJson({
        action: "stream",
        amountAda: "300",
        recipient: SAMPLE_PREPROD_ADDR,
        durationCount: "3",
        durationUnit: "months",
      }),
    ).toEqual({
      kind: "stream",
      amountAda: "300",
      lovelace: 300_000_000n,
      recipient: { kind: "address", address: SAMPLE_PREPROD_ADDR },
      durationMs: 3 * 30 * 86_400_000,
      durationLabel: "3 months",
    });
    expect(
      validateLlmCommandJson({
        action: "request",
        amountAda: "50",
        note: "Invoice",
      }),
    ).toEqual({
      kind: "request",
      amountAda: "50",
      lovelace: 50_000_000n,
      note: "Invoice",
    });
    expect(validateLlmCommandJson({ action: "stake", pool: "ANGEL" })).toEqual({
      kind: "stake",
      pool: "ANGEL",
    });
    expect(
      validateLlmCommandJson({ action: "unknown", reason: "ambiguous" }),
    ).toEqual({ kind: "unknown", reason: "ambiguous" });
    expect(
      validateLlmCommandJson({
        action: "reply",
        message: "Cetone is a Preprod wallet with Spending and Protected.",
      }),
    ).toEqual({
      kind: "reply",
      message: "Cetone is a Preprod wallet with Spending and Protected.",
    });

    // Must reject unknown actions, extra keys, mainnet addresses, and non-objects
    for (const bad of [
      null,
      [],
      "balance",
      { action: "sign" },
      { action: "balance", extra: true },
      { action: "reply" },
      { action: "reply", message: "" },
      { action: "send", amountAda: "5", recipient: SAMPLE_MAINNET_ADDR },
      { action: "swap", amountAda: "5", minAmount: 0, token: "CETUSD" },
      { action: "move", amountAda: "5", target: "vault" },
      {
        action: "stream",
        amountAda: "5",
        recipient: SAMPLE_PREPROD_ADDR,
        durationCount: "0",
        durationUnit: "months",
      },
    ]) {
      expect(() => validateLlmCommandJson(bad)).toThrow(CommandParseError);
    }
  });

  it("is LLM-first when an API key is set, with strict grammar as fallback", async () => {
    let fetchCalls = 0;
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      fetchCalls++;
      const body = JSON.parse(String(init?.body ?? "{}"));
      const userMsg = body.messages?.[1]?.content ?? "";
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: userMsg.includes("trade")
                  ? JSON.stringify({
                      action: "swap",
                      amountAda: "5",
                      minAmount: "10",
                      token: "CETUSD",
                    })
                  : userMsg.includes("stream")
                    ? JSON.stringify({
                        action: "stream",
                        amountAda: "100",
                        recipient: SAMPLE_PREPROD_ADDR,
                        durationCount: "2",
                        durationUnit: "weeks",
                      })
                    : userMsg.includes("what is")
                      ? JSON.stringify({
                          action: "reply",
                          message:
                            "Cetone is a Preprod wallet with Spending and a Protected vault.",
                        })
                      : JSON.stringify({ action: "unknown", reason: "unclear" }),
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    // 1. With LLM key, natural language goes to LLM first
    const llmRes = await parseCommandWithOptionalLlm(
      "please trade 5 ADA for 10 CETUSD",
      { apiKey: "sk-test" },
      mockFetch,
    );
    expect(llmRes.outcome).toBe("command");
    if (llmRes.outcome !== "command") throw new Error("expected command");
    expect(llmRes.source).toBe("llm");
    expect(llmRes.command).toEqual({
      kind: "swap",
      amountAda: "5",
      lovelace: 5_000_000n,
      minAmount: 10n,
      token: "CETUSD",
    });
    expect(fetchCalls).toBe(1);

    // 2. Even grammar-like text hits LLM first when a key is present
    const streamNl = await parseCommandWithOptionalLlm(
      "please stream ADA for 2 weeks",
      { apiKey: "sk-test" },
      mockFetch,
    );
    expect(streamNl.outcome).toBe("command");
    if (streamNl.outcome !== "command") throw new Error("expected command");
    expect(streamNl.source).toBe("llm");
    expect(streamNl.command.kind).toBe("stream");
    expect(fetchCalls).toBe(2);

    // 2b. Questions become conversational replies
    const qa = await parseCommandWithOptionalLlm(
      "what is this?",
      { apiKey: "sk-test" },
      mockFetch,
    );
    expect(qa).toEqual({
      outcome: "reply",
      source: "llm",
      message:
        "Cetone is a Preprod wallet with Spending and a Protected vault.",
    });
    expect(fetchCalls).toBe(3);

    // 3. Without LLM key, natural language fails with strict parser error
    await expect(
      parseCommandWithOptionalLlm("trade 5 ADA for 10 CETUSD", null, mockFetch),
    ).rejects.toThrow(CommandParseError);
    expect(fetchCalls).toBe(3);

    // 4. Without LLM key, exact grammar still works via strict path
    const strictOnly = await parseCommandWithOptionalLlm(
      "swap 5 ADA for at least 10 CETUSD",
      null,
      mockFetch,
    );
    expect(strictOnly.outcome).toBe("command");
    if (strictOnly.outcome !== "command") throw new Error("expected command");
    expect(strictOnly.source).toBe("strict");
    expect(fetchCalls).toBe(3);

    // 5. Refuses to send recovery code prefix to LLM
    await expect(
      parseCommandWithOptionalLlm(
        "restore CTN1-ABCD-1234",
        { apiKey: "sk-test" },
        mockFetch,
      ),
    ).rejects.toThrow(/recovery code/i);
    expect(fetchCalls).toBe(3);
  });

  it("parses request commands (with and without note)", () => {
    expect(parseCommand("request 50 ADA")).toEqual({
      kind: "request",
      amountAda: "50",
      lovelace: 50_000_000n,
    });
    expect(parseCommand("request 12.5 ADA for design sprint")).toEqual({
      kind: "request",
      amountAda: "12.5",
      lovelace: 12_500_000n,
      note: "design sprint",
    });
    expect(() => parseCommand("request 0 ADA")).toThrow(/below the 1 ADA minimum/i);
  });

  it("parses stake commands (pool ID and ticker)", () => {
    expect(
      parseCommand(
        "stake to pool1wn6a6f23ctq06udwhw27ravdpd6zcr7jlut3yez0wzdackz3222",
      ),
    ).toEqual({
      kind: "stake",
      pool: "pool1wn6a6f23ctq06udwhw27ravdpd6zcr7jlut3yez0wzdackz3222",
    });
    expect(parseCommand("stake to ANGEL")).toEqual({
      kind: "stake",
      pool: "ANGEL",
    });
    expect(() => parseCommand("stake ANGEL")).toThrow(/Usage: stake to/i);
  });
});
