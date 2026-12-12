/**
 * Strict, deterministic command parser for Cetone (NO LLM).
 *
 * Supported grammar:
 *   - `send <amount> ADA to <address or $handle>`
 *   - `move <amount> ADA to protected | everyday`
 *   - `swap <amount> ADA for at least <min> <token>`
 *   - `stream <amount> ADA to <address or $handle> over <N> <minutes|hours|days|weeks|months>`
 *   - `balance`
 *
 * Commands NEVER execute or sign transactions by themselves — they only
 * produce a typed AST that fills the exact same Confirmation Card as the UI
 * buttons (or refreshes balances for `balance`).
 */

export type CommandRecipient =
  | { kind: "address"; address: string }
  | { kind: "handle"; handle: string; handleName: string };

export type ParsedCommand =
  | { kind: "balance" }
  | {
      kind: "move";
      amountAda: string;
      lovelace: bigint;
      target: "protected" | "everyday";
    }
  | {
      kind: "send";
      amountAda: string;
      lovelace: bigint;
      recipient: CommandRecipient;
    }
  | {
      kind: "swap";
      amountAda: string;
      lovelace: bigint;
      minAmount: bigint;
      token: string;
    }
  | {
      kind: "stream";
      amountAda: string;
      lovelace: bigint;
      recipient: CommandRecipient;
      durationMs: number;
      durationLabel: string;
    }
  | {
      kind: "request";
      amountAda: string;
      lovelace: bigint;
      note?: string;
    }
  | {
      kind: "stake";
      pool: string;
    };

export type ParseCommandResult =
  | { ok: true; command: ParsedCommand }
  | { ok: false; error: string };

export class CommandParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandParseError";
  }
}

export const MIN_COMMAND_LOVELACE = 1_000_000n; // 1 ADA

const AMOUNT_REGEX = /^\d+(\.\d{1,6})?$/;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const TOKEN_REGEX = /^[A-Za-z0-9._-]{1,64}$/;
const PREPROD_ADDR_REGEX = /^addr_test1[02-9ac-hj-np-z]{40,120}$/;
const HANDLE_REGEX = /^\$([a-z0-9_.-]{1,15})$/i;
const CONTROL_CHAR_REGEX = /[\r\n\t\x00-\x1f\x7f]/;

/** Strictly parse a positive ADA decimal string (up to 6 decimal places) into lovelace. */
export function parseStrictAdaAmount(raw: string): {
  amountAda: string;
  lovelace: bigint;
} {
  if (!AMOUNT_REGEX.test(raw)) {
    throw new CommandParseError(
      `Invalid ADA amount "${raw}". Use a positive number with up to 6 decimal places (e.g. 5 or 2.5).`,
    );
  }
  const [wholePart, fracPart = ""] = raw.split(".");
  const lovelace =
    BigInt(wholePart!) * 1_000_000n + BigInt(fracPart.padEnd(6, "0"));
  if (lovelace < MIN_COMMAND_LOVELACE) {
    throw new CommandParseError(
      `Amount "${raw} ADA" is below the 1 ADA minimum.`,
    );
  }
  return { amountAda: raw, lovelace };
}

/** Strictly validate a recipient as either a Cardano Preprod Bech32 address or an ADA $handle. */
export function parseStrictRecipient(raw: string): CommandRecipient {
  if (raw.startsWith("$")) {
    const match = HANDLE_REGEX.exec(raw);
    if (!match) {
      throw new CommandParseError(
        `Invalid $handle "${raw}". Handles must be 1–15 characters (letters, digits, _, ., -).`,
      );
    }
    const handleName = match[1]!.toLowerCase();
    return {
      kind: "handle",
      handle: `$${handleName}`,
      handleName,
    };
  }

  if (raw.startsWith("addr1")) {
    throw new CommandParseError(
      "Mainnet addresses (addr1...) are not allowed — use a Cardano Preprod address (addr_test1...) or $handle.",
    );
  }

  if (PREPROD_ADDR_REGEX.test(raw)) {
    return { kind: "address", address: raw };
  }

  throw new CommandParseError(
    `Invalid recipient "${raw}". Expected a Cardano Preprod address (addr_test1...) or $handle.`,
  );
}

/** Strictly parse a positive integer minimum token amount. */
export function parseStrictMinAmount(raw: string): bigint {
  if (!POSITIVE_INT_REGEX.test(raw)) {
    throw new CommandParseError(
      `Invalid minimum token amount "${raw}". Use a positive whole number (e.g. 10).`,
    );
  }
  return BigInt(raw);
}

