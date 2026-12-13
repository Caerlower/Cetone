/**
 * Natural-language chat + intent engine for Cetone.
 *
 * Flow:
 *   natural language → LLM → JSON
 *     → action intents → schema validation → Confirmation Card (NEVER auto-signs)
 *     → reply intents → assistant chat message (Q&A / help)
 *
 * Design rules:
 *   - Wallet actions only fill the Confirmation Card; the user must still confirm.
 *   - Every action field is re-validated with the same strict helpers as the
 *     deterministic grammar (amounts, Preprod addresses, durations, etc.).
 *   - If no API key is set, we fall back to the strict command grammar so the
 *     app still works offline / without LLM.
 *   - Never sends recovery codes (`CTN1-`), seeds, or keys to the model.
 */

import {
  CommandParseError,
  parseCommand,
  type ParsedCommand,
  parseStrictAdaAmount,
  parseStrictDuration,
  parseStrictMinAmount,
  parseStrictRecipient,
  parseStrictToken,
} from "./parser.js";

export interface LlmSettings {
  apiKey: string;
  /** OpenAI-compatible chat completions endpoint. */
  baseUrl?: string;
  /** Model name. Defaults to gpt-4o-mini. */
  model?: string;
}

export type LlmValidatedCommand =
  | ParsedCommand
  | { kind: "reply"; message: string }
  | { kind: "unknown"; reason: string };

/** Result of chat/intent parsing. */
export type IntentParseResult =
  | { outcome: "command"; command: ParsedCommand; source: "llm" | "strict" }
  | { outcome: "reply"; message: string; source: "llm" };

/** Default OpenAI chat completions endpoint. */
export const DEFAULT_LLM_BASE_URL =
  "https://api.openai.com/v1/chat/completions";
/** Default OpenAI chat model. */
export const DEFAULT_LLM_MODEL = "gpt-4o-mini";

