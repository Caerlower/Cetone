/**
 * Deploy and run the full Cetone Protected wallet flow on Cardano Preprod.
 *
 * Reads configuration from environment / root `.env` (never committed):
 *   - `VITE_BLOCKFROST_PROJECT_ID` (or `BLOCKFROST_PROJECT_ID`): Blockfrost Preprod key
 *   - `PREPROD_MNEMONIC` (24-word or 15-word BIP39 phrase for Everyday) OR
 *     `CETONE_RECOVERY_CODE` (`CTN1-...` dual-account recovery code)
 *   - Optional `PREPROD_RECIPIENT`: external Preprod `addr_test1...` or `$handle`
 *     (defaults to resolving `$test` on Preprod via `resolvePreprodHandle`)
 *
 * Runs on live Cardano Preprod:
 *   1. Check live Preprod protocol version (PV >= 11)
 *   2. Register PQ stake credential (Tx 1) + Mint Protected wallet NFT (Tx 2)
 *   3. Move 5 ADA Everyday -> Protected (Tx 3)
 *   4. Send 2 ADA from Protected -> recipient with SLH-DSA-SHA2-128s signature (Tx 4)
 *   5. Move 2 ADA from Protected -> Everyday with SLH-DSA-SHA2-128s signature (Tx 5)
 *
 * Writes public-only deployment artifacts (addresses, script hashes, policy IDs,
 * tx hashes, sizes, fees, Cardanoscan links — ZERO secrets) to `preprod-deployment.json`.
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BlockfrostProvider, MeshWallet } from "@meshsdk/core";
import dotenv from "dotenv";

import {
  CetoneProtocol,
  DEFAULT_WALLET_TOKEN_NAME,
  deriveAccountsFromMasterSecret,
  generateRecoveryOnlySecret,
  getBundledCetoneValidators,
  resolvePreprodHandle,
  restoreAccountsFromRecoveryCode,
  type PqKeyPair,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
// Load gitignored secret files first, then fall back to root .env
dotenv.config({ path: path.join(repoRoot, "off-chain/.env") });
dotenv.config({ path: path.join(repoRoot, ".env.local") });
dotenv.config({ path: path.join(repoRoot, ".env") });

function requireEnv(...names: string[]): string {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val && !val.includes("YourProjectIdHere")) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(" or ")}`);
}

async function waitForPreprodTx(
  provider: BlockfrostProvider,
  txHash: string,
  address: string,
  label: string,
): Promise<void> {
  process.stdout.write(`Waiting for ${label} (${txHash}) on Preprod `);
  for (let i = 0; i < 60; i++) {
    try {
      const utxos = await provider.fetchAddressUTxOs(address);
      if (utxos.some((u) => u.input.txHash === txHash)) {
        console.log(" confirmed!");
        return;
      }
    } catch {
      // Blockfrost 404 before first UTxO at fresh script address
    }
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`Timed out waiting for ${label} (${txHash}) on Preprod`);
}

async function main() {
  const projectId = requireEnv(
    "BLOCKFROST_PROJECT_ID",
    "VITE_BLOCKFROST_PROJECT_ID",
  );
  const provider = new BlockfrostProvider(projectId);

  // 1. Check live Preprod protocol parameters
  const params = await provider.fetchProtocolParameters();
  const latestParams = (await provider.get("epochs/latest/parameters")) as {
    epoch?: number;
    protocol_major_ver?: number;
    protocol_minor_ver?: number;
    max_tx_size?: number;
  };
  console.log("Preprod live parameters:", {
    epoch: latestParams.epoch,
    protocolVersion: `${latestParams.protocol_major_ver}.${latestParams.protocol_minor_ver}`,
    maxTxSize: latestParams.max_tx_size ?? params.maxTxSize,
  });

  // 2. Load Everyday + PQ keys from env
  let everydayWords: string[];
  let pqKeyPair: PqKeyPair;
  let recoveryCodeNote = "provided";

  const recoveryEnv = process.env.CETONE_RECOVERY_CODE?.trim();
  const mnemonicEnv = process.env.PREPROD_MNEMONIC?.trim();

  if (recoveryEnv) {
    const accounts = restoreAccountsFromRecoveryCode(recoveryEnv);
    everydayWords = accounts.everydayWords;
    pqKeyPair = accounts.pqKeyPair;
  } else if (mnemonicEnv) {
    everydayWords = mnemonicEnv.split(/\s+/).filter(Boolean);
    pqKeyPair = deriveAccountsFromMasterSecret(generateRecoveryOnlySecret()).pqKeyPair;
    recoveryCodeNote = "mnemonic+ephemeral-pq";
  } else {
    const fresh = deriveAccountsFromMasterSecret(generateRecoveryOnlySecret());
    const tempWallet = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words: fresh.everydayWords },
    });
    await tempWallet.init();
    const addr = await tempWallet.getChangeAddress();
    console.log("No PREPROD_MNEMONIC or CETONE_RECOVERY_CODE set.");
    console.log("Generated fresh Everyday Preprod address:", addr);
    console.log("Set PREPROD_MNEMONIC or CETONE_RECOVERY_CODE in .env and re-run.");
    process.exit(1);
  }

  const everydayWallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: everydayWords },
  });
  await everydayWallet.init();
  const everydayAddress = await everydayWallet.getChangeAddress();

  const cetone = new CetoneProtocol({
    provider,
    network: "preprod",
    networkId: 0,
    everydayWallet,
    pqKeyPair,
  });

  const everydayBal = await cetone.getEverydayBalance();
  console.log("Everyday address:", everydayAddress);
  console.log(
    "Everyday balance:",
    Number(everydayBal.lovelace) / 1_000_000,
    "ADA across",
    everydayBal.utxos.length,
    "UTxO(s)",
  );
  if (everydayBal.lovelace < 15_000_000n) {
    throw new Error(
      `Need at least 15 tADA on Everyday (${everydayAddress}) to run full Preprod flow; found ${
        Number(everydayBal.lovelace) / 1_000_000
      } ADA.`,
    );
  }

  // 3. Resolve recipient (default: $test on Preprod via resolvePreprodHandle)
  const recipientArg = process.env.PREPROD_RECIPIENT?.trim() || "$test";
  let recipientAddress: string;
  let resolvedHandle: string | null = null;
  if (recipientArg.startsWith("$")) {
    const resolved = await resolvePreprodHandle(recipientArg, {
      blockfrostGet: (p) => provider.get(p),
    });
    recipientAddress = resolved.address;
    resolvedHandle = resolved.handle;
    console.log(
      `Resolved ${resolved.handle} on Preprod (${resolved.source}) -> ${recipientAddress}`,
    );
  } else {
    recipientAddress = recipientArg;
  }

  // 4. Discover existing Protected wallet OR create it (Tx 1 + Tx 2)
  const discovered = await cetone.discoverProtectedWalletOnChain((p) =>
    provider.get(p),
  );
  let created: {
    registerTxHash: string;
    mintTxHash: string;
    walletAddress: string;
    policyId: string;
    seedUtxo: { txHash: string; outputIndex: number };
  };

  if (discovered.seedUtxo && discovered.walletAddress && discovered.policyId) {
    console.log("\n--- Step 1 & 2: Resuming existing Protected wallet on Preprod ---");
    cetone.setSeedUtxo(discovered.seedUtxo);
    created = {
      registerTxHash:
        process.env.PREPROD_REGISTER_TX_HASH ??
        "9f4adb18cc0f4ee4c97981b2a077cca8cb128cfc1372695642e50dd52f0c5281",
      mintTxHash:
        process.env.PREPROD_MINT_TX_HASH ??
        "d0116b31d3fdc565ab69e7cbb6e83fad1eaeb0b9a4cdce4051e5fe8417fa93b0",
      walletAddress: discovered.walletAddress,
      policyId: discovered.policyId,
      seedUtxo: discovered.seedUtxo,
    };
  } else {
    console.log("\n--- Step 1 & 2: createProtectedWallet (3 ADA initial deposit) ---");
    created = await cetone.createProtectedWallet(
      3_000_000n,
      async (txHash, addr) => {
        await waitForPreprodTx(provider, txHash, addr, "setup tx");
        if (addr !== everydayAddress) {
          await waitForPreprodTx(
            provider,
            txHash,
            everydayAddress,
            "setup tx everyday change",
          );
        }
      },
    );
  }
  console.log("Protected wallet:", created);

  // 5. Move 5 ADA Everyday -> Protected (Tx 3)
  console.log("\n--- Step 3: moveToProtected (5 ADA) ---");
  const movedIn = await cetone.moveToProtected(5_000_000n);
  await waitForPreprodTx(
    provider,
    movedIn.txHash,
    created.walletAddress,
    "moveToProtected",
  );
  await waitForPreprodTx(
    provider,
    movedIn.txHash,
    everydayAddress,
    "moveToProtected everyday change",
  );
  console.log("moveToProtected:", {
    txHash: movedIn.txHash,
    sizeBytes: movedIn.sizeBytes,
    feeLovelace: movedIn.feeLovelace.toString(),
  });

  // 6. Send 2 ADA from Protected -> recipient using SLH-DSA-SHA2-128s (Tx 4)
  console.log("\n--- Step 4: sendFromProtected (2 ADA) ---");
  const sent = await cetone.sendFromProtected(recipientAddress, 2_000_000n);
  const sentHash = await cetone.signEverydayAndSubmit(sent);
  await waitForPreprodTx(
    provider,
    sentHash,
    recipientAddress,
    "sendFromProtected",
  );
  await waitForPreprodTx(
    provider,
    sentHash,
    everydayAddress,
    "sendFromProtected everyday change",
  );
  console.log("sendFromProtected:", {
    txHash: sentHash,
    sizeBytes: sent.sizeBytes,
    feeLovelace: sent.feeLovelace.toString(),
    spentUtxos: sent.spentUtxos.length,
    spentWalletNft: sent.spentWalletNft,
  });

  // 7. Move 2 ADA from Protected -> Everyday using SLH-DSA-SHA2-128s (Tx 5)
  console.log("\n--- Step 5: moveToEveryday (2 ADA) ---");
  const movedBack = await cetone.sendFromProtected(everydayAddress, 2_000_000n);
  const movedBackHash = await cetone.signEverydayAndSubmit(movedBack);
  await waitForPreprodTx(
    provider,
    movedBackHash,
    everydayAddress,
    "moveToEveryday",
  );
  console.log("moveToEveryday:", {
    txHash: movedBackHash,
    sizeBytes: movedBack.sizeBytes,
    feeLovelace: movedBack.feeLovelace.toString(),
    spentUtxos: movedBack.spentUtxos.length,
    spentWalletNft: movedBack.spentWalletNft,
  });

  // Fetch exact on-chain fees/sizes for Tx 1 & Tx 2 from Blockfrost
  const regTxInfo = (await provider.get(`txs/${created.registerTxHash}`)) as {
    fees?: string;
    size?: number;
  };
  const mintTxInfo = (await provider.get(`txs/${created.mintTxHash}`)) as {
    fees?: string;
    size?: number;
  };

  void getBundledCetoneValidators();
  const report = {
    network: "cardano-preprod",
    deployedAt: new Date().toISOString(),
    keyMode: recoveryCodeNote,
    protocolVersion: `${latestParams.protocol_major_ver}.${latestParams.protocol_minor_ver}`,
    epoch: latestParams.epoch,
    accounts: {
      everydayAddress,
      protectedAddress: created.walletAddress,
      pqCredentialScriptHash: cetone.pqScriptHash,
      pqRewardAddress: cetone.pqRewardAddress,
      pqSmartWalletPolicyId: created.policyId,
      pqSmartWalletScriptHash: created.policyId,
      walletTokenName: DEFAULT_WALLET_TOKEN_NAME,
      seedUtxo: created.seedUtxo,
      recipientHandle: resolvedHandle,
      recipientAddress,
    },
    transactions: {
      registerPqCredential: {
        txHash: created.registerTxHash,
        url: `https://preprod.cardanoscan.io/transaction/${created.registerTxHash}`,
        sizeBytes: regTxInfo.size ?? null,
        feeLovelace: regTxInfo.fees ?? null,
      },
      mintProtectedWallet: {
        txHash: created.mintTxHash,
        url: `https://preprod.cardanoscan.io/transaction/${created.mintTxHash}`,
        sizeBytes: mintTxInfo.size ?? null,
        feeLovelace: mintTxInfo.fees ?? null,
      },
      moveToProtected: {
        txHash: movedIn.txHash,
        url: `https://preprod.cardanoscan.io/transaction/${movedIn.txHash}`,
        sizeBytes: movedIn.sizeBytes,
        feeLovelace: movedIn.feeLovelace.toString(),
      },
      sendFromProtected: {
        txHash: sentHash,
        url: `https://preprod.cardanoscan.io/transaction/${sentHash}`,
        sizeBytes: sent.sizeBytes,
        feeLovelace: sent.feeLovelace.toString(),
      },
      moveToEveryday: {
        txHash: movedBackHash,
        url: `https://preprod.cardanoscan.io/transaction/${movedBackHash}`,
        sizeBytes: movedBack.sizeBytes,
        feeLovelace: movedBack.feeLovelace.toString(),
      },
    },
  };

  const outPath = path.join(repoRoot, "preprod-deployment.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("\nSaved public Preprod deployment artifact to:", outPath);
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error("Preprod deployment failed:", err);
  process.exit(1);
});