/** Strictly validate a token ticker/name (e.g. CETUSD). */
export function parseStrictToken(raw: string): string {
  if (!TOKEN_REGEX.test(raw)) {
    throw new CommandParseError(
      `Invalid token "${raw}". Use 1–64 alphanumeric, ".", "_", or "-" characters.`,
    );
  }
  return raw;
}

/** Strictly parse a stream duration `<count> <unit>` into milliseconds. */
export function parseStrictDuration(
  rawCount: string,
  rawUnit: string,
): { durationMs: number; durationLabel: string } {
  if (!POSITIVE_INT_REGEX.test(rawCount)) {
    throw new CommandParseError(
      `Invalid duration count "${rawCount}". Use a positive whole number (e.g. 3).`,
    );
  }
  const count = Number(rawCount);
  const unit = rawUnit.toLowerCase();
  const unitMs: Record<string, number> = {
    minute: 60_000,
    minutes: 60_000,
    min: 60_000,
    mins: 60_000,
    hour: 3_600_000,
    hours: 3_600_000,
    day: 86_400_000,
    days: 86_400_000,
    week: 7 * 86_400_000,
    weeks: 7 * 86_400_000,
    month: 30 * 86_400_000,
    months: 30 * 86_400_000,
  };
  const mult = unitMs[unit];
  if (!mult) {
    throw new CommandParseError(
      `Invalid duration unit "${rawUnit}". Use minutes, hours, days, weeks, or months.`,
    );
  }
  return { durationMs: count * mult, durationLabel: `${count} ${unit}` };
}

/**
 * Strictly parse a Cetone command string into a typed `ParsedCommand`.
 * Throws `CommandParseError` on any invalid or ambiguous input.
 */
