/**
 * Cardano Preprod `$handle` (ADA Handle) resolver.
 *
 * Resolves `$handle` ONLY on Cardano Preprod and ALWAYS validates that the
 * resolved address is a Preprod address (`addr_test1...`).
 *
 * Primary source: official Preprod ADA Handle API
 *   `https://preprod.api.handle.me/handles/<name>` (CORS-enabled).
 * Fallback source (if Handle API is unreachable and Blockfrost is provided):
 *   Blockfrost Preprod asset holder lookup for ADA Handle policy ID
 *   `f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a`
 *   (CIP-68 `(222)` prefix `000de140` first, then CIP-25 plain UTF-8).
 */

import { stringToHex } from "@meshsdk/core";

import { parseStrictRecipient } from "./parser.js";

export const ADA_HANDLE_POLICY_ID =
  "f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a";
const CIP68_USER_PREFIX = "000de140";
const PREPROD_HANDLE_API_BASE = "https://preprod.api.handle.me/handles";

export type ResolvedPreprodHandle = {
  handle: string;
  address: string;
  source: "handle.me-preprod" | "blockfrost-preprod";
};

function assertPreprodAddress(handle: string, addr: unknown): string {
  if (typeof addr !== "string" || !addr.startsWith("addr_test1")) {
    throw new Error(
      `Resolved address for ${handle} is not a valid Cardano Preprod address (${String(addr)}).`,
    );
  }
  return addr;
}

export async function resolvePreprodHandle(
  rawHandle: string,
  options: {
    blockfrostGet?: (path: string) => Promise<unknown>;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<ResolvedPreprodHandle> {
  const parsed = parseStrictRecipient(
    rawHandle.startsWith("$") ? rawHandle : `$${rawHandle}`,
  );
  if (parsed.kind !== "handle") {
    throw new Error(`Expected a $handle, got "${rawHandle}"`);
  }

  const { handle, handleName } = parsed;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  // 1. Official Preprod ADA Handle API
  let apiNetworkErr: unknown = null;
  if (typeof fetchFn === "function") {
    try {
      const res = await fetchFn(
        `${PREPROD_HANDLE_API_BASE}/${encodeURIComponent(handleName)}`,
        { headers: { Accept: "application/json" } },
      );
      if (res.status === 404) {
        throw new Error(
          `Handle ${handle} was not found on Cardano Preprod.`,
        );
      }
      if (res.ok) {
        const data = (await res.json()) as {
          resolved_addresses?: { ada?: string };
          holder?: string;
        };
        const candidate = data.resolved_addresses?.ada ?? data.holder;
        const address = assertPreprodAddress(handle, candidate);
        return { handle, address, source: "handle.me-preprod" };
      }
      apiNetworkErr = new Error(
        `Preprod Handle API returned HTTP ${res.status}`,
      );
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.includes("was not found on Cardano Preprod")
      ) {
        throw err;
      }
      apiNetworkErr = err;
    }
  }

  // 2. Fallback: Blockfrost Preprod on-chain asset holder lookup (CIP-68 then CIP-25)
  if (options.blockfrostGet) {
    const nameHex = stringToHex(handleName);
    const units = [
      `${ADA_HANDLE_POLICY_ID}${CIP68_USER_PREFIX}${nameHex}`,
      `${ADA_HANDLE_POLICY_ID}${nameHex}`,
    ];
    for (const unit of units) {
      try {
        const rows = (await options.blockfrostGet(
          `assets/${unit}/addresses`,
        )) as Array<{ address?: string; quantity?: string }>;
        const holder = rows?.find(
          (r) => typeof r.address === "string" && r.address.startsWith("addr_test1"),
        );
        if (holder?.address) {
          return {
            handle,
            address: assertPreprodAddress(handle, holder.address),
            source: "blockfrost-preprod",
          };
        }
      } catch {
        // Try next encoding
      }
    }
    throw new Error(`Handle ${handle} was not found on Cardano Preprod.`);
  }

  throw new Error(
    `Could not resolve ${handle} on Cardano Preprod: ${
      apiNetworkErr instanceof Error
        ? apiNetworkErr.message
        : String(apiNetworkErr ?? "no resolver available")
    }`,
  );
}
