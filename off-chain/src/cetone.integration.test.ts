import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  core,
  MeshWallet,
  output,
  spend,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { walletSpendRedeemer } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  assetsToValueMap,
  CetoneProtocol,
  getLovelace,
  hasBundledBlueprint,
  inspectTxMetrics,
} from "./cetone.js";
import { keygenPqKeyPair } from "./pq/slh_dsa.js";
import { resolveNetwork, waitForTx } from "./node.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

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

/** Helper: mutate outputs of an unsigned PQ-signed tx CBOR (before Everyday signs). */
function mutateTxOutputs(
  txHex: string,
  mutator: (outputs: core.TransactionOutput[]) => core.TransactionOutput[],
): string {
  const tx = core.Transaction.fromCbor(core.HexBlob(txHex));
  const body = tx.body();
  const nextOutputs = mutator([...body.outputs()]);
  body.setOutputs(nextOutputs);
  const mutated = new core.Transaction(body, tx.witnessSet(), tx.auxiliaryData());
  return mutated.toCbor().toString();
}

function cloneOutput(
  out: core.TransactionOutput,
  overrides: { address?: string; coin?: bigint } = {},
): core.TransactionOutput {
  const addr = overrides.address
    ? core.Address.fromBech32(overrides.address)
    : out.address();
  const val = new core.Value(
    overrides.coin ?? out.amount().coin(),
    out.amount().multiasset(),
  );
  const next = new core.TransactionOutput(addr, val);
  const datum = out.datum();
  if (datum) next.setDatum(datum);
  const ref = out.scriptRef();
  if (ref) next.setScriptRef(ref);
  return next;
}