export function parseCommand(input: string): ParsedCommand {
  if (typeof input !== "string") {
    throw new CommandParseError("Command must be a string.");
  }
  if (CONTROL_CHAR_REGEX.test(input)) {
    throw new CommandParseError(
      "Command must be a single line without tabs or control characters.",
    );
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new CommandParseError(
      'Enter a command: "send <amount> ADA to <address|$handle>", "move <amount> ADA to protected|everyday", or "balance".',
    );
  }

  const tokens = trimmed.split(/ +/);
  const verb = tokens[0]!.toLowerCase();

  if (verb === "balance") {
    if (tokens.length !== 1) {
      throw new CommandParseError(
        'Unexpected arguments after "balance". Usage: balance',
      );
    }
    return { kind: "balance" };
  }

  if (verb === "move") {
    if (tokens.length !== 5) {
      throw new CommandParseError(
        "Invalid syntax for move. Usage: move <amount> ADA to protected | everyday",
      );
    }
    const [, rawAmount, rawUnit, rawTo, rawTarget] = tokens;
    if (rawUnit!.toLowerCase() !== "ada") {
      throw new CommandParseError(
        `Expected "ADA" after amount, got "${rawUnit}". Usage: move <amount> ADA to protected | everyday`,
      );
    }
    if (rawTo!.toLowerCase() !== "to") {
      throw new CommandParseError(
        `Expected "to" before destination, got "${rawTo}". Usage: move <amount> ADA to protected | everyday`,
      );
    }
    const { amountAda, lovelace } = parseStrictAdaAmount(rawAmount!);
    const targetLower = rawTarget!.toLowerCase();
    if (targetLower !== "protected" && targetLower !== "everyday") {
      throw new CommandParseError(
        `Invalid move target "${rawTarget}". Expected "protected" or "everyday".`,
      );
    }
    return {
      kind: "move",
      amountAda,
      lovelace,
      target: targetLower,
    };
  }

  if (verb === "send") {
    if (tokens.length !== 5) {
      throw new CommandParseError(
        "Invalid syntax for send. Usage: send <amount> ADA to <address or $handle>",
      );
    }
    const [, rawAmount, rawUnit, rawTo, rawRecipient] = tokens;
    if (rawUnit!.toLowerCase() !== "ada") {
      throw new CommandParseError(
        `Expected "ADA" after amount, got "${rawUnit}". Usage: send <amount> ADA to <address or $handle>`,
      );
    }
    if (rawTo!.toLowerCase() !== "to") {
      throw new CommandParseError(
        `Expected "to" before recipient, got "${rawTo}". Usage: send <amount> ADA to <address or $handle>`,
      );
    }
    const { amountAda, lovelace } = parseStrictAdaAmount(rawAmount!);
    const recipient = parseStrictRecipient(rawRecipient!);
    return {
      kind: "send",
      amountAda,
      lovelace,
      recipient,
    };
  }

  if (verb === "swap") {
    if (tokens.length !== 8) {
      throw new CommandParseError(
        "Invalid syntax for swap. Usage: swap <amount> ADA for at least <min> <token>",
      );
    }
    const [, rawAmount, rawUnit, rawFor, rawAt, rawLeast, rawMin, rawToken] =
      tokens;
    if (rawUnit!.toLowerCase() !== "ada") {
      throw new CommandParseError(
        `Expected "ADA" after amount, got "${rawUnit}". Usage: swap <amount> ADA for at least <min> <token>`,
      );
    }
    if (
      rawFor!.toLowerCase() !== "for" ||
      rawAt!.toLowerCase() !== "at" ||
      rawLeast!.toLowerCase() !== "least"
    ) {
      throw new CommandParseError(
        'Expected "for at least" in swap command. Usage: swap <amount> ADA for at least <min> <token>',
      );
    }
    const { amountAda, lovelace } = parseStrictAdaAmount(rawAmount!);
    const minAmount = parseStrictMinAmount(rawMin!);
    const token = parseStrictToken(rawToken!);
    return {
      kind: "swap",
      amountAda,
      lovelace,
      minAmount,
      token,
    };
  }

  if (verb === "stream") {
    if (tokens.length !== 8) {
      throw new CommandParseError(
        "Invalid syntax for stream. Usage: stream <amount> ADA to <address or $handle> over <N> <minutes|hours|days|weeks|months>",
      );
    }
    const [, rawAmount, rawUnit, rawTo, rawRecipient, rawOver, rawCount, rawDurUnit] =
      tokens;
    if (rawUnit!.toLowerCase() !== "ada") {
      throw new CommandParseError(
        `Expected "ADA" after amount, got "${rawUnit}". Usage: stream <amount> ADA to <address or $handle> over <N> months`,
      );
    }
    if (rawTo!.toLowerCase() !== "to") {
      throw new CommandParseError(
        `Expected "to" before recipient, got "${rawTo}". Usage: stream <amount> ADA to <address or $handle> over <N> months`,
      );
    }
    if (rawOver!.toLowerCase() !== "over") {
      throw new CommandParseError(
        `Expected "over" before duration, got "${rawOver}". Usage: stream <amount> ADA to <address or $handle> over <N> months`,
      );
    }
    const { amountAda, lovelace } = parseStrictAdaAmount(rawAmount!);
    const recipient = parseStrictRecipient(rawRecipient!);
    const { durationMs, durationLabel } = parseStrictDuration(
      rawCount!,
      rawDurUnit!,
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

  if (verb === "request") {
    // Supported:
    //   request <amount> ADA
    //   request <amount> ADA for <note...>
    if (tokens.length < 3) {
      throw new CommandParseError(
        "Invalid syntax for request. Usage: request <amount> ADA [for <note>]",
      );
    }
    const [, rawAmount, rawUnit, ...rest] = tokens;
    if (rawUnit!.toLowerCase() !== "ada") {
      throw new CommandParseError(
        `Expected "ADA" after amount, got "${rawUnit}". Usage: request <amount> ADA`,
      );
    }
    const { amountAda, lovelace } = parseStrictAdaAmount(rawAmount!);
    let note: string | undefined;
    if (rest.length > 0) {
      if (rest[0]!.toLowerCase() !== "for" || rest.length < 2) {
        throw new CommandParseError(
          'Unexpected arguments after "ADA". Usage: request <amount> ADA [for <note>]',
        );
      }
      note = rest.slice(1).join(" ").trim();
    }
    return {
      kind: "request",
      amountAda,
      lovelace,
      ...(note ? { note } : {}),
    };
  }

  if (verb === "stake") {
    // Supported: stake to <poolId or ticker>
    if (tokens.length !== 3 || tokens[1]!.toLowerCase() !== "to") {
      throw new CommandParseError(
        "Invalid syntax for stake. Usage: stake to <pool1... or ticker>",
      );
    }
    const pool = tokens[2]!.trim();
    if (!pool || !/^[A-Za-z0-9]{2,64}$/.test(pool)) {
      throw new CommandParseError(
        `Invalid stake pool "${tokens[2]}". Provide a Bech32 pool ID (pool1...) or pool ticker.`,
      );
    }
    return {
      kind: "stake",
      pool,
    };
  }

  throw new CommandParseError(
    `Unknown command "${tokens[0]}". Supported commands: send, move, swap, stream, request, stake, balance.`,
  );
}

/** Non-throwing wrapper around `parseCommand`. */
export function tryParseCommand(input: string): ParseCommandResult {
  try {
    return { ok: true, command: parseCommand(input) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