const SYSTEM_PROMPT = `You are Cetone Chat — the in-wallet assistant for Cetone on Cardano Preprod.
Return ONLY one JSON object (no markdown fences, no prose outside JSON).

=== PRODUCT TRUTH (memorize; do not invent beyond this) ===
Cetone is a **post-quantum smart wallet for Cardano Preprod** — not a generic crypto app, not mainnet-ready, unaudited. Do not claim audits, insurance, or mainnet safety.

Dual-balance model (one seed → two accounts via HKDF; secrets stay in this browser session; no Cetone backend stores keys):
1. **Spending** (also called Everyday) — classical CIP-1852 **Ed25519**. Pays fees/collateral, staking, and CIP-30 dApps via the Chrome extension (\`window.cardano.cetone\`). **Not quantum-safe** — on purpose so normal Cardano workflows still work.
2. **Protected** — on-chain \`pq_smart_wallet\` vault. Funds only move with an on-chain **FIPS 205 SLH-DSA-SHA2-128s** signature (Plutus V3 withdraw-0). For long-term holdings. **Not CIP-30 connectable.** Protected spends are larger/more expensive (~1.26 ADA vs ~0.17 ADA Everyday on measured Preprod samples). Setup mints a vault NFT that stays with the wallet.

Unlock: WebAuthn PRF passkey or checksummed recovery code \`CTN1-…\` (never ask the user to paste seeds/keys into chat).

What the Cetone wallet can do (every action opens a confirmation card and **never auto-signs**):
- Move ADA Spending ↔ Protected; send ADA; check balances
- DEX / swap flows (Minswap V2 Preprod; prefer USDCx — live ADA pool; tUSDM may have no pool)
- Linear vesting streams + team payroll
- CIP-20 payment request links / QR
- Everyday (Spending) staking to Preprod pools
- Chat intents → structured action → you confirm before sign

UI panes: Chat, Balances (tokens/NFTs), Swap, Streams, Stake, Pay, Settings.
Network: Cardano Preprod only. Addresses: \`addr_test1…\`. Handles: \`$name\`.

Hard limits to state when relevant:
- Everyday is not quantum-safe; only Protected requires SLH-DSA to spend.
- Protected cannot connect to dApps; extension exposes Everyday/Spending only.
- Preprod / test ADA only — do not use mainnet funds.

=== REPLY STYLE ===
- Accurate, specific, product-voiced. Prefer "Spending" in UI talk; you may say "Everyday (Spending)" once when clarifying.
- 1–4 short sentences. No hype, no "manage your assets" fluff, no fake features.
- If asked "what is this?" explain the dual-balance PQ vault idea + Preprod + confirm-before-sign — not a vague wallet blurb.

Good reply examples (action "reply"):
- Q: "what is this?" → "Cetone is a post-quantum smart wallet on Cardano Preprod. Spending (Everyday Ed25519) handles fees, staking, and dApps; Protected is an SLH-DSA vault for long-term holdings. Chat only drafts actions — you confirm before anything signs."
- Q: "is Spending quantum-safe?" → "No. Only Protected requires the quantum-safe SLH-DSA signature. Spending stays classical so fees, staking, and CIP-30 dApps keep working."
- Q: "why are Protected sends expensive?" → "Each Protected spend carries a large on-chain SLH-DSA signature. On Preprod that's about 1.26 ADA versus about 0.17 ADA from Spending."

=== TWO MODES — pick exactly one ===

A) Answer / clarify (no wallet action yet):
{"action":"reply","message":"<accurate answer>"}

B) Parse a wallet action (enough detail to act):
1. {"action":"send","amountAda":"<positive decimal>","recipient":"<addr_test1... or $handle>"}
2. {"action":"move","amountAda":"<positive decimal>","target":"protected"|"everyday"}
3. {"action":"swap","amountAda":"<positive decimal>","token":"<token name>","minAmount":"<optional positive integer; omit if user did not specify a minimum — app quotes live DEX>"}
4. {"action":"stream","amountAda":"<positive decimal>","recipient":"<addr_test1... or $handle>","durationCount":"<positive int>","durationUnit":"minutes"|"hours"|"days"|"weeks"|"months"}
5. {"action":"request","amountAda":"<positive decimal>","note":"<optional string>"}
6. {"action":"stake","pool":"<pool1... Bech32 OR Preprod ticker like ANGEL>"}
7. {"action":"balance"}
8. {"action":"unknown","reason":"<short reason>"}  ← only if you truly cannot answer or act

Routing:
- Product / how-it-works / safety / "what can you do?" → reply
- Clear send/move/swap/stream/request/stake/balance → action schema
- Incomplete action ("send some ada") → reply asking for amount + recipient; NEVER invent addresses or handles
- Never ask for seeds, recovery codes, or private keys in chat

Action phrasing:
- "Protected" / "vault" / "PQ" → target "protected"
- "Everyday" / "Spending" / "day-to-day" → target "everyday"
- Swap "for at least N TOKEN" → minAmount + token (prefer USDCx on Preprod; other Swap-listed tickers OK)
- Stream "over 3 months" → durationCount=3, durationUnit=months

Do not include keys other than those listed for the chosen schema.`;

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new CommandParseError(
        `Intent JSON schema violation: unexpected field "${key}".`,
      );
    }
  }
}

function asNumericString(val: unknown, field: string): string {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  throw new CommandParseError(
    `Intent JSON schema violation: "${field}" must be a string or finite number.`,
  );
}

