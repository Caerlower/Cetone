import {
  customNetwork,
  ForgeScript,
  MeshWallet,
  mint,
  output,
  resolveScriptHash,
  stringToHex,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  deriveAccountsFromMasterSecret,
  generateRecoveryOnlySecret,
} from "./auth/kdf.js";
import { CetoneProtocol } from "./cetone.js";

const INDEXER_URL = process.env.INDEXER_URL;
const ADMIN_URL = process.env.ADMIN_URL ?? "http://localhost:10000";

async function topUp(address: string, ada: number): Promise<void> {
  const res = await fetch(`${ADMIN_URL}/local-cluster/api/addresses/topup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, adaAmount: ada }),
  });
  if (!res.ok) {
    throw new Error(`Faucet top-up failed (${res.status}): ${await res.text()}`);
  }
}

async function waitForUtxo(
  provider: YaciProvider,
  address: string,
  predicate: (utxos: UTxO[]) => boolean,
  timeoutMs = 30_000,
): Promise<UTxO[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const utxos = await provider.fetchAddressUTxOs(address);
    if (predicate(utxos)) return utxos;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error(`Timed out waiting for UTxO at ${address}`);
}

async function mintDemoToken(
  provider: YaciProvider,
  minterWallet: MeshWallet,
  tokenNameAscii: string,
  quantity: bigint,
): Promise<{ policyId: string; nameHex: string; unit: string; txHash: string }> {
  const minterAddr = await minterWallet.getChangeAddress();
  const forgingScript = ForgeScript.withOneSignature(minterAddr);
  const policyId = resolveScriptHash(forgingScript);
  const nameHex = stringToHex(tokenNameAscii);
  const unit = policyId + nameHex;

  const builder = new TxBuilder({
    provider,
    network: "preprod",
  });
  const built = await builder.build(
    [
      mint.native({
        script: forgingScript,
        assets: { [nameHex]: quantity },
      }),
      output({
        address: minterAddr,
        value: { lovelace: 2_000_000n, [unit]: quantity },
      }),
    ],
    { payer: minterWallet },
  );
  await built.sign();
  await built.submit();
  await waitForUtxo(provider, minterAddr, (us) =>
    us.some((u) => u.input.txHash === built.txHash),
  );
  return { policyId, nameHex, unit, txHash: built.txHash };
}

describe.skipIf(!INDEXER_URL)(
  "Swap Order e2e + 6-attack suite on Yaci devnet (PV 11)",
  () => {
    it(
      "creates, fills, cancels (Everyday & Protected), and rejects all 6 attacks",
      async () => {
        const provider = new YaciProvider(INDEXER_URL!, ADMIN_URL);

        // User Everyday wallet
        const everydayMnemonic = MeshWallet.brew(false) as string[];
        const everydayWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: everydayMnemonic },
        });
        await everydayWallet.init();
        const everydayAddr = await everydayWallet.getChangeAddress();

        // Independent Solver wallet (own key)
        const solverMnemonic = MeshWallet.brew(false) as string[];
        const solverWallet = new MeshWallet({
          networkId: 0,
          fetcher: provider,
          submitter: provider,
          key: { type: "mnemonic", words: solverMnemonic },
        });
        await solverWallet.init();
        const solverAddr = await solverWallet.getChangeAddress();

        // Stranger wallet (for wrong-recipient & stranger-cancel attacks)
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
        await topUp(solverAddr, 1000);
        await topUp(strangerAddr, 500);
        await waitForUtxo(provider, everydayAddr, (us) => us.length > 0);
        await waitForUtxo(provider, solverAddr, (us) => us.length > 0);
        await waitForUtxo(provider, strangerAddr, (us) => us.length > 0);

        // Mint CETUSD (wanted token) and FAKE (wrong asset) using solver's key
        const cetusd = await mintDemoToken(provider, solverWallet, "CETUSD", 1_000n);
        const fakeTok = await mintDemoToken(provider, solverWallet, "FAKE", 1_000n);

        // Query Yaci DevKit genesis slot timing so validity({ until }) maps POSIX ms accurately
        const latestBlock = (await provider.get("blocks/latest")) as {
          time: number;
          slot: number;
        };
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

        // Set up Cetone Protected wallet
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
        const created = await cetone.createProtectedWallet(5_000_000n);
        const moved = await cetone.moveToProtected(25_000_000n);
        await waitForUtxo(provider, created.walletAddress, (us) =>
          us.some((u) => u.input.txHash === moved.txHash),
        );

        // Keep deadline within Yaci DevKit's safe horizon (~2 minutes = 120 slots)
        const futureDeadline = Date.now() + 120 * 1000;

        // =================================================================
        // 1. Create order from Everyday -> Fill by solver
        // =================================================================
        const evOrderRes = await cetone.createOrder({
          from: "everyday",
          offeredLovelace: 5_000_000n,
          wantedPolicy: cetusd.policyId,
          wantedNameHex: cetusd.nameHex,
          minAmount: 10n,
          deadlineMs: futureDeadline,
        });
        await waitForUtxo(provider, cetone.swapOrderAddress, (us) =>
          us.some((u) => u.input.txHash === evOrderRes.txHash),
        );
        const openAfterEv = await cetone.listOpenSwapOrders();
        const evOrder = openAfterEv.find(
          (o) => o.utxo.input.txHash === evOrderRes.txHash,
        );
        expect(evOrder).toBeDefined();
        expect(evOrder!.datum.owner.kind).toBe("key");
        expect(evOrder!.datum.offeredLovelace).toBe(5_000_000n);

        const evFill = await cetone.fillSwapOrder(evOrder!, solverWallet);
        await waitForUtxo(provider, everydayAddr, (us) =>
          us.some((u) => u.input.txHash === evFill.txHash),
        );
        const evBalAfterFill = await cetone.getEverydayBalance();
        const evCetusd = evBalAfterFill.assets.find((a) => a.unit === cetusd.unit);
        expect(BigInt(evCetusd?.quantity ?? "0")).toBeGreaterThanOrEqual(10n);

        // =================================================================
        // 2. Create order from Protected (sendFromProtected + datum) -> Fill
        // =================================================================
        const pqOrderRes = await cetone.createOrder({
          from: "protected",
          offeredLovelace: 5_000_000n,
          wantedPolicy: cetusd.policyId,
          wantedNameHex: cetusd.nameHex,
          minAmount: 10n,
          deadlineMs: futureDeadline,
        });
        await waitForUtxo(provider, cetone.swapOrderAddress, (us) =>
          us.some((u) => u.input.txHash === pqOrderRes.txHash),
        );
        const openAfterPq = await cetone.listOpenSwapOrders();
        const pqOrder = openAfterPq.find(
          (o) => o.utxo.input.txHash === pqOrderRes.txHash,
        );
        expect(pqOrder).toBeDefined();
        expect(pqOrder!.datum.owner.kind).toBe("script");

        const pqFill = await cetone.fillSwapOrder(pqOrder!, solverWallet);
        await waitForUtxo(provider, created.walletAddress, (us) =>
          us.some((u) => u.input.txHash === pqFill.txHash),
        );
        const protBalAfterFill = await cetone.getProtectedBalance();
        const protCetusd = protBalAfterFill.assets.find(
          (a) => a.unit === cetusd.unit,
        );
        expect(BigInt(protCetusd?.quantity ?? "0")).toBeGreaterThanOrEqual(10n);

        // =================================================================
        // 3. Create two orders for the 6 attack tests + cancel tests
        // =================================================================
        const attackEvOrderRes = await cetone.createOrder({
          from: "everyday",
          offeredLovelace: 4_000_000n,
          wantedPolicy: cetusd.policyId,
          wantedNameHex: cetusd.nameHex,
          minAmount: 10n,
          deadlineMs: futureDeadline,
        });
        await waitForUtxo(provider, cetone.swapOrderAddress, (us) =>
          us.some((u) => u.input.txHash === attackEvOrderRes.txHash),
        );

        const attackPqOrderRes = await cetone.createOrder({
          from: "protected",
          offeredLovelace: 4_000_000n,
          wantedPolicy: cetusd.policyId,
          wantedNameHex: cetusd.nameHex,
          minAmount: 10n,
          deadlineMs: futureDeadline,
        });
        await waitForUtxo(provider, cetone.swapOrderAddress, (us) =>
          us.some((u) => u.input.txHash === attackPqOrderRes.txHash),
        );

        const openForAttacks = await cetone.listOpenSwapOrders();
        const attackEvOrder = openForAttacks.find(
          (o) => o.utxo.input.txHash === attackEvOrderRes.txHash,
        )!;
        const attackPqOrder = openForAttacks.find(
          (o) => o.utxo.input.txHash === attackPqOrderRes.txHash,
        )!;

        // Attack 1: Underpay (9 instead of 10)
        await expect(
          cetone.fillSwapOrder(attackEvOrder, solverWallet, {
            overrideAmount: 9n,
          }),
        ).rejects.toThrow();

        // Attack 2: Wrong recipient (send to strangerAddr)
        await expect(
          cetone.fillSwapOrder(attackEvOrder, solverWallet, {
            overrideRecipient: strangerAddr,
          }),
        ).rejects.toThrow();

        // Attack 3: Wrong asset (FAKE instead of CETUSD)
        await expect(
          cetone.fillSwapOrder(attackEvOrder, solverWallet, {
            overrideAssetUnit: fakeTok.unit,
          }),
        ).rejects.toThrow();

        // Attack 4: Late fill (validUntil past deadline)
        await expect(
          cetone.fillSwapOrder(attackEvOrder, solverWallet, {
            overrideValidUntil: futureDeadline + 60_000,
          }),
        ).rejects.toThrow();

        // Attack 5: Two orders with one payment (double satisfaction)
        await expect(
          cetone.fillSwapOrder(attackEvOrder, solverWallet, {
            overrideAmount: 20n,
            extraOrders: [attackPqOrder],
          }),
        ).rejects.toThrow();

        // Attack 6a: Cancel Everyday order by a stranger
        await expect(
          cetone.cancelOrder(attackEvOrder, {
            overrideSignerWallet: strangerWallet,
            recipientAddress: strangerAddr,
          }),
        ).rejects.toThrow();

        // Attack 6b: Cancel Protected PQ order by a stranger (no PQ withdrawal)
        await expect(
          cetone.cancelOrder(attackPqOrder, {
            overrideSignerWallet: strangerWallet,
            recipientAddress: strangerAddr,
            omitPqWithdraw: true,
          }),
        ).rejects.toThrow();

        // =================================================================
        // 4. Legitimate Cancel for BOTH owner types succeeds
        // =================================================================
        const cancelEv = await cetone.cancelOrder(attackEvOrder);
        await waitForUtxo(provider, everydayAddr, (us) =>
          us.some((u) => u.input.txHash === cancelEv.txHash),
        );

        const cancelPq = await cetone.cancelOrder(attackPqOrder);
        await waitForUtxo(provider, created.walletAddress, (us) =>
          us.some((u) => u.input.txHash === cancelPq.txHash),
        );

        // Both orders should now be gone from open orders
        const openAfterCancels = await cetone.listOpenSwapOrders();
        expect(
          openAfterCancels.some(
            (o) =>
              o.utxo.input.txHash === attackEvOrderRes.txHash ||
              o.utxo.input.txHash === attackPqOrderRes.txHash,
          ),
        ).toBe(false);

        // =================================================================
        // 5. Native Token Flow: receive (no datum), send from Everyday &
        //    Protected (PQ signature), move, and re-spend swap-received token
        // =================================================================

        // 5a. Receive CETUSD to Everyday (15) and to Protected (15, no datum)
        const sendTokensBuilder = new TxBuilder({
          provider,
          network: yaciNetwork,
        });
        const sendTokensTx = await sendTokensBuilder.build(
          [
            output({
              address: everydayAddr,
              value: { lovelace: 2_000_000n, [cetusd.unit]: 15n },
            }),
            output({
              address: created.walletAddress,
              value: { lovelace: 2_000_000n, [cetusd.unit]: 15n },
            }),
          ],
          { payer: solverWallet },
        );
        await sendTokensTx.sign();
        await sendTokensTx.submit();
        await waitForUtxo(provider, created.walletAddress, (us) =>
          us.some((u) => u.input.txHash === sendTokensTx.txHash),
        );
        await waitForUtxo(provider, everydayAddr, (us) =>
          us.some((u) => u.input.txHash === sendTokensTx.txHash),
        );

        // 5b. Send 5 CETUSD (+ 2 ADA min-UTxO) from Everyday -> strangerAddr
        const evSendToken = await cetone.prepareSendFromEveryday(
          strangerAddr,
          2_000_000n,
          "Send Token",
          [{ unit: cetusd.unit, quantity: "5" }],
        );
        expect(evSendToken.extraAssets?.[0]).toEqual({
          unit: cetusd.unit,
          quantity: "5",
        });
        const evSendRes = await evSendToken.signAndSubmit();
        await waitForUtxo(provider, strangerAddr, (us) =>
          us.some(
            (u) =>
              u.input.txHash === evSendRes.txHash &&
              u.output.amount.some(
                (a) => a.unit === cetusd.unit && BigInt(a.quantity) === 5n,
              ),
          ),
        );

        // 5c. Send 25 CETUSD (+ 2 ADA min-UTxO) from Protected (PQ signature!)
        //     Spends BOTH the no-datum received token UTxO (15) AND the
        //     swap-received token UTxO (20) -> sends 25 CETUSD to strangerAddr!
        const pqSendToken = await cetone.prepareSendFromProtected(
          strangerAddr,
          2_000_000n,
          "Send Token",
          { extraAssets: [{ unit: cetusd.unit, quantity: "25" }] },
        );
        expect(pqSendToken.sizeBytes).toBeLessThanOrEqual(16_384);
        const pqSendRes = await pqSendToken.signAndSubmit();
        console.log(
          `[CETONE TOKEN METRICS] sendFromProtected (25 CETUSD + 2 ADA): size=${pqSendRes.sizeBytes} bytes, fee=${pqSendRes.feeLovelace} lovelace`,
        );
        await waitForUtxo(provider, strangerAddr, (us) =>
          us.some(
            (u) =>
              u.input.txHash === pqSendRes.txHash &&
              u.output.amount.some(
                (a) => a.unit === cetusd.unit && BigInt(a.quantity) === 25n,
              ),
          ),
        );
      },
      120_000,
    );
  },
);
