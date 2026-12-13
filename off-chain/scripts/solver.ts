/**
 * Cetone Preprod Swap Solver (`just solver`).
 *
 * Fills open `swap_order` UTxOs with real Preprod tUSDM (Moneta test USD) at
 * a live ADA/USD-derived rate. Fund the solver wallet from
 * https://tusdm.moneta.global/ — started automatically with the frontend.
 *
 * Usage:
 *   npx tsx scripts/solver.ts            # watch loop (polls every 15s)
 *   npx tsx scripts/solver.ts --once     # single pass
 *
 * Optional env (off-chain/.env):
 *   CETONE_MARKET_TOKEN=tUSDM
 *   CETONE_MARKET_MICRO_PER_ADA=400000   # override live price (6-decimal base units / ADA)
 *   SOLVER_MNEMONIC=...
 *   BLOCKFROST_PROJECT_ID=preprod...
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BlockfrostProvider, MeshWallet } from "@meshsdk/core";
import dotenv from "dotenv";

import {
  CetoneProtocol,
  deriveAccountsFromMasterSecret,
  fetchAdaMicroPerStable,
  formatStableAmount,
  generateRecoveryOnlySecret,
  getPreprodSwapMarket,
  PREPROD_MARKET_FAUCET_URL,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const offChainEnvPath = path.join(repoRoot, "off-chain/.env");

dotenv.config({ path: offChainEnvPath });
dotenv.config({ path: path.join(repoRoot, ".env.local") });
dotenv.config({ path: path.join(repoRoot, ".env") });

function requireProjectId(): string {
  const id =
    process.env.BLOCKFROST_PROJECT_ID?.trim() ||
    process.env.VITE_BLOCKFROST_PROJECT_ID?.trim();
  if (!id || id.includes("YourProjectIdHere")) {
    throw new Error(
      "Missing BLOCKFROST_PROJECT_ID (or VITE_BLOCKFROST_PROJECT_ID) in off-chain/.env",
    );
  }
  return id;
}

function loadOrCreateSolverMnemonic(): string[] {
  const existing = process.env.SOLVER_MNEMONIC?.trim();
  if (existing) {
    return existing.split(/\s+/).filter(Boolean);
  }
  const words = MeshWallet.brew(false) as string[];
  const envContent = existsSync(offChainEnvPath)
    ? readFileSync(offChainEnvPath, "utf8")
    : "";
  const updated = `${envContent.trim()}\nSOLVER_MNEMONIC="${words.join(" ")}"\n`;
  writeFileSync(offChainEnvPath, updated, { mode: 0o600 });
  console.log("Generated new independent SOLVER_MNEMONIC in off-chain/.env");
  return words;
}

async function waitForPreprodTx(
  provider: BlockfrostProvider,
  txHash: string,
  address: string,
  label: string,
): Promise<void> {
  process.stdout.write(`Waiting for ${label} (${txHash}) `);
  for (let i = 0; i < 60; i++) {
    try {
      const utxos = await provider.fetchAddressUTxOs(address);
      if (utxos.some((u) => u.input.txHash === txHash)) {
        console.log("confirmed!");
        return;
      }
    } catch {
      // Wait for Blockfrost indexing
    }
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`Timed out waiting for ${label} (${txHash})`);
}

async function resolveMicroPerAda(): Promise<bigint> {
  if (process.env.CETONE_MARKET_MICRO_PER_ADA?.trim()) {
    return getPreprodSwapMarket(process.env).microPerAda;
  }
  try {
    const live = await fetchAdaMicroPerStable();
    console.log(
      `  Live ADA/USD feed → ${formatStableAmount(live, 6, "USD")} per ADA`,
    );
    return live;
  } catch (err) {
    const fallback = getPreprodSwapMarket(process.env).microPerAda;
    console.warn(
      `  Price feed unavailable (${err instanceof Error ? err.message : String(err)}); using fallback ${fallback} micro/ADA`,
    );
    return fallback;
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const once = args.has("--once");
  if (args.has("--mint-market-token") || args.has("--mint-demo-token")) {
    console.error(
      "Homemade minting is disabled. Claim real Preprod tUSDM for the solver from:",
    );
    console.error(`  ${PREPROD_MARKET_FAUCET_URL}`);
    console.error(
      "  (just frontend starts the solver automatically once it holds tUSDM + ADA)",
    );
    process.exit(1);
  }

  const projectId = requireProjectId();
  const provider = new BlockfrostProvider(projectId);

  const solverWords = loadOrCreateSolverMnemonic();
  const solverWallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: solverWords },
  });
  await solverWallet.init();
  const solverAddr = await solverWallet.getChangeAddress();

  const microPerAda = await resolveMicroPerAda();
  const market = getPreprodSwapMarket(process.env, microPerAda);

  const { pqKeyPair } = deriveAccountsFromMasterSecret(
    generateRecoveryOnlySecret(),
  );
  const cetone = new CetoneProtocol({
    provider,
    network: "preprod",
    networkId: 0,
    everydayWallet: solverWallet,
    pqKeyPair,
  });

  const utxos = await provider.fetchAddressUTxOs(solverAddr);
  let inventory = 0n;
  for (const u of utxos) {
    for (const a of u.output.amount) {
      if (a.unit === market.unit) inventory += BigInt(a.quantity);
    }
  }

  console.log("Cetone Solver (Cardano Preprod)");
  console.log("  Solver address   :", solverAddr);
  console.log("  Swap order addr  :", cetone.swapOrderAddress);
  console.log(
    "  Market token     :",
    `${market.tokenName} (${market.policyId}.${market.tokenNameHex})`,
  );
  console.log("  Market rate      :", market.rateLabel);
  console.log(
    "  Solver inventory :",
    formatStableAmount(inventory, market.decimals, market.tokenName),
  );
  if (inventory === 0n) {
    console.warn(
      `  WARNING: solver holds 0 ${market.tokenName}. Fund it from ${market.faucetUrl ?? PREPROD_MARKET_FAUCET_URL}`,
    );
  }

  const runPass = async (): Promise<number> => {
    const liveMicro = await resolveMicroPerAda();
    const liveMarket = getPreprodSwapMarket(process.env, liveMicro);
    const openOrders = await cetone.listOpenSwapOrders();
    console.log(
      `[${new Date().toISOString()}] Found ${openOrders.length} open order(s) · ${liveMarket.rateLabel}`,
    );

    let filledCount = 0;
    const now = Date.now();
    for (const order of openOrders) {
      const { utxo, datum } = order;
      const ref = `${utxo.input.txHash}#${utxo.input.outputIndex}`;

      if (
        datum.wantedPolicy !== liveMarket.policyId ||
        datum.wantedNameHex !== liveMarket.tokenNameHex
      ) {
        console.log(
          `  Skip ${ref}: wants different asset (${datum.wantedPolicy}.${datum.wantedNameHex})`,
        );
        continue;
      }
      if (datum.deadline <= now + 60_000) {
        console.log(`  Skip ${ref}: expired or too close to deadline`);
        continue;
      }

      const maxOut =
        (datum.offeredLovelace * liveMarket.microPerAda) / 1_000_000n;
      if (maxOut < datum.minAmount) {
        console.log(
          `  Skip ${ref}: asks min ${formatStableAmount(datum.minAmount, liveMarket.decimals, liveMarket.tokenName)}, but rate gives ${formatStableAmount(maxOut, liveMarket.decimals, liveMarket.tokenName)} for ${Number(datum.offeredLovelace) / 1e6} ADA`,
        );
        continue;
      }

      console.log(
        `  Filling ${ref}: paying ${formatStableAmount(maxOut, liveMarket.decimals, liveMarket.tokenName)} -> ${datum.recipientAddress}`,
      );
      const fill = await cetone.fillSwapOrder(order, solverWallet, {
        overrideAmount: maxOut,
      });
      await waitForPreprodTx(
        provider,
        fill.txHash,
        datum.recipientAddress,
        `fill ${ref}`,
      );
      console.log(
        `  Filled ${ref} in tx ${fill.txHash} (${fill.sizeBytes} B, fee=${fill.feeLovelace} lovelace)`,
      );
      filledCount++;
    }
    return filledCount;
  };

  if (once) {
    await runPass();
    return;
  }

  console.log("Watching for open swap orders every 15s (Ctrl+C to stop)...");
  for (;;) {
    try {
      await runPass();
    } catch (err) {
      console.error("Solver pass error:", err);
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

main().catch((err) => {
  console.error("Solver failed:", err);
  process.exit(1);
});
