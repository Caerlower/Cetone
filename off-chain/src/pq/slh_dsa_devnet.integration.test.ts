import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  certificate,
  core,
  MeshWallet,
  TxBuilder,
  withdrawal,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { resolveNetwork, waitForTx } from "../node.js";
import {
  DUMMY_SLH_DSA_SIG_HEX,
  keygenPqKeyPair,
  patchAndSignPqTx,
  PQ_VERIFY_EX_UNITS,
  pqCredentialScript,
} from "./slh_dsa.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for devnet state");
}

/** Measure tx byte size, fee, declared exUnits, and Ogmios actual exUnits. */
async function measureTx(
  provider: YaciProvider,
  signedTxHex: string,
  label: string,
): Promise<{
  sizeBytes: number;
  feeLovelace: bigint;
  declaredCpu: number;
  declaredMem: number;
  actualCpu?: number;
  actualMem?: number;
}> {
  const sizeBytes = signedTxHex.length / 2;
  const parsed = core.Transaction.fromCbor(core.HexBlob(signedTxHex));
  const feeLovelace = parsed.body().fee();
  const redeemers = parsed.witnessSet().redeemers()?.values() ?? [];
  const ex = redeemers[0]?.exUnits();
  const declaredCpu = Number(ex?.steps() ?? 0n);
  const declaredMem = Number(ex?.mem() ?? 0n);

  let actualCpu: number | undefined;
  let actualMem: number | undefined;
  try {
    const evaluated = await provider.evaluateTx(signedTxHex);
    if (Array.isArray(evaluated) && evaluated.length > 0) {
      actualCpu = Number(evaluated[0]!.budget.steps);
      actualMem = Number(evaluated[0]!.budget.mem);
    }
  } catch {
    // Evaluator endpoint optional
  }

  console.log(
    `[SLH-DSA DEVNET METRICS] ${label}: size=${sizeBytes} bytes, fee=${feeLovelace} lovelace, ` +
      `declared=(cpu=${declaredCpu}, mem=${declaredMem})` +
      (actualCpu !== undefined
        ? `, actual=(cpu=${actualCpu}, mem=${actualMem})`
        : ""),
  );

  return {
    sizeBytes,
    feeLovelace,
    declaredCpu,
    declaredMem,
    actualCpu,
    actualMem,
  };
}

(canRun ? describe : describe.skip)(
  "SLH-DSA-SHA2-128s inline stake registration + withdraw-0 on Yaci devnet",
  () => {
    it(
      "confirms PV >= 11, registers PQ stake credential inline, and executes one SLH-DSA withdraw-0",
      async () => {
        const provider = new YaciProvider(indexerUrl, adminUrl);

        // 1. Confirm devnet runs protocol version >= 11
        const epochParams = await provider.get("epochs/latest/parameters");
        const pvMajor = Number(
          epochParams.protocol_major_ver ?? epochParams.protocolMajorVer ?? 0,
        );
        const pvMinor = Number(
          epochParams.protocol_minor_ver ?? epochParams.protocolMinorVer ?? 0,
        );
        console.log(`[SLH-DSA DEVNET METRICS] Protocol version: ${pvMajor}.${pvMinor}`);
        expect(pvMajor).toBeGreaterThanOrEqual(11);

        // 2. Normal Ed25519 key pays fees, deposit, and collateral
        const brewed = MeshWallet.brew();
        const words = Array.isArray(brewed)
          ? brewed
          : String(brewed).split(" ");
        const wallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words },
        });
        await wallet.init();
        const address = await wallet.getChangeAddress();

        await provider.addressTopup(address, "10"); // collateral
        await provider.addressTopup(address, "100");
        await poll(
          () => provider.fetchAddressUTxOs(address),
          (utxos) => utxos.length >= 2,
        );

        const network = await resolveNetwork(
          {
            network: "preprod",
            networkId: 0,
            provider: { kind: "yaci", url: indexerUrl, adminUrl },
            mnemonic: words,
          },
          provider,
        );

        // 3. Generate SLH-DSA-SHA2-128s keypair & parameterize slh_dsa_wallet_v3 inline
        const pqKey = keygenPqKeyPair(new Uint8Array(48).fill(99));
        const { script: pqScript, scriptHash: pqScriptHash } =
          pqCredentialScript(pqKey.publicKeyHex);

        // 4. Register PQ script's stake credential (script INLINE, 2.2B CPU / 2.9M mem)
        const regBuilder = new TxBuilder({
          network,
          provider,
          evaluator: null,
        });
        const regChain = await regBuilder.chain();
        const costModelV3 = regChain.costModels[2]!;
        const timing = {
          zeroTime: regBuilder.network.slotConfig.zeroTime,
          zeroSlot: regBuilder.network.slotConfig.zeroSlot,
          slotLengthMs: regBuilder.network.slotConfig.slotLength,
        };

        const regDraft = await regBuilder.build(
          [
            certificate.stakeRegistration({
              stake: { type: "SCRIPT", value: pqScriptHash },
              witness: {
                plutus: pqScript, // INLINE
                redeemer: {
                  data: DUMMY_SLH_DSA_SIG_HEX,
                  exUnits: PQ_VERIFY_EX_UNITS, // 2.2B CPU, 2.9M mem
                },
              },
            }),
          ],
          { payer: wallet },
        );

        // Fix fee/exUnits/validity BEFORE signing; patch redeemer without rebalancing
        const regPatched = patchAndSignPqTx(
          regDraft.tx,
          pqKey.secretKeyHex,
          timing,
          costModelV3,
        );
        const regSigned = await wallet.signTx(regPatched.txHex, true);
        const regMetrics = await measureTx(
          provider,
          regSigned,
          "Register PQ stake credential (inline)",
        );
        const regHash = await wallet.submitTx(regSigned);
        await waitForTx(provider, regHash, address);
        expect(regHash).toMatch(/^[0-9a-f]{64}$/);
        expect(regMetrics.sizeBytes).toBeLessThanOrEqual(16384);

        // 5. Execute ONE withdraw-0 authorized by SLH-DSA-SHA2-128s (script INLINE)
        const wBuilder = new TxBuilder({
          network,
          provider,
          evaluator: null,
        });
        const wDraft = await wBuilder.build(
          [
            withdrawal.plutus({
              script: pqScript, // INLINE
              redeemer: {
                data: DUMMY_SLH_DSA_SIG_HEX,
                exUnits: PQ_VERIFY_EX_UNITS, // 2.2B CPU, 2.9M mem
              },
              amount: 0n,
            }),
          ],
          { payer: wallet },
        );

        const wPatched = patchAndSignPqTx(
          wDraft.tx,
          pqKey.secretKeyHex,
          timing,
          costModelV3,
        );
        const wSigned = await wallet.signTx(wPatched.txHex, true);
        const wMetrics = await measureTx(
          provider,
          wSigned,
          "Withdraw-0 (inline)",
        );
        const wHash = await wallet.submitTx(wSigned);
        await waitForTx(provider, wHash, address);
        expect(wHash).toMatch(/^[0-9a-f]{64}$/);
        expect(wMetrics.sizeBytes).toBeLessThanOrEqual(16384);
      },
      600_000,
    );
  },
);