function asOptionalNote(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new CommandParseError(
      'Intent JSON schema violation: "note" must be a string when present.',
    );
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asReplyMessage(val: unknown): string {
  if (typeof val !== "string" || val.trim() === "") {
    throw new CommandParseError(
      'Intent JSON schema violation: "message" must be a non-empty string.',
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > 2000) {
    throw new CommandParseError(
      'Intent JSON schema violation: "message" is too long.',
    );
  }
  if (/CTN1-/i.test(trimmed)) {
    throw new CommandParseError(
      "Reply rejected: contained a recovery-code-like token.",
    );
  }
  return trimmed;
}

/**
 * Strictly validate an untrusted JSON value returned by an LLM against the
 * full Cetone intent schema. Throws `CommandParseError` on any violation.
 */
export function validateLlmCommandJson(raw: unknown): LlmValidatedCommand {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CommandParseError(
      "Intent JSON schema violation: response must be a JSON object.",
    );
  }
  const obj = raw as Record<string, unknown>;
  const action = obj.action;
  if (typeof action !== "string") {
    throw new CommandParseError(
      'Intent JSON schema violation: missing string field "action".',
    );
  }

  switch (action) {
    case "reply": {
      assertAllowedKeys(obj, ["action", "message"]);
      return { kind: "reply", message: asReplyMessage(obj.message) };
    }

    case "balance": {
      assertAllowedKeys(obj, ["action"]);
      return { kind: "balance" };
    }

    case "move": {
      assertAllowedKeys(obj, ["action", "amountAda", "target"]);
      const { amountAda, lovelace } = parseStrictAdaAmount(
        asNumericString(obj.amountAda, "amountAda"),
      );
      if (obj.target !== "protected" && obj.target !== "everyday") {
        throw new CommandParseError(
          'Intent JSON schema violation: "target" must be "protected" or "everyday".',
        );
      }
      return { kind: "move", amountAda, lovelace, target: obj.target };
    }

    case "send": {
      assertAllowedKeys(obj, ["action", "amountAda", "recipient"]);
      const { amountAda, lovelace } = parseStrictAdaAmount(
        asNumericString(obj.amountAda, "amountAda"),
      );
      if (typeof obj.recipient !== "string" || obj.recipient.trim() === "") {
        throw new CommandParseError(
          'Intent JSON schema violation: "recipient" must be a non-empty string.',
        );
      }
      const recipient = parseStrictRecipient(obj.recipient.trim());
      return { kind: "send", amountAda, lovelace, recipient };
    }

    case "swap": {
      assertAllowedKeys(obj, ["action", "amountAda", "minAmount", "token"]);
      const { amountAda, lovelace } = parseStrictAdaAmount(
        asNumericString(obj.amountAda, "amountAda"),
      );
      if (typeof obj.token !== "string" || obj.token.trim() === "") {
        throw new CommandParseError(
          'Intent JSON schema violation: "token" must be a non-empty string.',
        );
      }
      const token = parseStrictToken(obj.token.trim());
      // Live DEX quote sets the real min-out; optional LLM min is a floor hint only.
      const minAmount =
        obj.minAmount === undefined || obj.minAmount === null
          ? 1n
          : parseStrictMinAmount(asNumericString(obj.minAmount, "minAmount"));
      return { kind: "swap", amountAda, lovelace, minAmount, token };
    }

    case "stream": {
      assertAllowedKeys(obj, [
        "action",
        "amountAda",
        "recipient",
        "durationCount",
        "durationUnit",
      ]);
      const { amountAda, lovelace } = parseStrictAdaAmount(
        asNumericString(obj.amountAda, "amountAda"),
      );
      if (typeof obj.recipient !== "string" || obj.recipient.trim() === "") {
        throw new CommandParseError(
          'Intent JSON schema violation: "recipient" must be a non-empty string.',
        );
      }
      const recipient = parseStrictRecipient(obj.recipient.trim());
      if (typeof obj.durationUnit !== "string" || !obj.durationUnit.trim()) {
        throw new CommandParseError(
          'Intent JSON schema violation: "durationUnit" must be a non-empty string.',
        );
      }
      const { durationMs, durationLabel } = parseStrictDuration(
        asNumericString(obj.durationCount, "durationCount"),
        obj.durationUnit.trim(),
      );
      return {
        kind: "stream",
        amountAda,
        lovelace,
        recipient,
        durationMs,
        durationLabel,
      };
    }

    case "request": {
      assertAllowedKeys(obj, ["action", "amountAda", "note"]);
      const { amountAda, lovelace } = parseStrictAdaAmount(
        asNumericString(obj.amountAda, "amountAda"),
      );
      const note = asOptionalNote(obj.note);
      return {
        kind: "request",
        amountAda,
        lovelace,
        ...(note ? { note } : {}),
      };
    }

    case "stake": {
      assertAllowedKeys(obj, ["action", "pool"]);
      if (typeof obj.pool !== "string" || obj.pool.trim() === "") {
        throw new CommandParseError(
          'Intent JSON schema violation: "pool" must be a non-empty string.',
        );
      }
      const pool = obj.pool.trim();
      if (!/^[A-Za-z0-9]{2,64}$/.test(pool)) {
        throw new CommandParseError(
          `Intent JSON schema violation: invalid pool "${pool}".`,
        );
      }
      return { kind: "stake", pool };
    }

    case "unknown": {
      assertAllowedKeys(obj, ["action", "reason"]);
      const reason =
        typeof obj.reason === "string" && obj.reason.trim().length > 0
          ? obj.reason.trim()
          : "Command could not be understood.";
      return { kind: "unknown", reason };
    }

    default:
      throw new CommandParseError(
        `Intent JSON schema violation: unsupported action "${action}". Allowed: reply, send, move, swap, stream, request, stake, balance, unknown.`,
      );
  }
}

/** Pull the first JSON object out of an LLM reply. */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new CommandParseError(
      "LLM response did not contain a JSON object. Rejected.",
    );
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new CommandParseError("LLM response was not valid JSON. Rejected.");
  }
}