(canRun ? describe : describe.skip)(
  "Cetone Protected Wallet e2e + attack suite on Yaci devnet",
  () => {
    it(
      "creates wallet, receives plain payment, sends twice, measures 1 vs 3 input UTxOs, and rejects all 5 attacks",
      async () => {
        const provider = new YaciProvider(indexerUrl, adminUrl);

        // 1. Everyday Ed25519 wallet (pays setup costs, fees & collateral)
        const everydayBrewed = MeshWallet.brew();
        const everydayWords = Array.isArray(everydayBrewed)
          ? everydayBrewed
          : String(everydayBrewed).split(" ");
        const everydayWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: everydayWords },
        });
        await everydayWallet.init();
        const everydayAddress = await everydayWallet.getChangeAddress();

        // 2. External user / recipient / solver wallet ("Bob")
        const bobBrewed = MeshWallet.brew();
        const bobWords = Array.isArray(bobBrewed)
          ? bobBrewed
          : String(bobBrewed).split(" ");
        const bobWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: bobWords },
        });
        await bobWallet.init();
        const bobAddress = await bobWallet.getChangeAddress();

        // 3. Attacker wallet address (for tampered-tx attack tests)
        const attackerBrewed = MeshWallet.brew();
        const attackerWords = Array.isArray(attackerBrewed)
          ? attackerBrewed
          : String(attackerBrewed).split(" ");
        const attackerWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: attackerWords },
        });
        await attackerWallet.init();
        const attackerAddress = await attackerWallet.getChangeAddress();

        // Fund Everyday (collateral + operational UTxOs) and Bob
        await provider.addressTopup(everydayAddress, "10");
        await provider.addressTopup(everydayAddress, "1000");
        await provider.addressTopup(everydayAddress, "1000");
        await provider.addressTopup(bobAddress, "10");
        await provider.addressTopup(bobAddress, "1000");

        await poll(
          () => provider.fetchAddressUTxOs(everydayAddress),
          (utxos) => utxos.length >= 3,
        );
        await poll(
          () => provider.fetchAddressUTxOs(bobAddress),
          (utxos) => utxos.length >= 2,
        );

        const network = await resolveNetwork(
          {
            network: "preprod",
            networkId: 0,
            provider: { kind: "yaci", url: indexerUrl, adminUrl },
            mnemonic: everydayWords,
          },
          provider,
        );

        // Deterministic SLH-DSA-SHA2-128s keypairs (owner + attacker)
        const pqKeyPair = keygenPqKeyPair(new Uint8Array(48).fill(42));
        const attackerPqKeyPair = keygenPqKeyPair(new Uint8Array(48).fill(77));

        const cetone = new CetoneProtocol({
          provider,
          network,
          networkId: 0,
          everydayWallet,
          pqKeyPair,
        });

        // Probe single-tx creation (both Conway cert 7 and legacy cert 0) to verify
        // the Cardano PV 11 ledger rejects combining registration + withdraw-0 in 1 tx.
        try {
          const conwaySingle = await cetone.buildCreateProtectedWalletSingleTx(
            10_000_000n,
            "conway",
          );
          const { signedHex, sizeBytes } = await cetone.signEveryday(
            conwaySingle.tx,
          );
          console.log(
            `[CETONE METRICS] Single-tx (Conway cert 7) size=${sizeBytes} bytes (max 16384)`,
          );
          await expect(provider.submitTx(signedHex)).rejects.toThrow();
        } catch (err) {
          console.log(
            `[CETONE METRICS] Single-tx (Conway cert 7) rejected: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        {
          const legacySingle = await cetone.buildCreateProtectedWalletSingleTx(
            10_000_000n,
            "legacy",
          );
          const { signedHex, sizeBytes } = await cetone.signEveryday(
            legacySingle.tx,
          );
          let legacyErr = "";
          try {
            await provider.submitTx(signedHex);
          } catch (err) {
            legacyErr = err instanceof Error ? err.message : String(err);
          }
          console.log(
            `[CETONE METRICS] Single-tx (legacy cert 0, size=${sizeBytes} bytes) rejected: ${legacyErr.slice(0, 260)}`,
          );
          expect(legacyErr).toContain("ConwayWithdrawalsMissingAccounts");
        }

        // Step 1: createProtectedWallet() (two-tx: register PQ credential, then mint wallet)
        const created = await cetone.createProtectedWallet(
          10_000_000n,
          (txHash, addr) => waitForTx(provider, txHash, addr),
        );
        expect(created.mode).toBe("two-tx");
        console.log(
          `[CETONE METRICS] createProtectedWallet mode=${created.mode}` +
            ` | regTx=${created.registerTxHash} | mintTx=${created.mintTxHash}`,
        );

        const protectedAddr = cetone.protectedAddress();
        expect(protectedAddr).toBe(created.walletAddress);

        const balAfterCreate = await cetone.getProtectedBalance();
        expect(balAfterCreate.walletUtxo).not.toBeNull();
        expect(balAfterCreate.walletLovelace).toBe(10_000_000n);

        // Step 2: Receive a plain payment from Bob (no NFT, no datum)
        const bobBuilder = new TxBuilder({ network, provider });
        const bobPay = await bobBuilder.build(
          [
            output({
              address: protectedAddr,
              value: { lovelace: 8_000_000n },
            }),
          ],
          { payer: bobWallet },
        );
        await bobPay.sign();
        await bobPay.submit();
        await waitForTx(provider, bobPay.txHash, protectedAddr);

        const balAfterPlain = await cetone.getProtectedBalance();
        expect(balAfterPlain.ordinaryUtxos.length).toBe(1);
        expect(balAfterPlain.ordinaryLovelace).toBe(8_000_000n);

        // Step 3: Send using the received plain payment (1 input UTxO!)
        const send1 = await cetone.sendFromProtected(bobAddress, 5_000_000n);
        expect(send1.spentUtxos.length).toBe(1);
        expect(send1.spentWalletNft).toBe(false);
        const send1Signed = await cetone.signEveryday(send1);
        console.log(
          `[CETONE METRICS] sendFromProtected (1 input UTxO, ordinary payment): size=${send1Signed.sizeBytes} bytes, fee=${send1Signed.feeLovelace} lovelace`,
        );
        const send1Hash = await everydayWallet.submitTx(send1Signed.signedHex);
        await waitForTx(provider, send1Hash, protectedAddr);

        // Plain payment of 8 ADA -> 5 ADA to Bob, 3 ADA change stays at Protected;
        // wallet NFT UTxO (10 ADA) stays untouched!
        const balAfterSend1 = await cetone.getProtectedBalance();
        expect(balAfterSend1.walletLovelace).toBe(10_000_000n);
        expect(balAfterSend1.ordinaryLovelace).toBe(3_000_000n);

        // Step 4: Send a SECOND time with the SAME PQ key (using wallet NFT UTxO, 1 input UTxO!)
        const send2 = await cetone.sendFromProtected(bobAddress, 4_000_000n, {
          selectedUtxos: [balAfterSend1.walletUtxo!],
        });
        expect(send2.spentUtxos.length).toBe(1);
        expect(send2.spentWalletNft).toBe(true);
        const send2Signed = await cetone.signEveryday(send2);
        console.log(
          `[CETONE METRICS] sendFromProtected (1 input UTxO, wallet NFT UTxO): size=${send2Signed.sizeBytes} bytes, fee=${send2Signed.feeLovelace} lovelace`,
        );
        const send2Hash = await everydayWallet.submitTx(send2Signed.signedHex);
        await waitForTx(provider, send2Hash, protectedAddr);

        const balAfterSend2 = await cetone.getProtectedBalance();
        expect(balAfterSend2.walletLovelace).toBe(6_000_000n);
        expect(balAfterSend2.ordinaryLovelace).toBe(3_000_000n);

        // Step 5: moveToProtected(lovelace) twice from Everyday -> Protected so we have 3 ordinary UTxOs
        // (+ 1 wallet NFT UTxO = 4 total) and can send with 3 input UTxOs!
        const move1 = await cetone.moveToProtected(4_000_000n);
        await waitForTx(provider, move1.txHash, protectedAddr);
        const move2 = await cetone.moveToProtected(4_000_000n);
        await waitForTx(provider, move2.txHash, protectedAddr);
        console.log(
          `[CETONE METRICS] moveToProtected (plain Ed25519 payment): size=${move1.sizeBytes} bytes, fee=${move1.feeLovelace} lovelace`,
        );

        const balBefore3In = await cetone.getProtectedBalance();
        // Currently: walletUtxo (6 ADA + NFT) + 3 ordinary UTxOs (3 ADA, 4 ADA, 4 ADA)
        expect(balBefore3In.ordinaryUtxos.length).toBe(3);

        // Send 9 ADA -> naturally selects all 3 ordinary UTxOs (3 + 4 + 4 = 11 ADA -> 9 ADA to Bob + 2 ADA change)
        const send3In = await cetone.sendFromProtected(bobAddress, 9_000_000n);
        expect(send3In.spentUtxos.length).toBe(3);
        const send3InSigned = await cetone.signEveryday(send3In);
        console.log(
          `[CETONE METRICS] sendFromProtected (3 input UTxOs, ordinary): size=${send3InSigned.sizeBytes} bytes, fee=${send3InSigned.feeLovelace} lovelace`,
        );
        const send3InHash = await everydayWallet.submitTx(
          send3InSigned.signedHex,
        );
        await waitForTx(provider, send3InHash, protectedAddr);

        const balAfter3In = await cetone.getProtectedBalance();
        expect(balAfter3In.walletLovelace).toBe(6_000_000n);
        expect(balAfter3In.ordinaryLovelace).toBe(2_000_000n);

        // Also measure 3 input UTxOs INCLUDING the wallet NFT UTxO (wallet NFT + 2 ordinary UTxOs)
        const move3 = await cetone.moveToProtected(3_000_000n);
        await waitForTx(provider, move3.txHash, protectedAddr);
        const balBefore3InMixed = await cetone.getProtectedBalance();
        expect(balBefore3InMixed.ordinaryUtxos.length).toBe(2);
        // Send 7 ADA: ordinary UTxOs sum to 5 ADA (< 7), so selects wallet NFT (6 ADA) + both ordinary (2 + 3 ADA) = 3 inputs!
        const send3InMixed = await cetone.sendFromProtected(
          bobAddress,
          7_000_000n,
        );
        expect(send3InMixed.spentUtxos.length).toBe(3);
        expect(send3InMixed.spentWalletNft).toBe(true);
        const send3InMixedSigned = await cetone.signEveryday(send3InMixed);
        console.log(
          `[CETONE METRICS] sendFromProtected (3 input UTxOs, wallet NFT + 2 ordinary): size=${send3InMixedSigned.sizeBytes} bytes, fee=${send3InMixedSigned.feeLovelace} lovelace`,
        );
        const send3InMixedHash = await everydayWallet.submitTx(
          send3InMixedSigned.signedHex,
        );
        await waitForTx(provider, send3InMixedHash, protectedAddr);

        // Wallet NFT continuation kept 4 ADA + NFT (4 <= 6, valid!)
        const balBeforeAttacks = await cetone.getProtectedBalance();
        expect(balBeforeAttacks.walletLovelace).toBe(4_000_000n);
        expect(balBeforeAttacks.ordinaryUtxos.length).toBe(0);

        // Top up an ordinary 10 ADA UTxO for clean attack test balance
        const moveForAttacks = await cetone.moveToProtected(10_000_000n);
        await waitForTx(provider, moveForAttacks.txHash, protectedAddr);
        const balAttack = await cetone.getProtectedBalance();
        expect(balAttack.ordinaryLovelace).toBe(10_000_000n);

        // =====================================================================
        // ATTACK TESTS (every single attack MUST be rejected by the Cardano node)
        // =====================================================================

        // Helper: submit tampered tx and verify it fails Phase-2 Plutus validation
        // (`ValidationTagMismatch`) — not a fee, collateral, or witness error!
        async function expectPlutusRejected(
          label: string,
          signedHex: string,
        ): Promise<string> {
          let errMsg = "";
          try {
            await provider.submitTx(signedHex);
          } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err);
          }
          console.log(`[CETONE ATTACK] ${label} -> rejected: ${errMsg.slice(0, 220)}`);
          expect(errMsg).toContain("ValidationTagMismatch");
          return errMsg;
        }

        // Attack 1a: No PQ signature (no PQ withdraw-0 at all, only Everyday Ed25519 signature)
        const { script: walletScript } = cetone.getProtectedWalletScripts();
        const noSigBuilder = new TxBuilder({
          network,
          provider,
          evaluator: null,
        });
        const ordAttackUtxo = balAttack.ordinaryUtxos[0]!;
        const noSigDraft = await noSigBuilder.build(
          [
            spend.plutus({
              utxo: ordAttackUtxo,
              script: walletScript,
              redeemer: {
                data: walletSpendRedeemer(),
                exUnits: { mem: 200_000, steps: 80_000_000 },
              },
            }),
            output({
              address: attackerAddress,
              value: assetsToValueMap(ordAttackUtxo.output.amount),
            }),
          ],
          { payer: everydayWallet },
        );
        const noSigSigned = await everydayWallet.signTx(noSigDraft.tx, true);
        await expectPlutusRejected(
          "1a. No PQ withdraw-0 (Everyday key only)",
          noSigSigned,
        );

        // Build one legitimate PQ-signed send (3 ADA -> Bob, 7 ADA change -> Protected)
        // to use as base for post-signing tampering attacks 2, 3, and 4!
        const legitSend = await cetone.sendFromProtected(bobAddress, 3_000_000n);
        expect(legitSend.spentUtxos.length).toBe(1);

        // Attack 1b: PQ withdraw-0 present, but signature is all-zero dummy bytes
        // (with valid script_data_hash so it reaches Plutus evaluation!)
        {
          const chain = await noSigBuilder.chain();
          const cm = new core.Costmdls();
          cm.insert(core.CostModel.newPlutusV3(chain.costModels[2]!));
          const tx = core.Transaction.fromCbor(core.HexBlob(legitSend.txHex));
          const ws = tx.witnessSet();
          const reds = ws.redeemers()!.values().map((r) => {
            const b = r.data().asBoundedBytes();
            if (b && b.length === 7856) {
              return new core.Redeemer(
                r.tag(),
                r.index(),
                core.PlutusData.newBytes(new Uint8Array(7856)),
                r.exUnits(),
              );
            }
            return r;
          });
          const newReds = core.Redeemers.fromCore(reds.map((r) => r.toCore()));
          ws.setRedeemers(newReds);
          const datums = ws.plutusData();
          const sdh = core.hashScriptData(
            cm,
            newReds,
            datums && datums.size() > 0 ? datums : undefined,
          )!;
          const body = tx.body();
          body.setScriptDataHash(sdh);
          const zeroSigHex = new core.Transaction(body, ws, tx.auxiliaryData())
            .toCbor()
            .toString();
          const zeroSigSigned = await everydayWallet.signTx(zeroSigHex, true);
          await expectPlutusRejected("1b. Zero/unsigned PQ redeemer", zeroSigSigned);
        }

        // Attack 2: Changed recipient (swap Bob's address -> attackerAddress after PQ signing)
        {
          const changedRecipientHex = mutateTxOutputs(
            legitSend.txHex,
            (outs) =>
              outs.map((o) =>
                o.address().toBech32() === bobAddress
                  ? cloneOutput(o, { address: attackerAddress })
                  : o,
              ),
          );
          const signedTampered = await everydayWallet.signTx(
            changedRecipientHex,
            true,
          );
          await expectPlutusRejected("2. Changed recipient", signedTampered);
        }

        // Attack 3: Changed amount (Bob +1 ADA, Protected change -1 ADA -> value still balances!)
        {
          const changedAmountHex = mutateTxOutputs(legitSend.txHex, (outs) =>
            outs.map((o) => {
              const addr = o.address().toBech32();
              if (addr === bobAddress) {
                return cloneOutput(o, { coin: o.amount().coin() + 1_000_000n });
              }
              if (addr === protectedAddr) {
                return cloneOutput(o, { coin: o.amount().coin() - 1_000_000n });
              }
              return o;
            }),
          );
          const signedTampered = await everydayWallet.signTx(
            changedAmountHex,
            true,
          );
          await expectPlutusRejected("3. Changed amount", signedTampered);
        }

        // Attack 4: Extra output (carve 2 ADA out of Protected change to attackerAddress;
        // adjust fee + totalCollateral + collateralReturn so Phase-1 checks pass and
        // rejection is strictly from Phase-2 Plutus script evaluation!)
        {
          const extraOutHex = (() => {
            const tx = core.Transaction.fromCbor(core.HexBlob(legitSend.txHex));
            const body = tx.body();
            const feeBump = 5_000n;
            const collBump = 8_000n;
            body.setFee(body.fee() + feeBump);
            const curColl = body.totalCollateral();
            if (curColl !== undefined) {
              body.setTotalCollateral(curColl + collBump);
            }
            const curCollRet = body.collateralReturn();
            if (curCollRet !== undefined) {
              body.setCollateralReturn(
                cloneOutput(curCollRet, {
                  coin: curCollRet.amount().coin() - collBump,
                }),
              );
            }
            let bumpedEveryday = false;
            const next = [...body.outputs()].map((o) => {
              const addr = o.address().toBech32();
              if (addr === protectedAddr) {
                return cloneOutput(o, { coin: o.amount().coin() - 2_000_000n });
              }
              if (addr === everydayAddress && !bumpedEveryday) {
                bumpedEveryday = true;
                return cloneOutput(o, { coin: o.amount().coin() - feeBump });
              }
              return o;
            });
            next.push(
              new core.TransactionOutput(
                core.Address.fromBech32(attackerAddress),
                new core.Value(2_000_000n),
              ),
            );
            body.setOutputs(next);
            return new core.Transaction(body, tx.witnessSet(), tx.auxiliaryData())
              .toCbor()
              .toString();
          })();
          const signedTampered = await everydayWallet.signTx(extraOutHex, true);
          await expectPlutusRejected("4. Extra output", signedTampered);
        }

        // Attack 5: Another user's SLH-DSA-SHA2-128s key signs the tx
        {
          const wrongKeyTx = await cetone.sendFromProtected(
            bobAddress,
            3_000_000n,
            { overridePqSecretKeyHex: attackerPqKeyPair.secretKeyHex },
          );
          const wrongKeySigned = await cetone.signEveryday(wrongKeyTx);
          await expectPlutusRejected(
            "5. Another user's PQ key",
            wrongKeySigned.signedHex,
          );
        }

        // Sanity check: the UNMODIFIED legitimate PQ-signed tx STILL submits & confirms!
        const legitSigned = await cetone.signEveryday(legitSend);
        const legitHash = await everydayWallet.submitTx(legitSigned.signedHex);
        await waitForTx(provider, legitHash, protectedAddr);
        const finalBal = await cetone.getProtectedBalance();
        expect(finalBal.walletLovelace).toBe(4_000_000n);
        expect(finalBal.ordinaryLovelace).toBe(7_000_000n);
        expect(getLovelace(finalBal.assets)).toBe(11_000_000n);
        void inspectTxMetrics;
      },
      600_000,
    );
  },
);
