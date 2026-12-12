/**
 * Linear Vesting (`pq_vesting` / `contracts_library/vesting/linear`) e2e
 * integration test on Yaci DevKit PV 11.
 *
 * Tests:
 *  - Bad datum rejected BEFORE locking (start >= end, end >= recovery, non-positive amount)
 *  - Create stream from Everyday and from Protected (`sendFromProtected` + inline VestingDatum)
 *  - Early claim fails (cannot take more than vested before start / midpoint)
 *  - Stranger cannot claim
 *  - Claim half-way (50% vested -> continuing output preserves remaining 50%)
 *  - Claim at the end (100% vested -> full claim, no continuing output)
 *  - Protected PQ beneficiary claims via SLH-DSA-SHA2-128s withdraw-0
 *  - Locker reclaims (`Cancel`) after recovery_time
 *
 * Run via `just test-integration`.
 */

import {
  customNetwork,
  MeshWallet,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { deriveAccountsFromMasterSecret, generateRecoveryOnlySecret } from "./auth/kdf.js";
import { CetoneProtocol } from "./cetone.js";

const DEVNET_API = process.env.INDEXER_URL ?? "http://localhost:8080/api/v1";
const DEVNET_ADMIN = process.env.ADMIN_URL ?? "http://localhost:10000";
const RUN_DEVNET = Boolean(process.env.INDEXER_URL);

async function topUp(address: string, adaAmount: number): Promise<void> {
  const res = await fetch(`${DEVNET_ADMIN}/local-cluster/api/addresses/topup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, adaAmount }),
  });
  if (!res.ok) {
    throw new Error(`Topup failed (${res.status}): ${await res.text()}`);
  }
}

async function waitForUtxo(
  provider: YaciProvider,
  address: string,
  predicate: (utxos: Awaited<ReturnType<YaciProvider["fetchAddressUTxOs"]>>) => boolean,
  timeoutMs = 30_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const utxos = await provider.fetchAddressUTxOs(address);
      if (predicate(utxos)) return utxos;
    } catch {
      // Wait for Yaci Store indexing
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error(`Timed out waiting for UTxO at ${address}`);
}

describe.skipIf(!RUN_DEVNET)(
  "Linear Vesting Streams e2e on Yaci devnet (PV 11)",
  () => {
    it(
      "rejects bad datums before locking, creates, rejects early/stranger claims, claims half-way & full, claims as Protected PQ beneficiary, and reclaims after recovery",
      async () => {
        const provider = new YaciProvider(DEVNET_API, DEVNET_ADMIN);

        const everydayMnemonic = MeshWallet.brew(false) as string[];
        const everydayWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: everydayMnemonic },
        });
        await everydayWallet.init();
        const everydayAddr = await everydayWallet.getChangeAddress();

        const beneficiaryMnemonic = MeshWallet.brew(false) as string[];
        const beneficiaryWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: beneficiaryMnemonic },
        });
        await beneficiaryWallet.init();
        const beneficiaryAddr = await beneficiaryWallet.getChangeAddress();

        const strangerMnemonic = MeshWallet.brew(false) as string[];
        const strangerWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: strangerMnemonic },
        });
        await strangerWallet.init();
        const strangerAddr = await strangerWallet.getChangeAddress();

        await topUp(everydayAddr, 1000);
        await topUp(beneficiaryAddr, 500);
        await topUp(strangerAddr, 500);
        await waitForUtxo(provider, everydayAddr, (us) => us.length > 0);
        await waitForUtxo(provider, beneficiaryAddr, (us) => us.length > 0);
        await waitForUtxo(provider, strangerAddr, (us) => us.length > 0);

        const latestBlock = (await provider.get("blocks/latest")) as {
          time: number;
          slot: number;
        };
        const nowMs = Number(latestBlock.time) * 1000;
        const yaciZeroTime = (Number(latestBlock.time) - Number(latestBlock.slot)) * 1000;
        const yaciNetwork = customNetwork({
          name: "yaci-devnet",
          networkId: 0,
          systemStart: yaciZeroTime,
          slotLengthMs: 1000,
          zeroSlot: 0,
          epochLength: 500,
          magic: 42,
        });

        const { pqKeyPair } = deriveAccountsFromMasterSecret(
          generateRecoveryOnlySecret(),
        );
        const cetone = new CetoneProtocol({
          provider,
          network: yaciNetwork,
          networkId: 0,
          everydayWallet,
          pqKeyPair,
        });

        const created = await cetone.createProtectedWallet(
          10_000_000n,
          async (txHash, addr) => {
            await waitForUtxo(provider, addr, (us) =>
              us.some((u) => u.input.txHash === txHash),
            );
          },
        );
        const moveRes = await cetone.moveToProtected(15_000_000n);
        await waitForUtxo(provider, created.walletAddress, (us) =>
          us.some((u) => u.input.txHash === moveRes.txHash),
        );

        // =================================================================
        // 1. Bad datum MUST be rejected BEFORE locking
        // =================================================================
        await expect(
          cetone.createStream({
            from: "everyday",
            beneficiary: { kind: "address", address: beneficiaryAddr },
            totalLovelace: 10_000_000n,
            startTimeMs: nowMs + 10_000,
            endTimeMs: nowMs + 10_000, // start == end
            recoveryTimeMs: nowMs + 60_000,
          }),
        ).rejects.toThrow(/startTime.*strictly less than endTime/i);

        await expect(
          cetone.createStream({
            from: "everyday",
            beneficiary: { kind: "address", address: beneficiaryAddr },
            totalLovelace: 10_000_000n,
            startTimeMs: nowMs,
            endTimeMs: nowMs + 60_000,
            recoveryTimeMs: nowMs + 30_000, // end > recovery
          }),
        ).rejects.toThrow(/endTime.*strictly less than recoveryTime/i);

        await expect(
          cetone.createStream({
            from: "everyday",
            beneficiary: { kind: "address", address: beneficiaryAddr },
            totalLovelace: 0n, // non-positive amount
            startTimeMs: nowMs,
            endTimeMs: nowMs + 60_000,
            recoveryTimeMs: nowMs + 120_000,
          }),
        ).rejects.toThrow(/at least one vested asset/i);

        // =================================================================
        // 2. Create stream (10 ADA) -> reject early claim & stranger claim
        //    -> claim half-way -> claim at the end
        // =================================================================
        const start1 = nowMs - 20_000;
        const end1 = nowMs + 20_000; // midpoint is right around nowMs!
        const rec1 = nowMs + 120_000;

        const stream1Res = await cetone.createStream({
          from: "everyday",
          beneficiary: { kind: "address", address: beneficiaryAddr },
          totalLovelace: 10_000_000n,
          startTimeMs: start1,
          endTimeMs: end1,
          recoveryTimeMs: rec1,
        });
        await waitForUtxo(provider, cetone.vestingAddress, (us) =>
          us.some((u) => u.input.txHash === stream1Res.txHash),
        );

        const streams1 = await cetone.listStreams();
        const stream1 = streams1.find(
          (s) => s.utxo.input.txHash === stream1Res.txHash,
        )!;
        expect(stream1).toBeDefined();

        // 2a. Early claim attack: claim at start1 - 5s while leaving only 5 ADA (must fail!)
        await expect(
          cetone.claimStream(stream1, {
            validFromMs: start1 - 5_000,
            beneficiaryWallet,
            overrideRemainderLovelace: 5_000_000n,
          }),
        ).rejects.toThrow();

        // 2b. Stranger cannot claim (strangerWallet lacks beneficiary key)
        await expect(
          cetone.claimStream(stream1, {
            validFromMs: nowMs,
            beneficiaryWallet: strangerWallet,
            skipBeneficiaryAuth: true,
          }),
        ).rejects.toThrow();

        // 2c. Claim half-way (at midpoint nowMs -> ~5 ADA vested, ~5 ADA remains)
        const halfClaimRes = await cetone.claimStream(stream1, {
          validFromMs: nowMs,
          beneficiaryWallet,
        });
        await waitForUtxo(provider, cetone.vestingAddress, (us) =>
          us.some((u) => u.input.txHash === halfClaimRes.txHash),
        );

        // Verify continuing UTxO holds ~5 ADA with same inline datum
        const streamsAfterHalf = await cetone.listStreams();
        const stream1Cont = streamsAfterHalf.find(
          (s) => s.utxo.input.txHash === halfClaimRes.txHash,
        )!;
        expect(stream1Cont).toBeDefined();
        const contLov = BigInt(
          stream1Cont.utxo.output.amount.find((a) => a.unit === "lovelace")
            ?.quantity ?? "0",
        );
        expect(contLov).toBe(5_000_000n);

        // 2d. Create stream already past end_time and claim 100% (full claim, no continuation)
        const streamFullRes = await cetone.createStream({
          from: "everyday",
          beneficiary: { kind: "address", address: beneficiaryAddr },
          totalLovelace: 6_000_000n,
          startTimeMs: nowMs - 40_000,
          endTimeMs: nowMs - 10_000,
          recoveryTimeMs: nowMs + 120_000,
        });
        await waitForUtxo(provider, cetone.vestingAddress, (us) =>
          us.some((u) => u.input.txHash === streamFullRes.txHash),
        );
        const fullStream = (await cetone.listStreams()).find(
          (s) => s.utxo.input.txHash === streamFullRes.txHash,
        )!;
        const fullClaimRes = await cetone.claimStream(fullStream, {
          validFromMs: nowMs,
          beneficiaryWallet,
        });
        await waitForUtxo(provider, beneficiaryAddr, (us) =>
          us.some((u) => u.input.txHash === fullClaimRes.txHash),
        );
        // No continuing output remains at vestingAddress for fullClaimRes
        expect(
          (await cetone.listStreams()).some(
            (s) => s.utxo.input.txHash === fullClaimRes.txHash,
          ),
        ).toBe(false);

        // =================================================================
        // 3. Create stream FROM Protected -> Protected PQ beneficiary claims
        //    through SLH-DSA-SHA2-128s withdraw-0
        // =================================================================
        const pqStreamRes = await cetone.createStream({
          from: "protected",
          beneficiary: { kind: "protected" },
          totalLovelace: 6_000_000n,
          startTimeMs: nowMs - 40_000,
          endTimeMs: nowMs - 10_000,
          recoveryTimeMs: nowMs + 120_000,
        });
        await waitForUtxo(provider, cetone.vestingAddress, (us) =>
          us.some((u) => u.input.txHash === pqStreamRes.txHash),
        );

        const pqStream = (await cetone.listStreams()).find(
          (s) => s.utxo.input.txHash === pqStreamRes.txHash,
        )!;
        expect(pqStream.datum.beneficiary.kind).toBe("script");

        const pqClaimRes = await cetone.claimStream(pqStream, {
          validFromMs: nowMs,
        });
        console.log(
          `[CETONE STREAM METRICS] Protected PQ beneficiary claim: size=${pqClaimRes.sizeBytes} bytes, fee=${pqClaimRes.feeLovelace} lovelace`,
        );
        await waitForUtxo(provider, created.walletAddress, (us) =>
          us.some((u) => u.input.txHash === pqClaimRes.txHash),
        );

        // =================================================================
        // 4. Locker reclaims (`Cancel`) after recovery_time
        // =================================================================
        const recStreamRes = await cetone.createStream({
          from: "everyday",
          beneficiary: { kind: "address", address: beneficiaryAddr },
          totalLovelace: 4_000_000n,
          startTimeMs: nowMs - 60_000,
          endTimeMs: nowMs - 30_000,
          recoveryTimeMs: nowMs - 10_000,
        });
        await waitForUtxo(provider, cetone.vestingAddress, (us) =>
          us.some((u) => u.input.txHash === recStreamRes.txHash),
        );
        const recStream = (await cetone.listStreams()).find(
          (s) => s.utxo.input.txHash === recStreamRes.txHash,
        )!;
        const reclaimRes = await cetone.reclaimStream(recStream, {
          validFromMs: nowMs,
        });
        await waitForUtxo(provider, everydayAddr, (us) =>
          us.some((u) => u.input.txHash === reclaimRes.txHash),
        );
      },
      120_000,
    );
  },
);
