/**
 * Natural-language intent engine for Cetone.
 *
 * Flow:
 *   natural language → LLM → structured JSON intent → schema validation
 *     → Confirmation Card (NEVER auto-signs)
 *
 * Design rules:
 *   - Output only fills the Confirmation Card; the user must still confirm.
 *   - Every LLM field is re-validated with the same strict helpers as the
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
  /** OpenAI-compatible chat completions endpoint. Defaults to Groq. */
  baseUrl?: string;
  /** Model name. Defaults to llama-3.3-70b-versatile. */
  model?: string;
}

export type LlmValidatedCommand =
  | ParsedCommand
  | { kind: "unknown"; reason: string };

/** Default OpenAI-compatible chat completions endpoint (Groq). */
export const DEFAULT_LLM_BASE_URL =
  "https://api.groq.com/openai/v1/chat/completions";
/** Default chat model. */
export const DEFAULT_LLM_MODEL = "llama-3.3-70b-versatile";

const SYSTEM_PROMPT = `You are Cetone's natural-language intent parser for a Cardano Preprod post-quantum wallet.
Translate the user's request into ONE JSON object. Return ONLY that JSON (no markdown, no prose).

Allowed schemas (exactly one):
1. {"action":"send","amountAda":"<positive decimal>","recipient":"<addr_test1... or $handle>"}
2. {"action":"move","amountAda":"<positive decimal>","target":"protected"|"everyday"}
3. {"action":"swap","amountAda":"<positive decimal>","minAmount":"<positive integer>","token":"<token name>"}
4. {"action":"stream","amountAda":"<positive decimal>","recipient":"<addr_test1... or $handle>","durationCount":"<positive int>","durationUnit":"minutes"|"hours"|"days"|"weeks"|"months"}
5. {"action":"request","amountAda":"<positive decimal>","note":"<optional string>"}
6. {"action":"stake","pool":"<pool1... Bech32 OR Preprod ticker like ANGEL>"}
7. {"action":"balance"}
8. {"action":"unknown","reason":"<short reason>"}

Rules:
- Prefer Preprod test addresses (addr_test1...) and $handles. Never invent addresses.
- "Protected" / "PQ vault" / "quantum vault" maps to target "protected".
- "Everyday" / "normal wallet" maps to target "everyday".
- Swap "for at least N TOKEN" / "min N TOKEN" → minAmount + token.
- Stream "over 3 months" → durationCount=3, durationUnit=months.
- Payment request / invoice / "request 50 ADA" → action "request".
- Stake / delegate to a pool → action "stake".
- If ambiguous or unsupported, return {"action":"unknown","reason":"..."}.
- Do not include any keys other than those listed above.`;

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
      const minAmount = parseStrictMinAmount(
        asNumericString(obj.minAmount, "minAmount"),
      );
      if (typeof obj.token !== "string" || obj.token.trim() === "") {
        throw new CommandParseError(
          'Intent JSON schema violation: "token" must be a non-empty string.',
        );
      }
      const token = parseStrictToken(obj.token.trim());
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
        `Intent JSON schema violation: unsupported action "${action}". Allowed: send, move, swap, stream, request, stake, balance, unknown.`,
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
      temperature: 0.1,
      max_tokens: 400,
      // Groq / OpenAI-compatible; ignored harmlessly if unsupported
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: input.trim() },
      ],
    }),
  });

  if (!resp.ok) {
    throw new CommandParseError(
      `LLM intent request failed (HTTP ${resp.status}). Check your API key / endpoint, or use strict command syntax.`,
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
 * Intent entry point: LLM-first when an API key is configured.
 *
 * 1. With API key → call LLM, schema-validate, return typed intent.
 * 2. If LLM returns `unknown` / fails → try strict grammar as a secondary fallback.
 * 3. Without API key → strict grammar only (app still usable).
 *
 * Output never signs; callers must open the Confirmation Card.
 */
export async function parseNaturalLanguageIntent(
  input: string,
  llmSettings?: LlmSettings | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ command: ParsedCommand; source: "llm" | "strict" }> {
  const apiKey = llmSettings?.apiKey?.trim();

  if (apiKey) {
    try {
      const validated = await callLlmForIntent(
        input,
        { ...llmSettings!, apiKey },
        fetchImpl,
      );
      if (validated.kind !== "unknown") {
        return { command: validated, source: "llm" };
      }
      // Fall through to strict grammar when the model could not classify.
    } catch (llmErr) {
      // If LLM call failed, try strict grammar before surfacing the error.
      try {
        return { command: parseCommand(input), source: "strict" };
      } catch {
        throw llmErr;
      }
    }

    try {
      return { command: parseCommand(input), source: "strict" };
    } catch {
      throw new CommandParseError(
        "Could not understand that request. Try rephrasing, or use a supported command.",
      );
    }
  }

  // No LLM key → deterministic grammar only
  return { command: parseCommand(input), source: "strict" };
}

/**
 * Back-compat alias. Behavior is LLM-first when configured, not
 * "strict parser first".
 */
export async function parseCommandWithOptionalLlm(
  input: string,
  llmSettings?: LlmSettings | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ command: ParsedCommand; source: "llm" | "strict" }> {
  return parseNaturalLanguageIntent(input, llmSettings, fetchImpl);
}