async function callLlmForIntent(
  input: string,
  llmSettings: LlmSettings,
  fetchImpl: typeof fetch,
): Promise<LlmValidatedCommand> {
  if (/CTN1-/i.test(input)) {
    throw new CommandParseError(
      "Refused to send input containing a recovery code prefix (CTN1-) to an external LLM.",
    );
  }

  const baseUrl = llmSettings.baseUrl?.trim() || DEFAULT_LLM_BASE_URL;
  const model = llmSettings.model?.trim() || DEFAULT_LLM_MODEL;
  const apiKey = llmSettings.apiKey.trim();

  const resp = await fetchImpl(baseUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 700,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: input.trim() },
      ],
    }),
  });

  if (!resp.ok) {
    throw new CommandParseError(
      `LLM request failed (HTTP ${resp.status}). Check your API key / endpoint, or use strict command syntax.`,
    );
  }

  const payload = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = payload.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new CommandParseError(
      "LLM returned an empty response. Try rephrasing or use strict command syntax.",
    );
  }

  return validateLlmCommandJson(extractJsonObject(content));
}

/**
 * Chat + intent entry point: LLM-first when an API key is configured.
 *
 * 1. With API key → call LLM, schema-validate.
 *    - reply → return assistant message
 *    - action → return typed command
 *    - unknown / LLM fail → try strict grammar; else soft reply
 * 2. Without API key → strict grammar only.
 *
 * Wallet actions never sign; callers must open the Confirmation Card.
 */
export async function parseNaturalLanguageIntent(
  input: string,
  llmSettings?: LlmSettings | null,
  fetchImpl: typeof fetch = fetch,
): Promise<IntentParseResult> {
  const apiKey = llmSettings?.apiKey?.trim();

  if (apiKey) {
    try {
      const validated = await callLlmForIntent(
        input,
        { ...llmSettings!, apiKey },
        fetchImpl,
      );
      if (validated.kind === "reply") {
        return {
          outcome: "reply",
          message: validated.message,
          source: "llm",
        };
      }
      if (validated.kind !== "unknown") {
        return {
          outcome: "command",
          command: validated,
          source: "llm",
        };
      }
      // Model could not classify — try grammar, else surface a soft reply.
      try {
        return {
          outcome: "command",
          command: parseCommand(input),
          source: "strict",
        };
      } catch {
        return {
          outcome: "reply",
          message:
            validated.reason ||
            "Ask about Spending vs Protected, or try an action like move / send / swap / stream / request / stake / balance — I'll open a confirmation card, never auto-sign.",
          source: "llm",
        };
      }
    } catch (llmErr) {
      try {
        return {
          outcome: "command",
          command: parseCommand(input),
          source: "strict",
        };
      } catch {
        throw llmErr;
      }
    }
  }

  // No LLM key → deterministic grammar only
  return {
    outcome: "command",
    command: parseCommand(input),
    source: "strict",
  };
}

/**
 * Back-compat alias. Behavior is LLM-first when configured.
 */
export async function parseCommandWithOptionalLlm(
  input: string,
  llmSettings?: LlmSettings | null,
  fetchImpl: typeof fetch = fetch,
): Promise<IntentParseResult> {
  return parseNaturalLanguageIntent(input, llmSettings, fetchImpl);
}
