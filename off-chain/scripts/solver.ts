/**
 * Cetone Demo Swap Solver (`just solver`).
 *
 * Uses its OWN independent wallet (`SOLVER_MNEMONIC` in gitignored `off-chain/.env`)
 * to watch open orders at `swap_order` on Cardano Preprod and fill them at a
 * fixed demo rate (`1 ADA = 2 CETUSD`) using the demo test token minted on Preprod.
 *
 * Usage:
 *   npx tsx scripts/solver.ts                   # watch loop (polls every 15s)
 *   npx tsx scripts/solver.ts --once            # single pass (fills any open matching orders)
 *   npx tsx scripts/solver.ts --mint-demo-token # mint 1,000,000 CETUSD with solver key
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BlockfrostProvider,
  ForgeScript,
  MeshWallet,
  mint,
  output,
  resolveScriptHash,
  stringToHex,
  TxBuilder,
} from "@meshsdk/core";
import dotenv from "dotenv";

import {
  CetoneProtocol,
  deriveAccountsFromMasterSecret,
  generateRecoveryOnlySecret,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const offChainEnvPath = path.join(repoRoot, "off-chain/.env");

dotenv.config({ path: offChainEnvPath });
dotenv.config({ path: path.join(repoRoot, ".env.local") });
dotenv.config({ path: path.join(repoRoot, ".env") });

export const DEMO_TOKEN_NAME = "CETUSD";
export const DEMO_TOKEN_NAME_HEX = stringToHex(DEMO_TOKEN_NAME);
/** Fixed demo rate: 1 ADA (1,000,000 lovelace) = 2 CETUSD. */
export const DEMO_RATE_PER_ADA = 2n;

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

async function main() {
  const args = new Set(process.argv.slice(2));
  const once = args.has("--once");
  const mintDemo = args.has("--mint-demo-token");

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

  const forgingScript = ForgeScript.withOneSignature(solverAddr);
  const demoPolicyId = resolveScriptHash(forgingScript);
  const demoUnit = demoPolicyId + DEMO_TOKEN_NAME_HEX;

  // Dummy PQ keypair only needed to instantiate CetoneProtocol for swapOrderAddress + fillSwapOrder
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

  console.log("Cetone Solver (Cardano Preprod)");
  console.log("  Solver address   :", solverAddr);
  console.log("  Swap order addr  :", cetone.swapOrderAddress);
  console.log("  Swap order hash  :", cetone.swapOrderScriptHash);
  console.log("  Demo token       :", `${DEMO_TOKEN_NAME} (${demoPolicyId}.${DEMO_TOKEN_NAME_HEX})`);
  console.log("  Fixed demo rate  :", `1 ADA = ${DEMO_RATE_PER_ADA} ${DEMO_TOKEN_NAME}`);

  if (mintDemo) {
    const qty = 1_000_000n;
    const builder = new TxBuilder({ provider, network: "preprod" });
    const built = await builder.build(
      [
        mint.native({
          script: forgingScript,
          assets: { [DEMO_TOKEN_NAME_HEX]: qty },
        }),
        output({
          address: solverAddr,
          value: { lovelace: 2_000_000n, [demoUnit]: qty },
        }),
      ],
      { payer: solverWallet },
    );
    await built.sign();
    await built.submit();
    await waitForPreprodTx(provider, built.txHash, solverAddr, "mint CETUSD");
    console.log("Minted 1,000,000 CETUSD:", built.txHash);
    if (once) return;
  }

  const runPass = async (): Promise<number> => {
    const openOrders = await cetone.listOpenSwapOrders();
    console.log(
      `[${new Date().toISOString()}] Found ${openOrders.length} open order(s) at ${cetone.swapOrderAddress}`,
    );

    let filledCount = 0;
    const now = Date.now();
    for (const order of openOrders) {
      const { utxo, datum } = order;
      const ref = `${utxo.input.txHash}#${utxo.input.outputIndex}`;

      if (
        datum.wantedPolicy !== demoPolicyId ||
        datum.wantedNameHex !== DEMO_TOKEN_NAME_HEX
      ) {
        console.log(`  Skip ${ref}: wants different asset (${datum.wantedPolicy}.${datum.wantedNameHex})`);
        continue;
      }
      if (datum.deadline <= now + 60_000) {
        console.log(`  Skip ${ref}: expired or too close to deadline`);
        continue;
      }

      const maxDemoOut = (datum.offeredLovelace * DEMO_RATE_PER_ADA) / 1_000_000n;
      if (maxDemoOut < datum.minAmount) {
        console.log(
          `  Skip ${ref}: asks min ${datum.minAmount} ${DEMO_TOKEN_NAME}, but fixed rate gives ${maxDemoOut} for ${Number(datum.offeredLovelace) / 1e6} ADA`,
        );
        continue;
      }

      console.log(
        `  Filling ${ref}: paying ${maxDemoOut} ${DEMO_TOKEN_NAME} -> ${datum.recipientAddress}`,
      );
      const fill = await cetone.fillSwapOrder(order, solverWallet, {
        overrideAmount: maxDemoOut,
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

  // Watch loop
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
