/**
 * Cetone — Post-Quantum Smart Wallet + Swap Intents + Linear Vesting SDK.
 *
 * Framework-agnostic & browser-safe (no `node:fs` imports).
 *
 * Two balances:
 *  - Everyday balance: normal Ed25519 MeshWallet (cheap, pays setup & collateral).
 *  - Protected balance: `pq_smart_wallet` controlled solely by an
 *    SLH-DSA-SHA2-128s signature via the unchanged `slh_dsa_wallet_v3`
 *    withdraw-0 credential.
 */

import {
  applyCborEncoding,
  applyParamsToScript,
  type Asset,
  certificate,
  core,
  type Data,
  deserializeDatum,
  guard,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  metadata,
  mint,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  resolvePaymentKeyHash,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
  serializeRewardAddress,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  addressToData,
  assertValidBundle,
  cancelRedeemer,
  claimRedeemer,
  type Credential as LibCredential,
  credentialToData,
  requiredRemainder,
  sortVestingBundle,
  type VestedAsset,
  vestedQuantity,
  type VestingDatum,
  vestingDatumToData,
  walletBurnRedeemer,
  walletCloseRedeemer,
  walletDatumToData,
  walletDepositRedeemer,
  walletMintRedeemer,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  DUMMY_SLH_DSA_SIG_HEX,
  patchAndSignPqTx,
  PQ_VERIFY_EX_UNITS,
  pqCredentialScript,
} from "./pq/slh_dsa.js";
import {
  type Blueprint,
  type CetoneValidators,
  LANGUAGE_VERSION,
  type PqKeyPair,
  type ProtectedBalanceSummary,
  type SeedUtxo,
  type SlotTiming,
  type SwapOrderDatum,
  type SwapOrderUtxo,
} from "./types.js";

export type CetoneProvider = IFetcher & ISubmitter;

export const DEFAULT_WALLET_TOKEN_NAME = "CETONE";
const WALLET_OUTPUT = "wallet";

/** ADA that must remain with the Protected wallet NFT (min-UTxO). */
export const MIN_PROTECTED_VAULT_LOVELACE = 2_000_000n;
const MIN_NFT_UTXO_LOVELACE = MIN_PROTECTED_VAULT_LOVELACE;
const MIN_PLAIN_UTXO_LOVELACE = 1_500_000n;

/** Generous exUnits for our lightweight Aiken validators during Pass 1 draft build. */
const LIGHT_SCRIPT_EX_UNITS = {
  mem: 600_000,
  steps: 250_000_000,
};

/** Ordinary (no-NFT) payment spend branch uses ~73k mem / 24M cpu in Aiken. */
const ORDINARY_SPEND_EX_UNITS = {
  mem: 200_000,
  steps: 80_000_000,
};

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

export function getCetoneValidators(blueprint: Blueprint): CetoneValidators {
  return {
    pqSmartWalletMint: findValidator(blueprint, "pq_smart_wallet.mint"),
    pqSmartWalletSpend: findValidator(blueprint, "pq_smart_wallet.spend"),
    swapOrderSpend: findValidator(blueprint, "swap_order.spend"),
    pqVestingSpend: findValidator(blueprint, "pq_vesting.spend"),
  };
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function getBundledCetoneValidators(): CetoneValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Run `just build-on-chain` first.",
    );
  }
  return getCetoneValidators(bundledBlueprint);
}

/** Merge asset arrays by unit without mutating inputs. */
export function mergeAssets(base: Asset[], extra: Asset[]): Asset[] {
  const map = new Map<string, bigint>();
  for (const a of [...base, ...extra]) {
    map.set(a.unit, (map.get(a.unit) ?? 0n) + BigInt(a.quantity));
  }
  const out: Asset[] = [];
  for (const [unit, qty] of map.entries()) {
    if (qty > 0n) out.push({ unit, quantity: qty.toString() });
  }
  return out;
}

/** Subtract `sub` from `base` by unit; throws if any asset goes negative. */
export function subtractAssets(base: Asset[], sub: Asset[]): Asset[] {
  const map = new Map<string, bigint>();
  for (const a of base) {
    map.set(a.unit, (map.get(a.unit) ?? 0n) + BigInt(a.quantity));
  }
  for (const a of sub) {
    const next = (map.get(a.unit) ?? 0n) - BigInt(a.quantity);
    if (next < 0n) {
      throw new Error(`Insufficient balance for asset ${a.unit}`);
    }
    map.set(a.unit, next);
  }
  const out: Asset[] = [];
  for (const [unit, qty] of map.entries()) {
    if (qty > 0n) out.push({ unit, quantity: qty.toString() });
  }
  return out;
}

export function assetsToValueMap(assets: Asset[]): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const a of assets) {
    out[a.unit] = (out[a.unit] ?? 0n) + BigInt(a.quantity);
  }
  return out;
}

export function getLovelace(assets: Asset[]): bigint {
  return assets
    .filter((a) => a.unit === "lovelace")
    .reduce((acc, a) => acc + BigInt(a.quantity), 0n);
}

export function getNonLovelaceAssets(assets: Asset[]): Asset[] {
  return assets.filter((a) => a.unit !== "lovelace" && BigInt(a.quantity) > 0n);
}

export type CetoneConfig = {
  provider: CetoneProvider;
  network: NetworkInput;
  networkId: 0 | 1;
  everydayWallet: TxWallet;
  pqKeyPair: PqKeyPair;
  /** Optional pre-existing seed UTxO if the Protected wallet was already created. */
  seedUtxo?: SeedUtxo;
  /** Optional deployed UTxO holding `slh_dsa_wallet_v3` as a reference script. */
  pqRefUtxo?: UTxO;
  walletTokenName?: string;
};

export type BuiltPqTx = {
  txHex: string;
  txHash: string;
  intentHex: string;
  signatureHex: string;
  /** Byte length of the serialized transaction (before adding Everyday Ed25519 witness). */
  unsignedSizeBytes: number;
  /** Final transaction fee in lovelace (fixed before PQ signing). */
  feeLovelace: bigint;
};

export type SendFromProtectedOptions = {
  extraAssets?: Asset[];
  /** Optional inline datum attached to the payout output (e.g. swap OrderDatum). */
  outputDatum?: { type: "inline"; data: Data };
  /** Optional CIP-20 metadata (label 674) attached to the transaction (e.g. payment request ref). */
  metadata674?: { msg: string[] };
  /** Optional explicit wallet UTxOs to spend (e.g. for deterministic multi-input tests). */
  selectedUtxos?: UTxO[];
  /** Override secret key for negative/attack testing ("another user's key"). */
  overridePqSecretKeyHex?: string;
};

export type SendFromProtectedResult = BuiltPqTx & {
  spentUtxos: UTxO[];
  spentWalletNft: boolean;
};

export type CreateProtectedWalletResult = {
  mode: "single-tx" | "two-tx";
  registerTxHash?: string;
  mintTxHash: string;
  seedUtxo: SeedUtxo;
  walletAddress: string;
  policyId: string;
  singleTxError?: string;
};

export type PreparedTransfer = {
  kind: "everyday" | "protected";
  balanceLabel: "Spending" | "Protected";
  actionLabel: string;
  recipient: string;
  amountLovelace: bigint;
  /** Optional native tokens carried alongside `amountLovelace` (min-ADA output). */
  extraAssets?: Asset[];
  feeLovelace: bigint;
  sizeBytes: number;
  spentUtxoCount?: number;
  spentWalletNft?: boolean;
  signAndSubmit: (
    onProgress?: (step: string) => void,
  ) => Promise<{ txHash: string; feeLovelace: bigint; sizeBytes: number }>;
};

export type PreparedProtectedSetup = {
  alreadyRegistered: boolean;
  stakeDepositLovelace: bigint;
  registerFeeLovelace: bigint;
  mintFeeLovelace: bigint;
  initialProtectedLovelace: bigint;
  totalNetworkFeesLovelace: bigint;
  totalDepositsLovelace: bigint;
  totalRequiredEverydayLovelace: bigint;
  execute: (
    onProgress?: (step: string) => void,
  ) => Promise<CreateProtectedWalletResult>;
};

export type DiscoveredProtectedWallet = {
  isRegistered: boolean;
  seedUtxo: SeedUtxo | null;
  walletAddress: string | null;
  policyId: string | null;
};

/** Inspect serialized CBOR tx size and body fee. */
export function inspectTxMetrics(txHex: string): {
  sizeBytes: number;
  feeLovelace: bigint;
} {
  const parsed = core.Transaction.fromCbor(core.HexBlob(txHex));
  return {
    sizeBytes: txHex.length / 2,
    feeLovelace: parsed.body().fee(),
  };
}

export class CetoneProtocol {
  readonly provider: CetoneProvider;
  readonly network: NetworkInput;
  readonly networkId: 0 | 1;
  readonly everydayWallet: TxWallet;
  readonly pqKeyPair: PqKeyPair;
  readonly walletTokenName: string;
  readonly walletTokenNameHex: string;
  readonly pqScript: PlutusScript;
  readonly pqScriptHash: string;
  readonly swapOrderScript: PlutusScript;
  readonly swapOrderScriptHash: string;
  readonly swapOrderAddress: string;
  readonly vestingScript: PlutusScript;
  readonly vestingAddress: string;

  private readonly validators: CetoneValidators;
  private seedUtxo?: SeedUtxo;
  private pqRefUtxo?: UTxO;

  constructor(config: CetoneConfig) {
    this.provider = config.provider;
    this.network = config.network;
    this.networkId = config.networkId;
    this.everydayWallet = config.everydayWallet;
    this.pqKeyPair = config.pqKeyPair;
    this.walletTokenName = config.walletTokenName ?? DEFAULT_WALLET_TOKEN_NAME;
    this.walletTokenNameHex = stringToHex(this.walletTokenName);
    this.seedUtxo = config.seedUtxo;
    this.pqRefUtxo = config.pqRefUtxo;

    this.validators = getBundledCetoneValidators();

    // Unchanged third-party SLH-DSA-SHA2-128s withdraw-0 credential
    const pq = pqCredentialScript(config.pqKeyPair.publicKeyHex);
    this.pqScript = pq.script;
    this.pqScriptHash = pq.scriptHash;

    this.swapOrderScript = {
      code: applyCborEncoding(this.validators.swapOrderSpend),
      version: LANGUAGE_VERSION,
    };
    this.swapOrderScriptHash = resolveScriptHash(
      this.swapOrderScript.code,
      LANGUAGE_VERSION,
    );
    this.swapOrderAddress = serializePlutusScript(
      this.swapOrderScript,
      undefined,
      config.networkId,
    ).address;

    this.vestingScript = {
      code: applyCborEncoding(this.validators.pqVestingSpend),
      version: LANGUAGE_VERSION,
    };
    this.vestingAddress = serializePlutusScript(
      this.vestingScript,
      undefined,
      config.networkId,
    ).address;
  }

  private makeDraftBuilder(): TxBuilder {
    return new TxBuilder({
      network: this.network,
      provider: this.provider,
      evaluator: null,
    });
  }

  private makeNormalBuilder(): TxBuilder {
    return new TxBuilder({
      network: this.network,
      provider: this.provider,
    });
  }

  setSeedUtxo(seed: SeedUtxo): void {
    this.seedUtxo = seed;
  }

  getSeedUtxo(): SeedUtxo | undefined {
    return this.seedUtxo;
  }

  setPqRefUtxo(utxo: UTxO): void {
    this.pqRefUtxo = utxo;
  }

  getPqRefUtxo(): UTxO | undefined {
    return this.pqRefUtxo;
  }

  /**
   * Deploy `slh_dsa_wallet_v3` as an on-chain reference script (~16 ADA
   * refundable min-UTxO deposit). Optional: inline txs also fit under 16 KB,
   * while using a ref script trims ~3 KB per tx.
   */
  async deployPqReferenceScript(
    holderAddress?: string,
  ): Promise<{ txHex: string; txHash: string; refOutputIndex: number }> {
    const dest =
      holderAddress ?? (await this.everydayWallet.getChangeAddress());
    const builder = this.makeNormalBuilder();
    const built = await builder.build(
      [
        output({
          label: "pqRef",
          address: dest,
          value: { lovelace: 16_000_000n },
          scriptRef: this.pqScript,
        }),
      ],
      { payer: this.everydayWallet },
    );
    await built.sign();
    await built.submit();
    return { txHex: built.tx, txHash: built.txHash, refOutputIndex: 0 };
  }

  /** Derive the parameterized `pq_smart_wallet` script, policy ID, and address. */
  getProtectedWalletScripts(seedOverride?: SeedUtxo): {
    script: PlutusScript;
    policyId: string;
    address: string;
    nftUnit: string;
  } {
    const seed = seedOverride ?? this.seedUtxo;
    if (!seed) {
      throw new Error(
        "Protected wallet seed UTxO not set. Call createProtectedWallet() or pass seedUtxo.",
      );
    }
    const params = [
      mConStr0([seed.txHash, seed.outputIndex]),
      this.walletTokenNameHex,
      credentialToData({ kind: "script", hash: this.pqScriptHash }),
    ];
    const code = applyParamsToScript(
      this.validators.pqSmartWalletSpend,
      params,
      "Mesh",
    );
    const script: PlutusScript = { code, version: LANGUAGE_VERSION };
    const policyId = resolveScriptHash(code, LANGUAGE_VERSION);
    const address = serializePlutusScript(
      script,
      undefined,
      this.networkId,
    ).address;
    return {
      script,
      policyId,
      address,
      nftUnit: policyId + this.walletTokenNameHex,
    };
  }

  /** Return the Protected `pq_smart_wallet` Bech32 address. */
  protectedAddress(seedOverride?: SeedUtxo): string {
    return this.getProtectedWalletScripts(seedOverride).address;
  }

  private async getSlotTimingAndCostModelV3(builder: TxBuilder): Promise<{
    timing: SlotTiming;
    costModelV3: number[];
  }> {
    const snapshot = await builder.chain();
    const costModelV3 = snapshot.costModels[2];
    if (!costModelV3 || costModelV3.length === 0) {
      throw new Error("Chain snapshot did not return a Plutus V3 cost model");
    }
    const net = builder.network;
    return {
      timing: {
        zeroTime: net.slotConfig.zeroTime,
        zeroSlot: net.slotConfig.zeroSlot,
        slotLengthMs: net.slotConfig.slotLength,
      },
      costModelV3,
    };
  }

  /** Pass 1 only: build draft PQ tx with 7,856-byte zero placeholder to fix exact fee. */
  private async buildPqDraft(
    parts: PartEntry[],
    payer: TxWallet = this.everydayWallet,
  ): Promise<{
    draftTxHex: string;
    timing: SlotTiming;
    costModelV3: number[];
    feeLovelace: bigint;
    sizeBytes: number;
  }> {
    const builder = this.makeDraftBuilder();
    const { timing, costModelV3 } =
      await this.getSlotTimingAndCostModelV3(builder);
    const draft = await builder.build(parts, { payer });
    const { sizeBytes, feeLovelace } = inspectTxMetrics(draft.tx);
    return {
      draftTxHex: draft.tx,
      timing,
      costModelV3,
      feeLovelace,
      sizeBytes,
    };
  }

  /** Pass 2 only: sign finalized Pass 1 draft with SLH-DSA-SHA2-128s and patch script_data_hash. */
  private signPqDraft(
    draft: {
      draftTxHex: string;
      timing: SlotTiming;
      costModelV3: number[];
    },
    secretKeyOverrideHex?: string,
  ): BuiltPqTx {
    const patched = patchAndSignPqTx(
      draft.draftTxHex,
      secretKeyOverrideHex ?? this.pqKeyPair.secretKeyHex,
      draft.timing,
      draft.costModelV3,
    );
    const { sizeBytes, feeLovelace } = inspectTxMetrics(patched.txHex);
    return {
      ...patched,
      unsignedSizeBytes: sizeBytes,
      feeLovelace,
    };
  }

  /**
   * Build Pass 1 with dummy 7,856-byte PQ signature, then Pass 2: sign the
   * exact Plutus V3 TxInfo intent with SLH-DSA-SHA2-128s, patch the redeemer,
   * and recompute `script_data_hash`.
   */
  private async buildAndSignPq(
    parts: PartEntry[],
    payer: TxWallet = this.everydayWallet,
    secretKeyOverrideHex?: string,
  ): Promise<BuiltPqTx> {
    const draft = await this.buildPqDraft(parts, payer);
    return this.signPqDraft(draft, secretKeyOverrideHex);
  }

  /** Sign a PQ-authorized tx with the Everyday Ed25519 wallet (without submitting). */
  async signEveryday(
    pqTx: BuiltPqTx,
    wallet: TxWallet = this.everydayWallet,
  ): Promise<{ signedHex: string; sizeBytes: number; feeLovelace: bigint }> {
    if (!wallet.signTx) {
      throw new Error("Wallet does not implement signTx");
    }
    const signedHex = await wallet.signTx(pqTx.txHex, true);
    const { sizeBytes, feeLovelace } = inspectTxMetrics(signedHex);
    return { signedHex, sizeBytes, feeLovelace };
  }

  /** Sign a PQ-authorized tx with the Everyday Ed25519 wallet and submit it. */
  async signEverydayAndSubmit(
    pqTx: BuiltPqTx,
    wallet: TxWallet = this.everydayWallet,
  ): Promise<string> {
    const { signedHex } = await this.signEveryday(pqTx, wallet);
    if (wallet.submitTx) {
      return wallet.submitTx(signedHex);
    }
    return this.provider.submitTx(signedHex);
  }

  /** Withdraw-0 part invoking `slh_dsa_wallet_v3` with placeholder signature. */
  private pqWithdrawZeroPart(): PartEntry {
    const script = this.pqRefUtxo
      ? {
          reference: this.pqRefUtxo,
          scriptHash: this.pqScriptHash,
          version: LANGUAGE_VERSION,
        }
      : this.pqScript;
    return withdrawal.plutus({
      script,
      redeemer: {
        data: DUMMY_SLH_DSA_SIG_HEX,
        exUnits: PQ_VERIFY_EX_UNITS,
      },
      amount: 0n,
    });
  }

  // =========================================================================
  // Balance queries
  // =========================================================================

  async getEverydayBalance(): Promise<{
    address: string;
    lovelace: bigint;
    assets: Asset[];
    utxos: UTxO[];
  }> {
    const address = await this.everydayWallet.getChangeAddress();
    const utxos = await this.provider.fetchAddressUTxOs(address);
    const assets = utxos.reduce<Asset[]>(
      (acc, u) => mergeAssets(acc, u.output.amount),
      [],
    );
    return { address, lovelace: getLovelace(assets), assets, utxos };
  }

  async getProtectedBalance(): Promise<ProtectedBalanceSummary> {
    const { address, nftUnit } = this.getProtectedWalletScripts();
    const utxos = await this.provider.fetchAddressUTxOs(address);
    const walletUtxo =
      utxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit)) ?? null;
    const ordinaryUtxos = utxos.filter((u) => u !== walletUtxo);

    const walletLovelace = walletUtxo ? getLovelace(walletUtxo.output.amount) : 0n;
    const ordinaryLovelace = ordinaryUtxos.reduce(
      (acc, u) => acc + getLovelace(u.output.amount),
      0n,
    );
    const assets = utxos.reduce<Asset[]>(
      (acc, u) => mergeAssets(acc, u.output.amount),
      [],
    );

    return {
      walletAddress: address,
      walletUtxo,
      ordinaryUtxos,
      walletLovelace,
      ordinaryLovelace,
      totalLovelace: walletLovelace + ordinaryLovelace,
      assets,
    };
  }

  // =========================================================================
  // Setup: register PQ stake credential & mint Protected wallet
  // =========================================================================

  /**
   * Register the `slh_dsa_wallet_v3` script's stake credential on-chain
   * (Conway certificate 7, requires PQ script witness).
   * Everyday wallet pays the 2 ADA refundable deposit + tx fee.
   */
  async registerPqCredential(): Promise<BuiltPqTx> {
    const script = this.pqRefUtxo
      ? {
          reference: this.pqRefUtxo,
          scriptHash: this.pqScriptHash,
          version: LANGUAGE_VERSION,
        }
      : this.pqScript;
    return this.buildAndSignPq([
      certificate.stakeRegistration({
        stake: { type: "SCRIPT", value: this.pqScriptHash },
        witness: {
          plutus: script,
          redeemer: {
            data: DUMMY_SLH_DSA_SIG_HEX,
            exUnits: PQ_VERIFY_EX_UNITS,
          },
        },
      }),
    ]);
  }

  /**
   * Build the one-shot mint transaction for the Protected `pq_smart_wallet`
   * (assumes the PQ stake credential is already registered on-chain).
   */
  async buildMintProtectedWalletTx(
    initialLovelace: bigint = 5_000_000n,
  ): Promise<{
    tx: BuiltPqTx;
    seedUtxo: SeedUtxo;
    walletAddress: string;
    policyId: string;
  }> {
    const { utxos } = await this.makeDraftBuilder().readPayer(
      this.everydayWallet,
    );
    // Pick a plain UTxO (never the PQ reference script UTxO)
    const seedUtxoObj =
      utxos.find(
        (u) =>
          !this.pqRefUtxo ||
          u.txHash !== this.pqRefUtxo.input.txHash ||
          u.outputIndex !== this.pqRefUtxo.input.outputIndex,
      ) ?? utxos[0];
    if (!seedUtxoObj) {
      throw new Error(
        "No UTxOs available in Everyday wallet to seed Protected wallet",
      );
    }
    const seed: SeedUtxo = {
      txHash: seedUtxoObj.txHash,
      outputIndex: seedUtxoObj.outputIndex,
    };
    this.seedUtxo = seed;

    const { script, policyId, address, nftUnit } =
      this.getProtectedWalletScripts(seed);
    const emptyDatum = walletDatumToData({ spenders: [], depositors: [] });

    const tx = await this.buildAndSignPq([
      this.pqWithdrawZeroPart(),
      spend.pubKey({ utxo: seedUtxoObj }),
      mint.plutus({
        script,
        redeemer: {
          data: (t) => walletMintRedeemer(t.output(WALLET_OUTPUT)),
          exUnits: LIGHT_SCRIPT_EX_UNITS,
        },
        assets: { [this.walletTokenNameHex]: 1n },
      }),
      output({
        label: WALLET_OUTPUT,
        address,
        value: {
          lovelace: initialLovelace,
          [nftUnit]: 1n,
        },
        datum: { type: "inline", data: emptyDatum },
      }),
    ]);

    return { tx, seedUtxo: seed, walletAddress: address, policyId };
  }

  /**
   * Attempt to register the PQ stake credential AND mint the Protected wallet
   * in a SINGLE transaction (either Conway cert 7 or legacy cert 0).
   */
  async buildCreateProtectedWalletSingleTx(
    initialLovelace: bigint = 5_000_000n,
    certKind: "conway" | "legacy" = "legacy",
  ): Promise<{
    tx: BuiltPqTx;
    seedUtxo: SeedUtxo;
    walletAddress: string;
    policyId: string;
  }> {
    const { utxos } = await this.makeDraftBuilder().readPayer(
      this.everydayWallet,
    );
    const seedUtxoObj =
      utxos.find(
        (u) =>
          !this.pqRefUtxo ||
          u.txHash !== this.pqRefUtxo.input.txHash ||
          u.outputIndex !== this.pqRefUtxo.input.outputIndex,
      ) ?? utxos[0];
    if (!seedUtxoObj) {
      throw new Error(
        "No UTxOs available in Everyday wallet to seed Protected wallet",
      );
    }
    const seed: SeedUtxo = {
      txHash: seedUtxoObj.txHash,
      outputIndex: seedUtxoObj.outputIndex,
    };
    this.seedUtxo = seed;

    const { script, policyId, address, nftUnit } =
      this.getProtectedWalletScripts(seed);
    const emptyDatum = walletDatumToData({ spenders: [], depositors: [] });

    const certPart =
      certKind === "legacy"
        ? certificate.legacyStakeRegistration({
            stake: { type: "SCRIPT", value: this.pqScriptHash },
          })
        : certificate.stakeRegistration({
            stake: { type: "SCRIPT", value: this.pqScriptHash },
            witness: {
              plutus: this.pqRefUtxo
                ? {
                    reference: this.pqRefUtxo,
                    scriptHash: this.pqScriptHash,
                    version: LANGUAGE_VERSION,
                  }
                : this.pqScript,
              redeemer: {
                data: DUMMY_SLH_DSA_SIG_HEX,
                exUnits: PQ_VERIFY_EX_UNITS,
              },
            },
          });

    const tx = await this.buildAndSignPq([
      certPart,
      this.pqWithdrawZeroPart(),
      spend.pubKey({ utxo: seedUtxoObj }),
      mint.plutus({
        script,
        redeemer: {
          data: (t) => walletMintRedeemer(t.output(WALLET_OUTPUT)),
          exUnits: LIGHT_SCRIPT_EX_UNITS,
        },
        assets: { [this.walletTokenNameHex]: 1n },
      }),
      output({
        label: WALLET_OUTPUT,
        address,
        value: {
          lovelace: initialLovelace,
          [nftUnit]: 1n,
        },
        datum: { type: "inline", data: emptyDatum },
      }),
    ]);

    return { tx, seedUtxo: seed, walletAddress: address, policyId };
  }

  /**
   * Register the PQ stake credential and mint the Protected wallet.
   *
   * Uses two transactions because the Cardano Conway/PV 11 ledger rejects
   * registering and withdrawing from the same stake credential in a single
   * transaction (`ConwayWithdrawalsMissingAccounts` with legacy cert 0, and
   * `24,215 > 16,384` bytes with Conway cert 7):
   *  - Tx 1: Register PQ stake credential (`certificate.stakeRegistration`)
   *  - Tx 2: Mint `pq_smart_wallet` NFT (`withdrawal.plutus` + `mint.plutus`)
   */
  async createProtectedWallet(
    initialLovelace: bigint = 5_000_000n,
    waitConfirm?: (txHash: string, address: string) => Promise<void>,
  ): Promise<CreateProtectedWalletResult> {
    const everydayAddress = await this.everydayWallet.getChangeAddress();
    const confirm =
      waitConfirm ??
      (async (txHash: string, address: string) => {
        for (let i = 0; i < 60; i++) {
          const utxos = await this.provider.fetchAddressUTxOs(address);
          if (utxos.some((u) => u.input.txHash === txHash)) return;
          await new Promise((r) => setTimeout(r, 1000));
        }
        throw new Error(`Timed out waiting for tx ${txHash} at ${address}`);
      });

    const regTx = await this.registerPqCredential();
    const registerTxHash = await this.signEverydayAndSubmit(regTx);
    await confirm(registerTxHash, everydayAddress);

    const minted = await this.buildMintProtectedWalletTx(initialLovelace);
    const mintTxHash = await this.signEverydayAndSubmit(minted.tx);
    await confirm(mintTxHash, minted.walletAddress);

    return {
      mode: "two-tx",
      registerTxHash,
      mintTxHash,
      seedUtxo: minted.seedUtxo,
      walletAddress: minted.walletAddress,
      policyId: minted.policyId,
    };
  }

  // =========================================================================
  // Direct commands: moveToProtected, deposit, sendFromProtected, sweep, close
  // =========================================================================

  /**
   * Move funds from Everyday -> Protected via a normal Ed25519 payment to
   * `protectedAddress()` (no Plutus script execution; arrives as an ordinary
   * payment UTxO immediately spendable by `sendFromProtected`).
   */
  async moveToProtected(
    lovelace: bigint,
    extraAssets: Asset[] = [],
  ): Promise<{
    txHex: string;
    txHash: string;
    sizeBytes: number;
    feeLovelace: bigint;
  }> {
    const dest = this.protectedAddress();
    const paymentAssets = mergeAssets(
      [{ unit: "lovelace", quantity: lovelace.toString() }],
      extraAssets,
    );
    const builder = this.makeNormalBuilder();
    const built = await builder.build(
      [
        output({
          address: dest,
          value: assetsToValueMap(paymentAssets),
        }),
      ],
      { payer: this.everydayWallet },
    );
    await built.sign();
    await built.submit();
    const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
    return { txHex: built.tx, txHash: built.txHash, sizeBytes, feeLovelace };
  }

  /**
   * Deposit funds from Everyday directly into the Protected wallet NFT UTxO
   * (`Deposit` redeemer). No PQ signature needed when `depositors` is empty.
   */
  async depositToProtected(
    lovelace: bigint,
    extraAssets: Asset[] = [],
  ): Promise<{ txHex: string; txHash: string }> {
    const { script } = this.getProtectedWalletScripts();
    const { walletUtxo } = await this.getProtectedBalance();
    if (!walletUtxo) {
      throw new Error("Protected wallet UTxO not found on chain");
    }
    const depositAssets = mergeAssets(
      [{ unit: "lovelace", quantity: lovelace.toString() }],
      extraAssets,
    );
    const newValue = mergeAssets(walletUtxo.output.amount, depositAssets);
    const emptyDatum = walletDatumToData({ spenders: [], depositors: [] });

    const builder = this.makeNormalBuilder();
    const built = await builder.build(
      [
        spend.plutus({
          utxo: walletUtxo,
          script,
          redeemer: {
            data: (t) => walletDepositRedeemer(t.output(WALLET_OUTPUT)),
          },
        }),
        output({
          label: WALLET_OUTPUT,
          address: walletUtxo.output.address,
          value: assetsToValueMap(newValue),
          datum: { type: "inline", data: emptyDatum },
        }),
      ],
      { payer: this.everydayWallet },
    );
    await built.sign();
    await built.submit();
    return { txHex: built.tx, txHash: built.txHash };
  }

  /**
   * Plan the TxBuilder parts for spending from the Protected wallet to `to`.
   * Shared by both `sendFromProtected` and `prepareSendFromProtected`.
   */
  private async planSendFromProtected(
    to: string,
    lovelace: bigint,
    options: SendFromProtectedOptions = {},
  ): Promise<{
    parts: PartEntry[];
    spentUtxos: UTxO[];
    spentWalletNft: boolean;
  }> {
    const { script, address, nftUnit } = this.getProtectedWalletScripts();
    const { walletUtxo, ordinaryUtxos } = await this.getProtectedBalance();
    if (!walletUtxo) {
      throw new Error("Protected wallet NFT UTxO not found on chain");
    }

    const payoutAssets = mergeAssets(
      [{ unit: "lovelace", quantity: lovelace.toString() }],
      options.extraAssets ?? [],
    );
    const payoutNonLovelace = getNonLovelaceAssets(payoutAssets);

    let chosenOrdinary: UTxO[] = [];
    let includeWalletNft = false;

    if (options.selectedUtxos && options.selectedUtxos.length > 0) {
      for (const u of options.selectedUtxos) {
        if (u.output.amount.some((a) => a.unit === nftUnit)) {
          includeWalletNft = true;
        } else {
          chosenOrdinary.push(u);
        }
      }
    } else {
      const wantedUnits = new Set(payoutNonLovelace.map((a) => a.unit));
      const sortedOrd = [...ordinaryUtxos].sort((a, b) => {
        if (wantedUnits.size > 0) {
          const aHas = a.output.amount.some((x) => wantedUnits.has(x.unit))
            ? 0
            : 1;
          const bHas = b.output.amount.some((x) => wantedUnits.has(x.unit))
            ? 0
            : 1;
          if (aHas !== bHas) return aHas - bHas;
        }
        const diff = getLovelace(a.output.amount) - getLovelace(b.output.amount);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });

      let ordAccum: Asset[] = [];
      let ordCoversCleanly = false;
      for (const u of sortedOrd) {
        chosenOrdinary.push(u);
        ordAccum = mergeAssets(ordAccum, u.output.amount);
        let remaining: Asset[];
        try {
          remaining = subtractAssets(ordAccum, payoutAssets);
        } catch {
          continue;
        }
        const remLov = getLovelace(remaining);
        const remTokens = getNonLovelaceAssets(remaining);
        if (
          (remLov === 0n && remTokens.length === 0) ||
          remLov >= MIN_PLAIN_UTXO_LOVELACE
        ) {
          ordCoversCleanly = true;
          break;
        }
      }

      if (!ordCoversCleanly) {
        includeWalletNft = true;
        chosenOrdinary = [];
        const walletLov = getLovelace(walletUtxo.output.amount);
        let accumAssets: Asset[] = [...walletUtxo.output.amount];

        const fitsWithWallet = (assets: Asset[]): boolean => {
          let rem: Asset[];
          try {
            rem = subtractAssets(assets, payoutAssets);
          } catch {
            return false;
          }
          const remLov = getLovelace(rem);
          if (remLov < MIN_NFT_UTXO_LOVELACE) return false;
          const extraOrdTokens = getNonLovelaceAssets(rem).filter(
            (a) =>
              a.unit !== nftUnit &&
              !walletUtxo.output.amount.some(
                (wa) =>
                  wa.unit === a.unit && BigInt(wa.quantity) >= BigInt(a.quantity),
              ),
          );
          if (remLov <= walletLov && extraOrdTokens.length === 0) return true;
          return remLov >= MIN_NFT_UTXO_LOVELACE + MIN_PLAIN_UTXO_LOVELACE;
        };

        if (!fitsWithWallet(accumAssets)) {
          for (const u of sortedOrd) {
            chosenOrdinary.push(u);
            accumAssets = mergeAssets(accumAssets, u.output.amount);
            if (fitsWithWallet(accumAssets)) break;
          }
        }
      }
    }

    const spentUtxos: UTxO[] = includeWalletNft
      ? [walletUtxo, ...chosenOrdinary]
      : [...chosenOrdinary];

    if (spentUtxos.length === 0) {
      throw new Error("No UTxOs available in Protected wallet to spend");
    }

    const parts: PartEntry[] = [
      this.pqWithdrawZeroPart(),
      ...spentUtxos.map((utxo) => {
        const isNft = utxo.output.amount.some((a) => a.unit === nftUnit);
        return spend.plutus({
          utxo,
          script,
          redeemer: {
            data: walletSpendRedeemer(),
            exUnits: isNft ? LIGHT_SCRIPT_EX_UNITS : ORDINARY_SPEND_EX_UNITS,
          },
        });
      }),
      output({
        address: to,
        value: assetsToValueMap(payoutAssets),
        ...(options.outputDatum ? { datum: options.outputDatum } : {}),
      }),
    ];

    if (!includeWalletNft) {
      const totalOrd = chosenOrdinary.reduce<Asset[]>(
        (acc, u) => mergeAssets(acc, u.output.amount),
        [],
      );
      const changeAssets = subtractAssets(totalOrd, payoutAssets);
      const changeLov = getLovelace(changeAssets);
      if (changeLov > 0n || getNonLovelaceAssets(changeAssets).length > 0) {
        if (changeLov < MIN_PLAIN_UTXO_LOVELACE) {
          throw new Error(
            `Change at Protected address (${changeLov} lovelace) is below min-UTxO`,
          );
        }
        parts.push(
          output({
            address,
            value: assetsToValueMap(changeAssets),
          }),
        );
      }
    } else {
      const totalIn = spentUtxos.reduce<Asset[]>(
        (acc, u) => mergeAssets(acc, u.output.amount),
        [],
      );
      const remainingAll = subtractAssets(totalIn, payoutAssets);
      const remLov = getLovelace(remainingAll);
      if (remLov < MIN_NFT_UTXO_LOVELACE) {
        const keepAda = Number(MIN_NFT_UTXO_LOVELACE) / 1_000_000;
        const haveAda = Number(getLovelace(totalIn)) / 1_000_000;
        const maxAda = Math.max(0, haveAda - keepAda);
        throw new Error(
          `Protected must keep ${keepAda.toFixed(0)} ADA in the vault. You have ${haveAda.toFixed(6)} ADA, so at most ${maxAda.toFixed(6)} ADA can leave.`,
        );
      }

      const walletLov = getLovelace(walletUtxo.output.amount);
      const walletTokenMap = new Map<string, bigint>();
      for (const a of getNonLovelaceAssets(walletUtxo.output.amount)) {
        walletTokenMap.set(
          a.unit,
          (walletTokenMap.get(a.unit) ?? 0n) + BigInt(a.quantity),
        );
      }

      const nftContTokens: Asset[] = [];
      const plainChangeTokens: Asset[] = [];
      for (const a of getNonLovelaceAssets(remainingAll)) {
        const qty = BigInt(a.quantity);
        const cap = walletTokenMap.get(a.unit) ?? 0n;
        const toCont = qty <= cap ? qty : cap;
        const toPlain = qty - toCont;
        if (toCont > 0n) {
          nftContTokens.push({ unit: a.unit, quantity: toCont.toString() });
        }
        if (toPlain > 0n) {
          plainChangeTokens.push({ unit: a.unit, quantity: toPlain.toString() });
        }
      }

      const emptyDatum = walletDatumToData({ spenders: [], depositors: [] });
      const needPlainChange =
        remLov > walletLov || plainChangeTokens.length > 0;

      if (!needPlainChange) {
        const contAssets = mergeAssets(
          [{ unit: "lovelace", quantity: remLov.toString() }],
          nftContTokens,
        );
        parts.push(
          output({
            label: WALLET_OUTPUT,
            address,
            value: assetsToValueMap(contAssets),
            datum: { type: "inline", data: emptyDatum },
          }),
        );
      } else {
        const contLov =
          remLov - walletLov >= MIN_PLAIN_UTXO_LOVELACE
            ? walletLov
            : remLov - MIN_PLAIN_UTXO_LOVELACE;
        const plainLov = remLov - contLov;
        if (contLov < MIN_NFT_UTXO_LOVELACE || contLov > walletLov) {
          throw new Error(
            `Cannot split change cleanly between NFT continuation (${contLov}) and plain change (${plainLov})`,
          );
        }
        if (plainLov < MIN_PLAIN_UTXO_LOVELACE) {
          throw new Error(
            `Plain change at Protected address (${plainLov} lovelace) is below min-UTxO`,
          );
        }
        const contAssets = mergeAssets(
          [{ unit: "lovelace", quantity: contLov.toString() }],
          nftContTokens,
        );
        const plainAssets = mergeAssets(
          [{ unit: "lovelace", quantity: plainLov.toString() }],
          plainChangeTokens,
        );
        parts.push(
          output({
            label: WALLET_OUTPUT,
            address,
            value: assetsToValueMap(contAssets),
            datum: { type: "inline", data: emptyDatum },
          }),
          output({
            address,
            value: assetsToValueMap(plainAssets),
          }),
        );
      }
    }

    if (options.metadata674) {
      parts.push(metadata({ metadataLabel: 674, value: options.metadata674 }));
    }

    void payoutNonLovelace;
    return { parts, spentUtxos, spentWalletNft: includeWalletNft };
  }

  /**
   * Spend from Protected wallet UTxOs to `to`, authorized solely by
   * SLH-DSA-SHA2-128s withdraw-0.
   */
  async sendFromProtected(
    to: string,
    lovelace: bigint,
    options: SendFromProtectedOptions = {},
  ): Promise<SendFromProtectedResult> {
    const { parts, spentUtxos, spentWalletNft } =
      await this.planSendFromProtected(to, lovelace, options);
    const pqTx = await this.buildAndSignPq(
      parts,
      this.everydayWallet,
      options.overridePqSecretKeyHex,
    );
    return {
      ...pqTx,
      spentUtxos,
      spentWalletNft,
    };
  }

  // =========================================================================
  // Two-phase UI builders (prepare exact fee -> confirm -> sign & submit)
  // =========================================================================

  /** Prepare an unsigned Everyday transfer (ADA or native token + min ADA) with exact fee. */
  async prepareSendFromEveryday(
    to: string,
    lovelace: bigint,
    actionLabel: string = "Send",
    extraAssets: Asset[] = [],
    metadata674?: { msg: string[] },
  ): Promise<PreparedTransfer> {
    const paymentAssets = mergeAssets(
      [{ unit: "lovelace", quantity: lovelace.toString() }],
      extraAssets,
    );
    const builder = this.makeNormalBuilder();
    const parts: PartEntry[] = [
      output({
        address: to,
        value: assetsToValueMap(paymentAssets),
      }),
    ];
    if (metadata674) {
      parts.push(metadata({ metadataLabel: 674, value: metadata674 }));
    }
    const built = await builder.build(parts, { payer: this.everydayWallet });
    const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
    return {
      kind: "everyday",
      balanceLabel: "Spending",
      actionLabel,
      recipient: to,
      amountLovelace: lovelace,
      extraAssets: extraAssets.length > 0 ? extraAssets : undefined,
      feeLovelace,
      sizeBytes,
      signAndSubmit: async (onProgress) => {
        onProgress?.("Signing with Everyday Ed25519 key...");
        await new Promise((r) => setTimeout(r, 20));
        await built.sign();
        onProgress?.("Submitting transaction to Cardano Preprod...");
        await built.submit();
        return { txHash: built.txHash, feeLovelace, sizeBytes };
      },
    };
  }

  /** Prepare "Move to Protected" (normal Ed25519 payment Everyday -> Protected). */
  async prepareMoveToProtected(
    lovelace: bigint,
    extraAssets: Asset[] = [],
  ): Promise<PreparedTransfer> {
    return this.prepareSendFromEveryday(
      this.protectedAddress(),
      lovelace,
      "Move to Protected",
      extraAssets,
    );
  }

  /**
   * Prepare a Protected spend (Pass 1 only) so the UI can display exact
   * recipient, amount, and network fee BEFORE SLH-DSA-SHA2-128s signing.
   */
  async prepareSendFromProtected(
    to: string,
    lovelace: bigint,
    actionLabel: string = "Send",
    options: SendFromProtectedOptions = {},
  ): Promise<PreparedTransfer> {
    const { parts, spentUtxos, spentWalletNft } =
      await this.planSendFromProtected(to, lovelace, options);
    const draft = await this.buildPqDraft(parts, this.everydayWallet);
    return {
      kind: "protected",
      balanceLabel: "Protected",
      actionLabel,
      recipient: to,
      amountLovelace: lovelace,
      extraAssets:
        options.extraAssets && options.extraAssets.length > 0
          ? options.extraAssets
          : undefined,
      feeLovelace: draft.feeLovelace,
      sizeBytes: draft.sizeBytes,
      spentUtxoCount: spentUtxos.length,
      spentWalletNft,
      signAndSubmit: async (onProgress) => {
        onProgress?.(
          "Computing intent digest & signing with SLH-DSA-SHA2-128s (7,856 bytes)...",
        );
        // Yield so React paints the signing progress state before synchronous PQ signing.
        await new Promise((r) => setTimeout(r, 30));
        const pqTx = this.signPqDraft(draft, options.overridePqSecretKeyHex);
        onProgress?.("Signing Everyday fee witness...");
        const { signedHex, sizeBytes, feeLovelace } =
          await this.signEveryday(pqTx);
        onProgress?.("Submitting transaction to Cardano Preprod...");
        const txHash = this.everydayWallet.submitTx
          ? await this.everydayWallet.submitTx(signedHex)
          : await this.provider.submitTx(signedHex);
        return { txHash, feeLovelace, sizeBytes };
      },
    };
  }

  /** Prepare "Move to Everyday" (PQ-signed spend Protected -> Everyday). */
  async prepareMoveToEveryday(
    lovelace: bigint,
    extraAssets: Asset[] = [],
  ): Promise<PreparedTransfer> {
    const everydayAddress = await this.everydayWallet.getChangeAddress();
    return this.prepareSendFromProtected(
      everydayAddress,
      lovelace,
      "Move to Everyday",
      extraAssets.length > 0 ? { extraAssets } : {},
    );
  }

  /**
   * Prepare the one-time "Set up Protected" flow (2 transactions on Cardano
   * PV 11: Tx 1 registers PQ stake credential; Tx 2 mints wallet NFT),
   * computing the EXACT network fees and refundable deposits upfront before
   * any signature.
   */
  async prepareSetupProtected(
    initialProtectedLovelace: bigint = 3_000_000n,
    options: {
      alreadyRegistered?: boolean;
      waitConfirm?: (txHash: string, address: string) => Promise<void>;
    } = {},
  ): Promise<PreparedProtectedSetup> {
    const alreadyRegistered = options.alreadyRegistered ?? false;
    const everydayAddress = await this.everydayWallet.getChangeAddress();

    // 1. Draft Tx 1 (stake registration) for exact fee & keyDeposit
    let registerFeeLovelace = 0n;
    let stakeDepositLovelace = 0n;
    let regDraft: {
      draftTxHex: string;
      timing: SlotTiming;
      costModelV3: number[];
      feeLovelace: bigint;
      sizeBytes: number;
    } | null = null;

    if (!alreadyRegistered) {
      const regBuilder = this.makeDraftBuilder();
      const snapshot = await regBuilder.chain();
      stakeDepositLovelace = BigInt(
        snapshot.params.keyDeposit ?? 2_000_000,
      );
      const pqScriptSource = this.pqRefUtxo
        ? {
            reference: this.pqRefUtxo,
            scriptHash: this.pqScriptHash,
            version: LANGUAGE_VERSION,
          }
        : this.pqScript;
      regDraft = await this.buildPqDraft([
        certificate.stakeRegistration({
          stake: { type: "SCRIPT", value: this.pqScriptHash },
          witness: {
            plutus: pqScriptSource,
            redeemer: {
              data: DUMMY_SLH_DSA_SIG_HEX,
              exUnits: PQ_VERIFY_EX_UNITS,
            },
          },
        }),
      ]);
      registerFeeLovelace = regDraft.feeLovelace;
    }

    // 2. Draft Tx 2 (mint wallet NFT) for exact fee preview
    const { utxos } = await this.makeDraftBuilder().readPayer(
      this.everydayWallet,
    );
    const previewSeedObj =
      utxos.find(
        (u) =>
          !this.pqRefUtxo ||
          u.txHash !== this.pqRefUtxo.input.txHash ||
          u.outputIndex !== this.pqRefUtxo.input.outputIndex,
      ) ?? utxos[0];
    if (!previewSeedObj) {
      throw new Error(
        "No UTxOs available in Everyday wallet. Fund Everyday on Cardano Preprod first.",
      );
    }
    const previewSeed: SeedUtxo = {
      txHash: previewSeedObj.txHash,
      outputIndex: previewSeedObj.outputIndex,
    };
    const {
      script: previewScript,
      address: previewAddress,
      nftUnit: previewNftUnit,
    } = this.getProtectedWalletScripts(previewSeed);
    const emptyDatum = walletDatumToData({ spenders: [], depositors: [] });
    const mintDraftPreview = await this.buildPqDraft([
      this.pqWithdrawZeroPart(),
      spend.pubKey({ utxo: previewSeedObj }),
      mint.plutus({
        script: previewScript,
        redeemer: {
          data: (t) => walletMintRedeemer(t.output(WALLET_OUTPUT)),
          exUnits: LIGHT_SCRIPT_EX_UNITS,
        },
        assets: { [this.walletTokenNameHex]: 1n },
      }),
      output({
        label: WALLET_OUTPUT,
        address: previewAddress,
        value: {
          lovelace: initialProtectedLovelace,
          [previewNftUnit]: 1n,
        },
        datum: { type: "inline", data: emptyDatum },
      }),
    ]);

    const mintFeeLovelace = mintDraftPreview.feeLovelace;
    const totalNetworkFeesLovelace = registerFeeLovelace + mintFeeLovelace;
    const totalDepositsLovelace =
      stakeDepositLovelace + initialProtectedLovelace;
    const totalRequiredEverydayLovelace =
      totalNetworkFeesLovelace + totalDepositsLovelace;

    const confirm =
      options.waitConfirm ??
      (async (txHash: string, address: string) => {
        for (let i = 0; i < 120; i++) {
          const cur = await this.provider.fetchAddressUTxOs(address);
          if (cur.some((u) => u.input.txHash === txHash)) return;
          await new Promise((r) => setTimeout(r, 2000));
        }
        throw new Error(`Timed out waiting for tx ${txHash} to confirm on chain`);
      });

    return {
      alreadyRegistered,
      stakeDepositLovelace,
      registerFeeLovelace,
      mintFeeLovelace,
      initialProtectedLovelace,
      totalNetworkFeesLovelace,
      totalDepositsLovelace,
      totalRequiredEverydayLovelace,
      execute: async (onProgress) => {
        let registerTxHash: string | undefined;
        if (!alreadyRegistered && regDraft) {
          onProgress?.(
            "Step 1/2: Signing PQ credential registration with SLH-DSA-SHA2-128s...",
          );
          await new Promise((r) => setTimeout(r, 30));
          const regSigned = this.signPqDraft(regDraft);
          onProgress?.(
            "Step 1/2: Submitting PQ credential registration to Cardano Preprod...",
          );
          registerTxHash = await this.signEverydayAndSubmit(regSigned);
          onProgress?.(
            `Step 1/2: Waiting for registration tx ${registerTxHash.slice(0, 10)}... to confirm on Preprod...`,
          );
          await confirm(registerTxHash, everydayAddress);
        }

        onProgress?.(
          alreadyRegistered
            ? "Building Protected wallet mint transaction..."
            : "Step 2/2: Building Protected wallet mint transaction with confirmed UTxOs...",
        );
        await new Promise((r) => setTimeout(r, 30));
        const minted = await this.buildMintProtectedWalletTx(
          initialProtectedLovelace,
        );
        onProgress?.(
          alreadyRegistered
            ? "Submitting Protected wallet mint transaction to Cardano Preprod..."
            : "Step 2/2: Submitting Protected wallet mint transaction to Cardano Preprod...",
        );
        const mintTxHash = await this.signEverydayAndSubmit(minted.tx);
        onProgress?.(
          alreadyRegistered
            ? `Waiting for mint tx ${mintTxHash.slice(0, 10)}... to confirm on Preprod...`
            : `Step 2/2: Waiting for mint tx ${mintTxHash.slice(0, 10)}... to confirm on Preprod...`,
        );
        await confirm(mintTxHash, minted.walletAddress);

        return {
          mode: "two-tx",
          registerTxHash,
          mintTxHash,
          seedUtxo: minted.seedUtxo,
          walletAddress: minted.walletAddress,
          policyId: minted.policyId,
        };
      },
    };
  }

  /**
   * Auto-discover whether this PQ credential is already registered and whether
   * a `pq_smart_wallet` NFT was already minted for it on-chain (using a
   * Blockfrost-compatible `get(path)` provider). Zero backend / zero secrets.
   */
  async discoverProtectedWalletOnChain(
    blockfrostGet: (path: string) => Promise<unknown>,
  ): Promise<DiscoveredProtectedWallet> {
    const rewardAddr = serializeRewardAddress(
      this.pqScriptHash,
      true,
      this.networkId,
    );

    let isRegistered = false;
    try {
      const acct = (await blockfrostGet(`accounts/${rewardAddr}`)) as {
        active?: boolean;
        stake_address?: string;
      };
      if (acct && (acct.active === true || typeof acct.stake_address === "string")) {
        isRegistered = true;
      }
    } catch {
      isRegistered = false;
    }

    // Check script redeemers for any past withdraw-0 mint of `pq_smart_wallet`
    try {
      const redeemers = (await blockfrostGet(
        `scripts/${this.pqScriptHash}/redeemers`,
      )) as Array<{ tx_hash: string; purpose: string }>;
      if (Array.isArray(redeemers)) {
        if (redeemers.some((r) => r.purpose === "cert")) {
          isRegistered = true;
        }
        const rewardTxs = redeemers.filter((r) => r.purpose === "reward");
        for (const r of rewardTxs) {
          try {
            const txUtxos = (await blockfrostGet(
              `txs/${r.tx_hash}/utxos`,
            )) as {
              inputs: Array<{ tx_hash: string; output_index: number }>;
              outputs: Array<{
                address: string;
                amount: Array<{ unit: string; quantity: string }>;
              }>;
            };
            const outUnits = new Set<string>();
            for (const o of txUtxos.outputs ?? []) {
              for (const a of o.amount ?? []) {
                if (a.unit !== "lovelace" && a.unit.endsWith(this.walletTokenNameHex)) {
                  outUnits.add(a.unit);
                }
              }
            }
            if (outUnits.size === 0) continue;
            for (const inp of txUtxos.inputs ?? []) {
              const candidateSeed: SeedUtxo = {
                txHash: inp.tx_hash,
                outputIndex: inp.output_index,
              };
              const derived = this.getProtectedWalletScripts(candidateSeed);
              if (outUnits.has(derived.nftUnit)) {
                this.seedUtxo = candidateSeed;
                return {
                  isRegistered: true,
                  seedUtxo: candidateSeed,
                  walletAddress: derived.address,
                  policyId: derived.policyId,
                };
              }
            }
          } catch {
            // Continue scanning other reward transactions
          }
        }
      }
    } catch {
      // Script has not been used on-chain yet (404 from Blockfrost)
    }

    return {
      isRegistered,
      seedUtxo: null,
      walletAddress: null,
      policyId: null,
    };
  }

  /**
   * Spend ordinary payment UTxOs sent to the Protected wallet's address
   * (UTxOs WITHOUT the wallet NFT) and forward them to `recipientAddress`
   * (or back into Everyday). Authorized by SLH-DSA-SHA2-128s withdraw-0.
   */
  async spendOrdinaryPayments(
    ordinaryUtxos: UTxO[],
    recipientAddress: string,
  ): Promise<BuiltPqTx> {
    if (ordinaryUtxos.length === 0) {
      throw new Error("No ordinary payment UTxOs provided");
    }
    const { script } = this.getProtectedWalletScripts();
    const totalAssets = ordinaryUtxos.reduce<Asset[]>(
      (acc, u) => mergeAssets(acc, u.output.amount),
      [],
    );

    return this.buildAndSignPq([
      this.pqWithdrawZeroPart(),
      ...ordinaryUtxos.map((utxo) =>
        spend.plutus({
          utxo,
          script,
          redeemer: {
            data: walletSpendRedeemer(),
            exUnits: ORDINARY_SPEND_EX_UNITS,
          },
        }),
      ),
      output({
        address: recipientAddress,
        value: assetsToValueMap(totalAssets),
      }),
    ]);
  }

  /** Close the Protected wallet: burn the wallet NFT and release all funds to `recipientAddress`. */
  async closeProtectedWallet(recipientAddress: string): Promise<BuiltPqTx> {
    const { script, nftUnit } = this.getProtectedWalletScripts();
    const { walletUtxo } = await this.getProtectedBalance();
    if (!walletUtxo) {
      throw new Error("Protected wallet UTxO not found on chain");
    }
    const remaining = subtractAssets(walletUtxo.output.amount, [
      { unit: nftUnit, quantity: "1" },
    ]);

    return this.buildAndSignPq([
      this.pqWithdrawZeroPart(),
      spend.plutus({
        utxo: walletUtxo,
        script,
        redeemer: {
          data: walletCloseRedeemer(),
          exUnits: LIGHT_SCRIPT_EX_UNITS,
        },
      }),
      mint.plutus({
        script,
        redeemer: {
          data: walletBurnRedeemer(),
          exUnits: LIGHT_SCRIPT_EX_UNITS,
        },
        assets: { [this.walletTokenNameHex]: -1n },
      }),
      output({
        address: recipientAddress,
        value: assetsToValueMap(remaining),
      }),
    ]);
  }

  // =========================================================================
  // Swap Intents (on-chain order contract filled by a solver)
  // =========================================================================

  /**
   * Create a swap order from either:
   * - `from: "everyday"` — normal Ed25519 payment locking `offeredLovelace` at
   *   `swap_order` with `owner = VerificationKey(everydayVkh)`.
   * - `from: "protected"` — calls `sendFromProtected` with the inline
   *   `OrderDatum` (`owner = Script(pqScriptHash)`).
   */
  async createOrder(params: {
    from: "everyday" | "protected";
    offeredLovelace: bigint;
    wantedPolicy: string;
    wantedNameHex: string;
    minAmount: bigint;
    deadlineMs: number;
    recipientAddress?: string;
  }): Promise<{
    txHex: string;
    txHash: string;
    datum: SwapOrderDatum;
    feeLovelace: bigint;
    sizeBytes: number;
  }> {
    if (params.offeredLovelace < 2_000_000n) {
      throw new Error("Offered amount must be at least 2 ADA (min-UTxO).");
    }
    if (params.minAmount <= 0n) {
      throw new Error("Minimum received amount must be > 0.");
    }
    if (params.deadlineMs <= Date.now()) {
      throw new Error("Order deadline must be in the future.");
    }

    const everydayAddr = await this.everydayWallet.getChangeAddress();
    const owner =
      params.from === "protected"
        ? ({ kind: "script", hash: this.pqScriptHash } as const)
        : ({ kind: "key", hash: resolvePaymentKeyHash(everydayAddr) } as const);
    const recipientAddress =
      params.recipientAddress ??
      (params.from === "protected" ? this.protectedAddress() : everydayAddr);

    const datum: SwapOrderDatum = {
      owner,
      recipientAddress,
      offeredLovelace: params.offeredLovelace,
      wantedPolicy: params.wantedPolicy,
      wantedNameHex: params.wantedNameHex,
      minAmount: params.minAmount,
      deadline: params.deadlineMs,
    };
    const inlineDatum = {
      type: "inline" as const,
      data: encodeSwapOrderDatum(datum),
    };

    if (params.from === "everyday") {
      const builder = this.makeNormalBuilder();
      const built = await builder.build(
        [
          output({
            address: this.swapOrderAddress,
            value: { lovelace: params.offeredLovelace },
            datum: inlineDatum,
          }),
        ],
        { payer: this.everydayWallet },
      );
      await built.sign();
      await built.submit();
      const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
      return {
        txHex: built.tx,
        txHash: built.txHash,
        datum,
        feeLovelace,
        sizeBytes,
      };
    }

    // Protected: uses sendFromProtected with the inline OrderDatum
    const pqTx = await this.sendFromProtected(
      this.swapOrderAddress,
      params.offeredLovelace,
      { outputDatum: inlineDatum },
    );
    const txHash = await this.signEverydayAndSubmit(pqTx);
    return {
      txHex: pqTx.txHex,
      txHash,
      datum,
      feeLovelace: pqTx.feeLovelace,
      sizeBytes: pqTx.unsignedSizeBytes,
    };
  }

  /** Two-phase UI preparation for creating a swap order (shows exact fee before signing). */
  async prepareCreateOrder(params: {
    from: "everyday" | "protected";
    offeredLovelace: bigint;
    wantedPolicy: string;
    wantedNameHex: string;
    minAmount: bigint;
    deadlineMs: number;
    recipientAddress?: string;
  }): Promise<{ prepared: PreparedTransfer; datum: SwapOrderDatum }> {
    if (params.offeredLovelace < 2_000_000n) {
      throw new Error("Offered amount must be at least 2 ADA (min-UTxO).");
    }
    if (params.minAmount <= 0n) {
      throw new Error("Minimum received amount must be > 0.");
    }
    if (params.deadlineMs <= Date.now()) {
      throw new Error("Order deadline must be in the future.");
    }

    const everydayAddr = await this.everydayWallet.getChangeAddress();
    const owner =
      params.from === "protected"
        ? ({ kind: "script", hash: this.pqScriptHash } as const)
        : ({ kind: "key", hash: resolvePaymentKeyHash(everydayAddr) } as const);
    const recipientAddress =
      params.recipientAddress ??
      (params.from === "protected" ? this.protectedAddress() : everydayAddr);

    const datum: SwapOrderDatum = {
      owner,
      recipientAddress,
      offeredLovelace: params.offeredLovelace,
      wantedPolicy: params.wantedPolicy,
      wantedNameHex: params.wantedNameHex,
      minAmount: params.minAmount,
      deadline: params.deadlineMs,
    };
    const inlineDatum = {
      type: "inline" as const,
      data: encodeSwapOrderDatum(datum),
    };

    if (params.from === "everyday") {
      const builder = this.makeNormalBuilder();
      const built = await builder.build(
        [
          output({
            address: this.swapOrderAddress,
            value: { lovelace: params.offeredLovelace },
            datum: inlineDatum,
          }),
        ],
        { payer: this.everydayWallet },
      );
      const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
      return {
        datum,
        prepared: {
          kind: "everyday",
          balanceLabel: "Spending",
          actionLabel: "Create Swap Order",
          recipient: this.swapOrderAddress,
          amountLovelace: params.offeredLovelace,
          feeLovelace,
          sizeBytes,
          signAndSubmit: async (onProgress) => {
            onProgress?.("Signing swap order with Everyday Ed25519 key...");
            await new Promise((r) => setTimeout(r, 20));
            await built.sign();
            onProgress?.("Submitting swap order to Cardano Preprod...");
            await built.submit();
            return { txHash: built.txHash, feeLovelace, sizeBytes };
          },
        },
      };
    }

    const prepared = await this.prepareSendFromProtected(
      this.swapOrderAddress,
      params.offeredLovelace,
      "Create Swap Order",
      { outputDatum: inlineDatum },
    );
    return { datum, prepared };
  }

  /**
   * Fetch all currently open swap order UTxOs at `this.swapOrderAddress` and
   * decode their inline `OrderDatum`.
   */
  async listOpenSwapOrders(): Promise<SwapOrderUtxo[]> {
    let utxos: UTxO[];
    try {
      utxos = await this.provider.fetchAddressUTxOs(this.swapOrderAddress);
    } catch {
      return [];
    }
    const out: SwapOrderUtxo[] = [];
    for (const utxo of utxos) {
      if (!utxo.output.plutusData) continue;
      const datum = decodeSwapOrderDatum(
        utxo.output.plutusData,
        this.networkId,
      );
      if (datum) out.push({ utxo, datum });
    }
    return out;
  }

  /**
   * Solver fills an open `swap_order` UTxO: pays `minAmount` of
   * `(wantedPolicy, wantedNameHex)` to `datum.recipientAddress` tagged with
   * `InlineDatum(own_ref)` (anti-double-satisfaction) before `datum.deadline`.
   */
  async fillSwapOrder(
    order: SwapOrderUtxo,
    solverWallet: TxWallet,
    options: {
      overrideRecipient?: string;
      overrideAmount?: bigint;
      overrideAssetUnit?: string;
      overrideValidUntil?: number;
      omitDatumTag?: boolean;
      extraOrders?: SwapOrderUtxo[];
    } = {},
  ): Promise<{ txHex: string; txHash: string; sizeBytes: number; feeLovelace: bigint }> {
    const { utxo, datum } = order;
    const defaultUnit =
      datum.wantedPolicy === ""
        ? "lovelace"
        : datum.wantedPolicy + datum.wantedNameHex;
    const payUnit = options.overrideAssetUnit ?? defaultUnit;
    const payAmount = options.overrideAmount ?? datum.minAmount;
    const payoutAssets: Asset[] =
      payUnit === "lovelace"
        ? [{ unit: "lovelace", quantity: payAmount.toString() }]
        : [
            { unit: "lovelace", quantity: "2000000" },
            { unit: payUnit, quantity: payAmount.toString() },
          ];

    // Tag payout output with InlineDatum(own_ref) to prevent double satisfaction
    const ownRefDatum = mConStr0([utxo.input.txHash, utxo.input.outputIndex]);
    const ordersToSpend = [order, ...(options.extraOrders ?? [])];

    const parts: PartEntry[] = [
      ...ordersToSpend.map((o) =>
        spend.plutus({
          utxo: o.utxo,
          script: this.swapOrderScript,
          redeemer: { data: mConStr0([]) }, // Fill
        }),
      ),
      output({
        address: options.overrideRecipient ?? datum.recipientAddress,
        value: assetsToValueMap(payoutAssets),
        ...(options.omitDatumTag
          ? {}
          : { datum: { type: "inline", data: ownRefDatum } }),
      }),
    ];

    const validUntil = options.overrideValidUntil ?? datum.deadline - 1000;
    if (validUntil > 0) {
      parts.push(validity({ until: validUntil }));
    }

    const builder = this.makeNormalBuilder();
    const built = await builder.build(parts, { payer: solverWallet });
    await built.sign();
    await built.submit();
    const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
    return { txHex: built.tx, txHash: built.txHash, sizeBytes, feeLovelace };
  }

  /**
   * Cancel an open `swap_order` UTxO for BOTH owner types:
   * - `owner.kind === "key"` (Everyday): signed by Everyday Ed25519 key (or `overrideSignerWallet` for attack tests).
   * - `owner.kind === "script"` (Protected PQ): signed by SLH-DSA-SHA2-128s withdraw-0.
   */
  async cancelOrder(
    order: SwapOrderUtxo,
    options: {
      recipientAddress?: string;
      overrideSignerWallet?: TxWallet;
      overridePqSecretKeyHex?: string;
      omitPqWithdraw?: boolean;
    } = {},
  ): Promise<{ txHex: string; txHash: string; feeLovelace: bigint; sizeBytes: number }> {
    const dest = options.recipientAddress ?? order.datum.recipientAddress;

    if (order.datum.owner.kind === "key" || options.omitPqWithdraw) {
      const signerWallet = options.overrideSignerWallet ?? this.everydayWallet;
      const signerAddr = await signerWallet.getChangeAddress();
      const signerHash = resolvePaymentKeyHash(signerAddr);
      const builder = this.makeNormalBuilder();
      const built = await builder.build(
        [
          guard.pubKey({ keyHash: signerHash }),
          spend.plutus({
            utxo: order.utxo,
            script: this.swapOrderScript,
            redeemer: { data: mConStr1([]) }, // Cancel
          }),
          output({
            address: dest,
            value: assetsToValueMap(order.utxo.output.amount),
          }),
        ],
        { payer: signerWallet },
      );
      await built.sign();
      await built.submit();
      const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
      return { txHex: built.tx, txHash: built.txHash, feeLovelace, sizeBytes };
    }

    const pqTx = await this.buildAndSignPq(
      [
        this.pqWithdrawZeroPart(),
        spend.plutus({
          utxo: order.utxo,
          script: this.swapOrderScript,
          redeemer: {
            data: mConStr1([]), // Cancel
            exUnits: LIGHT_SCRIPT_EX_UNITS,
          },
        }),
        output({
          address: dest,
          value: assetsToValueMap(order.utxo.output.amount),
        }),
      ],
      this.everydayWallet,
      options.overridePqSecretKeyHex,
    );
    const txHash = await this.signEverydayAndSubmit(pqTx);
    return {
      txHex: pqTx.txHex,
      txHash,
      feeLovelace: pqTx.feeLovelace,
      sizeBytes: pqTx.unsignedSizeBytes,
    };
  }

  /** Two-phase UI preparation for cancelling an open swap order (both owner types). */
  async prepareCancelOrder(
    order: SwapOrderUtxo,
    recipientAddress?: string,
  ): Promise<PreparedTransfer> {
    const dest = recipientAddress ?? order.datum.recipientAddress;
    const amountLovelace = getLovelace(order.utxo.output.amount);

    if (order.datum.owner.kind === "key") {
      const builder = this.makeNormalBuilder();
      const built = await builder.build(
        [
          guard.pubKey({ keyHash: order.datum.owner.hash }),
          spend.plutus({
            utxo: order.utxo,
            script: this.swapOrderScript,
            redeemer: { data: mConStr1([]) }, // Cancel
          }),
          output({
            address: dest,
            value: assetsToValueMap(order.utxo.output.amount),
          }),
        ],
        { payer: this.everydayWallet },
      );
      const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
      return {
        kind: "everyday",
        balanceLabel: "Spending",
        actionLabel: "Cancel Swap Order",
        recipient: dest,
        amountLovelace,
        feeLovelace,
        sizeBytes,
        signAndSubmit: async (onProgress) => {
          onProgress?.("Signing cancellation with Everyday Ed25519 key...");
          await new Promise((r) => setTimeout(r, 20));
          await built.sign();
          onProgress?.("Submitting cancellation to Cardano Preprod...");
          await built.submit();
          return { txHash: built.txHash, feeLovelace, sizeBytes };
        },
      };
    }

    const draft = await this.buildPqDraft(
      [
        this.pqWithdrawZeroPart(),
        spend.plutus({
          utxo: order.utxo,
          script: this.swapOrderScript,
          redeemer: {
            data: mConStr1([]), // Cancel
            exUnits: LIGHT_SCRIPT_EX_UNITS,
          },
        }),
        output({
          address: dest,
          value: assetsToValueMap(order.utxo.output.amount),
        }),
      ],
      this.everydayWallet,
    );

    return {
      kind: "protected",
      balanceLabel: "Protected",
      actionLabel: "Cancel Swap Order",
      recipient: dest,
      amountLovelace,
      feeLovelace: draft.feeLovelace,
      sizeBytes: draft.sizeBytes,
      signAndSubmit: async (onProgress) => {
        onProgress?.(
          "Computing intent digest & signing cancellation with SLH-DSA-SHA2-128s...",
        );
        await new Promise((r) => setTimeout(r, 30));
        const pqTx = this.signPqDraft(draft);
        onProgress?.("Signing Everyday fee witness...");
        const { signedHex, sizeBytes, feeLovelace } =
          await this.signEveryday(pqTx);
        onProgress?.("Submitting cancellation to Cardano Preprod...");
        const txHash = await this.provider.submitTx(signedHex);
        return { txHash, feeLovelace, sizeBytes };
      },
    };
  }

  // =========================================================================
  // Optional Linear Vesting (ContractsLibrary linear_vesting with PQ beneficiary)
  // =========================================================================

  /**
   * Lock ADA in `pq_vesting` with `beneficiary = Script(pqScriptHash)` and
   * `locker = Everyday wallet key`.
   */
  async createPqVesting(params: {
    amountLovelace: bigint;
    lockerVkh: string;
    startTimeMs: number;
    endTimeMs: number;
    recoveryTimeMs: number;
  }): Promise<{ txHex: string; txHash: string }> {
    const vestingDatum = mConStr0([
      credentialToData({ kind: "script", hash: this.pqScriptHash }),
      credentialToData({ kind: "key", hash: params.lockerVkh }),
      [mConStr0(["", "", params.amountLovelace])],
      params.startTimeMs,
      params.endTimeMs,
      params.recoveryTimeMs,
    ]);

    const builder = this.makeNormalBuilder();
    const built = await builder.build(
      [
        output({
          address: this.vestingAddress,
          value: { lovelace: params.amountLovelace },
          datum: { type: "inline", data: vestingDatum },
        }),
      ],
      { payer: this.everydayWallet },
    );
    await built.sign();
    await built.submit();
    return { txHex: built.tx, txHash: built.txHash };
  }

  /** Script hash of the `pq_vesting` (`linear_vesting`) validator. */
  get vestingScriptHash(): string {
    return resolveScriptHash(this.vestingScript.code, LANGUAGE_VERSION);
  }

  /**
   * Build and strictly validate a `VestingDatum` BEFORE locking funds on-chain.
   * Rejects `start >= end`, `end >= recovery`, or non-positive amounts so a
   * malformed datum can never permanently lock funds.
   */
  async buildStreamDatum(opts: CreateStreamOptions): Promise<{
    datum: VestingDatum;
    lockLovelace: bigint;
    extraAssets: Asset[];
  }> {
    let beneficiary: LibCredential;
    if (opts.beneficiary.kind === "protected") {
      beneficiary = { kind: "script", hash: this.pqScriptHash };
    } else if (opts.beneficiary.kind === "pq") {
      beneficiary = { kind: "script", hash: opts.beneficiary.scriptHash };
    } else {
      const addr = opts.beneficiary.address.trim();
      const pkh = resolvePaymentKeyHash(addr);
      if (pkh) {
        beneficiary = { kind: "key", hash: pkh };
      } else {
        throw new Error(
          `Could not resolve payment key hash from beneficiary address "${addr}". For a PQ beneficiary, pass { kind: "pq", scriptHash } or { kind: "protected" }.`,
        );
      }
    }

    const everydayAddr = await this.everydayWallet.getChangeAddress();
    const locker: LibCredential =
      opts.from === "protected"
        ? { kind: "script", hash: this.pqScriptHash }
        : { kind: "key", hash: resolvePaymentKeyHash(everydayAddr) };

    const rawBundle: VestedAsset[] = [];
    const extraAssets: Asset[] = [];

    if (opts.totalLovelace < 0n) {
      throw new Error("Invalid stream amount: totalLovelace cannot be negative.");
    }
    if (opts.totalLovelace > 0n) {
      rawBundle.push({ policyId: "", assetName: "", total: opts.totalLovelace });
    }
    if (opts.token) {
      if (opts.token.total <= 0n) {
        throw new Error(
          `Invalid stream token amount: total must be strictly positive (got ${opts.token.total}).`,
        );
      }
      rawBundle.push({
        policyId: opts.token.policyId,
        assetName: opts.token.assetNameHex,
        total: opts.token.total,
      });
      extraAssets.push({
        unit: opts.token.policyId + opts.token.assetNameHex,
        quantity: opts.token.total.toString(),
      });
    }

    const recoveryTime =
      opts.recoveryTimeMs ?? opts.endTimeMs + DEFAULT_RECOVERY_GRACE_MS;

    const datum: VestingDatum = {
      beneficiary,
      locker,
      vesting: sortVestingBundle(rawBundle),
      startTime: opts.startTimeMs,
      endTime: opts.endTimeMs,
      recoveryTime,
    };

    // CRITICAL: Validate BEFORE locking (bad datum can permanently lock funds!)
    validateStreamDatum(datum);

    const lockLovelace =
      opts.totalLovelace >= VESTING_MIN_UTXO_LOVELACE
        ? opts.totalLovelace
        : VESTING_MIN_UTXO_LOVELACE;

    return { datum, lockLovelace, extraAssets };
  }

  /** Fetch all open linear vesting stream UTxOs at `vestingAddress`. */
  async listStreams(): Promise<VestingStreamUtxo[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.vestingAddress);
    const streams: VestingStreamUtxo[] = [];
    for (const utxo of utxos) {
      if (!utxo.output.plutusData) continue;
      const datum = decodeVestingDatum(utxo.output.plutusData);
      if (datum) {
        streams.push({ utxo, datum });
      }
    }
    return streams;
  }

  /**
   * Prepare a linear vesting stream (Everyday or Protected via `sendFromProtected`
   * with inline `VestingDatum`) for UI Confirmation Card display before signing.
   */
  async prepareCreateStream(opts: CreateStreamOptions): Promise<{
    prepared: PreparedTransfer;
    datum: VestingDatum;
  }> {
    const { datum, lockLovelace, extraAssets } =
      await this.buildStreamDatum(opts);
    const datumData = vestingDatumToData(datum);

    if (opts.from === "protected") {
      const prepared = await this.prepareSendFromProtected(
        this.vestingAddress,
        lockLovelace,
        "Create Stream",
        {
          extraAssets: extraAssets.length > 0 ? extraAssets : undefined,
          outputDatum: { type: "inline", data: datumData },
        },
      );
      return { prepared, datum };
    }

    // Everyday: normal Ed25519 payment to vestingAddress with inline VestingDatum
    const lockAssets = mergeAssets(
      [{ unit: "lovelace", quantity: lockLovelace.toString() }],
      extraAssets,
    );
    const builder = this.makeNormalBuilder();
    const built = await builder.build(
      [
        output({
          address: this.vestingAddress,
          value: assetsToValueMap(lockAssets),
          datum: { type: "inline", data: datumData },
        }),
      ],
      { payer: this.everydayWallet },
    );
    const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
    const prepared: PreparedTransfer = {
      kind: "everyday",
      balanceLabel: "Spending",
      actionLabel: "Create Stream",
      recipient: this.vestingAddress,
      amountLovelace: lockLovelace,
      extraAssets: extraAssets.length > 0 ? extraAssets : undefined,
      feeLovelace,
      sizeBytes,
      signAndSubmit: async (onProgress) => {
        onProgress?.("Signing Create Stream with Everyday key...");
        await new Promise((r) => setTimeout(r, 20));
        await built.sign();
        onProgress?.("Submitting stream transaction...");
        await built.submit();
        return { txHash: built.txHash, feeLovelace, sizeBytes };
      },
    };
    return { prepared, datum };
  }

  /** Create and submit a linear vesting stream (Everyday or Protected). */
  async createStream(opts: CreateStreamOptions): Promise<{
    txHash: string;
    sizeBytes: number;
    feeLovelace: bigint;
    datum: VestingDatum;
  }> {
    const { prepared, datum } = await this.prepareCreateStream(opts);
    const res = await prepared.signAndSubmit();
    return { ...res, datum };
  }

  /** Build TxBuilder parts for claiming unlocked funds from a stream. */
  private planClaimStream(
    stream: VestingStreamUtxo,
    validFromMs: number,
    options: {
      recipientAddress?: string;
      overrideRemainderLovelace?: bigint;
      skipBeneficiaryAuth?: boolean;
    } = {},
  ): {
    parts: PartEntry[];
    isPqBeneficiary: boolean;
    claimedLovelace: bigint;
  } {
    const { utxo, datum } = stream;
    const isPqBeneficiary = datum.beneficiary.kind === "script";
    const remainder = requiredRemainder(datum, validFromMs);

    const parts: PartEntry[] = [
      validity({ from: validFromMs }),
      spend.plutus({
        utxo,
        script: this.vestingScript,
        redeemer: {
          data: claimRedeemer(),
          exUnits: isPqBeneficiary ? LIGHT_SCRIPT_EX_UNITS : undefined,
        },
      }),
    ];

    if (!options.skipBeneficiaryAuth) {
      if (isPqBeneficiary) {
        parts.push(this.pqWithdrawZeroPart());
      } else {
        parts.push(guard.pubKey({ keyHash: datum.beneficiary.hash }));
      }
    }

    // Build continuing output if not yet fully vested
    let contLovelace = 0n;
    const contTokens: Asset[] = [];
    if (remainder.length > 0) {
      for (const r of remainder) {
        if (r.policyId === "") {
          contLovelace =
            r.total < VESTING_MIN_UTXO_LOVELACE
              ? VESTING_MIN_UTXO_LOVELACE
              : r.total;
        } else if (r.total > 0n) {
          contTokens.push({
            unit: r.policyId + r.assetName,
            quantity: r.total.toString(),
          });
        }
      }
      if (contLovelace === 0n) contLovelace = VESTING_MIN_UTXO_LOVELACE;
      if (options.overrideRemainderLovelace !== undefined) {
        contLovelace = options.overrideRemainderLovelace;
      }

      const contAssets = mergeAssets(
        [{ unit: "lovelace", quantity: contLovelace.toString() }],
        contTokens,
      );
      parts.push(
        output({
          address: utxo.output.address,
          value: assetsToValueMap(contAssets),
          datum: { type: "inline", data: vestingDatumToData(datum) },
        }),
      );
    }

    const inputLov = getLovelace(utxo.output.amount);
    const claimedLovelace =
      inputLov > contLovelace ? inputLov - contLovelace : 0n;

    // For Protected PQ beneficiary, route claimed funds explicitly to Protected address
    if (options.recipientAddress && claimedLovelace >= 1_500_000n) {
      const claimedTokens: Asset[] = [];
      for (const a of getNonLovelaceAssets(utxo.output.amount)) {
        const contQty = BigInt(
          contTokens.find((c) => c.unit === a.unit)?.quantity ?? "0",
        );
        const diff = BigInt(a.quantity) - contQty;
        if (diff > 0n) {
          claimedTokens.push({ unit: a.unit, quantity: diff.toString() });
        }
      }
      const payout = mergeAssets(
        [{ unit: "lovelace", quantity: claimedLovelace.toString() }],
        claimedTokens,
      );
      parts.push(
        output({
          address: options.recipientAddress,
          value: assetsToValueMap(payout),
        }),
      );
    }

    return { parts, isPqBeneficiary, claimedLovelace };
  }

  /**
   * Prepare a stream claim for UI Confirmation Card display before signing.
   * Supports both Everyday key beneficiaries and Protected PQ beneficiaries
   * (claiming through SLH-DSA-SHA2-128s withdraw-0).
   */
  async prepareClaimStream(
    stream: VestingStreamUtxo,
    options: {
      validFromMs?: number;
      beneficiaryWallet?: TxWallet;
      recipientAddress?: string;
      overrideRemainderLovelace?: bigint;
      skipBeneficiaryAuth?: boolean;
    } = {},
  ): Promise<PreparedTransfer> {
    const validFromMs = options.validFromMs ?? Date.now();
    const payer = options.beneficiaryWallet ?? this.everydayWallet;
    const isPq = stream.datum.beneficiary.kind === "script";
    const recipient =
      options.recipientAddress ??
      (isPq && this.seedUtxo
        ? this.protectedAddress()
        : await payer.getChangeAddress());

    const { parts, isPqBeneficiary, claimedLovelace } = this.planClaimStream(
      stream,
      validFromMs,
      {
        recipientAddress: isPq ? recipient : undefined,
        overrideRemainderLovelace: options.overrideRemainderLovelace,
        skipBeneficiaryAuth: options.skipBeneficiaryAuth,
      },
    );

    if (isPqBeneficiary) {
      const draft = await this.buildPqDraft(parts, payer);
      return {
        kind: "protected",
        balanceLabel: "Protected",
        actionLabel: "Claim Stream",
        recipient,
        amountLovelace: claimedLovelace,
        feeLovelace: draft.feeLovelace,
        sizeBytes: draft.sizeBytes,
        signAndSubmit: async (onProgress) => {
          onProgress?.(
            "Signing Claim Stream with SLH-DSA-SHA2-128s withdraw-0...",
          );
          await new Promise((r) => setTimeout(r, 30));
          const pqTx = this.signPqDraft(draft);
          onProgress?.("Signing Everyday fee witness...");
          const { signedHex, sizeBytes, feeLovelace } = await this.signEveryday(
            pqTx,
            payer,
          );
          onProgress?.("Submitting Claim Stream transaction...");
          const txHash = payer.submitTx
            ? await payer.submitTx(signedHex)
            : await this.provider.submitTx(signedHex);
          return { txHash, feeLovelace, sizeBytes };
        },
      };
    }

    const builder = this.makeNormalBuilder();
    const built = await builder.build(parts, { payer });
    const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
    return {
      kind: "everyday",
      balanceLabel: "Spending",
      actionLabel: "Claim Stream",
      recipient,
      amountLovelace: claimedLovelace,
      feeLovelace,
      sizeBytes,
      signAndSubmit: async (onProgress) => {
        onProgress?.("Signing Claim Stream with beneficiary key...");
        await new Promise((r) => setTimeout(r, 20));
        await built.sign();
        onProgress?.("Submitting Claim Stream transaction...");
        await built.submit();
        return { txHash: built.txHash, feeLovelace, sizeBytes };
      },
    };
  }

  /** Claim unlocked funds from a linear vesting stream (Everyday or Protected beneficiary). */
  async claimStream(
    stream: VestingStreamUtxo,
    options: {
      validFromMs?: number;
      beneficiaryWallet?: TxWallet;
      recipientAddress?: string;
      overrideRemainderLovelace?: bigint;
      skipBeneficiaryAuth?: boolean;
    } = {},
  ): Promise<{ txHash: string; sizeBytes: number; feeLovelace: bigint }> {
    const prepared = await this.prepareClaimStream(stream, options);
    return prepared.signAndSubmit();
  }

  /**
   * Prepare a stream reclaim (`Cancel` redeemer, after `recoveryTime`) by the
   * locker (Everyday key or Protected PQ script credential).
   */
  async prepareReclaimStream(
    stream: VestingStreamUtxo,
    options: { validFromMs?: number; lockerWallet?: TxWallet } = {},
  ): Promise<PreparedTransfer> {
    const validFromMs = options.validFromMs ?? Date.now();
    if (validFromMs <= stream.datum.recoveryTime) {
      throw new Error(
        `Cannot reclaim before recoveryTime (${new Date(stream.datum.recoveryTime).toISOString()}).`,
      );
    }
    const payer = options.lockerWallet ?? this.everydayWallet;
    const isPqLocker = stream.datum.locker.kind === "script";
    const recipient =
      isPqLocker && this.seedUtxo
        ? this.protectedAddress()
        : await payer.getChangeAddress();
    const inputLov = getLovelace(stream.utxo.output.amount);

    const parts: PartEntry[] = [
      validity({ from: validFromMs }),
      spend.plutus({
        utxo: stream.utxo,
        script: this.vestingScript,
        redeemer: {
          data: cancelRedeemer(),
          exUnits: isPqLocker ? LIGHT_SCRIPT_EX_UNITS : undefined,
        },
      }),
    ];

    if (isPqLocker) {
      parts.push(this.pqWithdrawZeroPart());
      parts.push(
        output({
          address: recipient,
          value: assetsToValueMap(stream.utxo.output.amount),
        }),
      );
      const draft = await this.buildPqDraft(parts, payer);
      return {
        kind: "protected",
        balanceLabel: "Protected",
        actionLabel: "Reclaim Stream",
        recipient,
        amountLovelace: inputLov,
        feeLovelace: draft.feeLovelace,
        sizeBytes: draft.sizeBytes,
        signAndSubmit: async (onProgress) => {
          onProgress?.("Signing Reclaim Stream with SLH-DSA-SHA2-128s...");
          await new Promise((r) => setTimeout(r, 30));
          const pqTx = this.signPqDraft(draft);
          onProgress?.("Signing Everyday fee witness...");
          const { signedHex, sizeBytes, feeLovelace } = await this.signEveryday(
            pqTx,
            payer,
          );
          onProgress?.("Submitting Reclaim Stream transaction...");
          const txHash = payer.submitTx
            ? await payer.submitTx(signedHex)
            : await this.provider.submitTx(signedHex);
          return { txHash, feeLovelace, sizeBytes };
        },
      };
    }

    parts.push(guard.pubKey({ keyHash: stream.datum.locker.hash }));
    const builder = this.makeNormalBuilder();
    const built = await builder.build(parts, { payer });
    const { sizeBytes, feeLovelace } = inspectTxMetrics(built.tx);
    return {
      kind: "everyday",
      balanceLabel: "Spending",
      actionLabel: "Reclaim Stream",
      recipient,
      amountLovelace: inputLov,
      feeLovelace,
      sizeBytes,
      signAndSubmit: async (onProgress) => {
        onProgress?.("Signing Reclaim Stream with locker key...");
        await new Promise((r) => setTimeout(r, 20));
        await built.sign();
        onProgress?.("Submitting Reclaim Stream transaction...");
        await built.submit();
        return { txHash: built.txHash, feeLovelace, sizeBytes };
      },
    };
  }

  /** Reclaim remaining stream funds after `recoveryTime` (`Cancel` redeemer). */
  async reclaimStream(
    stream: VestingStreamUtxo,
    options: { validFromMs?: number; lockerWallet?: TxWallet } = {},
  ): Promise<{ txHash: string; sizeBytes: number; feeLovelace: bigint }> {
    const prepared = await this.prepareReclaimStream(stream, options);
    return prepared.signAndSubmit();
  }

  /**
   * PQ beneficiary claims fully vested funds (after `endTimeMs`) from `pq_vesting`
   * using SLH-DSA-SHA2-128s withdraw-0.
   */
  async claimFullPqVesting(
    vestingUtxo: UTxO,
    recipientAddress: string,
    validFromMs: number,
  ): Promise<BuiltPqTx> {
    return this.buildAndSignPq([
      this.pqWithdrawZeroPart(),
      validity({ from: validFromMs }),
      spend.plutus({
        utxo: vestingUtxo,
        script: this.vestingScript,
        redeemer: {
          data: mConStr0([]), // Claim
          exUnits: LIGHT_SCRIPT_EX_UNITS,
        },
      }),
      output({
        address: recipientAddress,
        value: assetsToValueMap(vestingUtxo.output.amount),
      }),
    ]);
  }
}

export type StreamBeneficiaryInput =
  | { kind: "address"; address: string }
  | { kind: "pq"; scriptHash: string }
  | { kind: "protected" };

export interface CreateStreamOptions {
  /** Source balance: Everyday (normal Ed25519) or Protected (`sendFromProtected` + inline datum). */
  from: "everyday" | "protected";
  /** Beneficiary: any Cardano address, an explicit PQ script hash, or `"protected"` (this wallet's PQ credential). */
  beneficiary: StreamBeneficiaryInput;
  /** Total ADA to vest (in lovelace). For token-only streams, set to 0n (min-ADA floor 2 ADA is carried automatically). */
  totalLovelace: bigint;
  /** Optional native token to vest alongside or instead of ADA. */
  token?: { policyId: string; assetNameHex: string; total: bigint };
  /** Vesting start time (POSIX ms). */
  startTimeMs: number;
  /** Vesting end time (POSIX ms). Must be strictly greater than `startTimeMs`. */
  endTimeMs: number;
  /** Recovery time (POSIX ms) after which locker can reclaim. Must be strictly greater than `endTimeMs`. Defaults to `endTimeMs + 30 days`. */
  recoveryTimeMs?: number;
}

export interface VestingStreamUtxo {
  utxo: UTxO;
  datum: VestingDatum;
}

export const DEFAULT_RECOVERY_GRACE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const VESTING_MIN_UTXO_LOVELACE = 2_000_000n;

/**
 * Strictly validate stream parameters BEFORE locking funds on-chain.
 * A malformed schedule (`start >= end` or `end >= recovery`) or non-positive
 * amount can permanently lock funds in `linear_vesting`, so we reject early.
 */
export function validateStreamDatum(datum: VestingDatum): void {
  const { startTime, endTime, recoveryTime, vesting } = datum;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    !Number.isSafeInteger(recoveryTime)
  ) {
    throw new Error(
      "Invalid stream schedule: startTime, endTime, and recoveryTime must be finite integer POSIX timestamps (ms).",
    );
  }
  if (startTime <= 0) {
    throw new Error("Invalid stream schedule: startTime must be positive.");
  }
  if (!(startTime < endTime)) {
    throw new Error(
      `Invalid stream schedule: startTime (${startTime}) must be strictly less than endTime (${endTime}).`,
    );
  }
  if (!(endTime < recoveryTime)) {
    throw new Error(
      `Invalid stream schedule: endTime (${endTime}) must be strictly less than recoveryTime (${recoveryTime}).`,
    );
  }
  if (!Array.isArray(vesting) || vesting.length === 0) {
    throw new Error(
      "Invalid stream bundle: at least one vested asset with a positive amount is required.",
    );
  }
  for (const asset of vesting) {
    if (asset.total <= 0n) {
      throw new Error(
        `Invalid stream amount: total must be strictly positive (got ${asset.total}).`,
      );
    }
  }
  assertValidBundle(vesting);
}

/** Compute currently claimable ADA and token quantities for a stream at `nowMs`. */
export function computeStreamClaimable(
  stream: VestingStreamUtxo,
  nowMs: number,
): {
  claimableLovelace: bigint;
  claimableTokens: Array<{ policyId: string; assetNameHex: string; amount: bigint }>;
  isFullyVested: boolean;
} {
  const { datum, utxo } = stream;
  const isFullyVested = nowMs >= datum.endTime;
  const rem = requiredRemainder(datum, nowMs);
  const remByUnit = new Map<string, bigint>();
  for (const r of rem) {
    const unit = r.policyId === "" ? "lovelace" : r.policyId + r.assetName;
    remByUnit.set(unit, r.total);
  }

  let claimableLovelace = 0n;
  const claimableTokens: Array<{
    policyId: string;
    assetNameHex: string;
    amount: bigint;
  }> = [];

  for (const asset of datum.vesting) {
    const unit =
      asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName;
    const onChainQty = BigInt(
      utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0",
    );
    const req = remByUnit.get(unit) ?? 0n;
    if (unit === "lovelace") {
      // Continuing output must still keep at least VESTING_MIN_UTXO_LOVELACE if not fully vested
      const effectiveReq = isFullyVested
        ? 0n
        : req < VESTING_MIN_UTXO_LOVELACE
          ? VESTING_MIN_UTXO_LOVELACE
          : req;
      claimableLovelace =
        onChainQty > effectiveReq ? onChainQty - effectiveReq : 0n;
    } else {
      const claimable = onChainQty > req ? onChainQty - req : 0n;
      claimableTokens.push({
        policyId: asset.policyId,
        assetNameHex: asset.assetName,
        amount: claimable,
      });
    }
  }

  return { claimableLovelace, claimableTokens, isFullyVested };
}

/** Decode an inline CBOR `VestingDatum` hex string into a typed `VestingDatum`. */
export function decodeVestingDatum(datumCborHex: string): VestingDatum | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = deserializeDatum(datumCborHex) as any;
    if (!d || Number(d.constructor) !== 0 || !Array.isArray(d.fields) || d.fields.length !== 6) {
      return null;
    }
    const [benField, lockerField, vestingField, startField, endField, recField] =
      d.fields;

    const parseCred = (c: any): LibCredential | null => {
      if (!c || !Array.isArray(c.fields) || c.fields.length !== 1) return null;
      const hash = String(c.fields[0]?.bytes ?? "");
      if (!hash) return null;
      if (Number(c.constructor) === 0) return { kind: "key", hash };
      if (Number(c.constructor) === 1) return { kind: "script", hash };
      return null;
    };

    const beneficiary = parseCred(benField);
    const locker = parseCred(lockerField);
    if (!beneficiary || !locker) return null;

    const listItems = Array.isArray(vestingField?.list) ? vestingField.list : [];
    const vesting: VestedAsset[] = [];
    for (const item of listItems) {
      if (!item || Number(item.constructor) !== 0 || !Array.isArray(item.fields) || item.fields.length !== 3) {
        return null;
      }
      vesting.push({
        policyId: String(item.fields[0]?.bytes ?? ""),
        assetName: String(item.fields[1]?.bytes ?? ""),
        total: BigInt(item.fields[2]?.int ?? 0),
      });
    }

    return {
      beneficiary,
      locker,
      vesting,
      startTime: Number(startField?.int ?? 0),
      endTime: Number(endField?.int ?? 0),
      recoveryTime: Number(recField?.int ?? 0),
    };
  } catch {
    return null;
  }
}

export { vestedQuantity, requiredRemainder, vestingDatumToData };

/** Encode a 7-field `SwapOrderDatum` to Mesh Plutus Data matching `swap_order.ak`. */
export function encodeSwapOrderDatum(datum: SwapOrderDatum): Data {
  return mConStr0([
    credentialToData(datum.owner),
    addressToData(datum.recipientAddress),
    datum.offeredLovelace,
    datum.wantedPolicy,
    datum.wantedNameHex,
    datum.minAmount,
    datum.deadline,
  ]);
}

/** Decode an inline CBOR `OrderDatum` hex string into a typed `SwapOrderDatum`. */
export function decodeSwapOrderDatum(
  datumCborHex: string,
  networkId: 0 | 1 = 0,
): SwapOrderDatum | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = deserializeDatum(datumCborHex) as any;
    if (
      !d ||
      Number(d.constructor) !== 0 ||
      !Array.isArray(d.fields) ||
      d.fields.length !== 7
    ) {
      return null;
    }
    const [
      ownerField,
      recipientField,
      offeredField,
      wantedPolicyField,
      wantedNameField,
      minAmountField,
      deadlineField,
    ] = d.fields;

    const ownerKind = Number(ownerField?.constructor) === 1 ? "script" : "key";
    const ownerHash = ownerField?.fields?.[0]?.bytes;
    if (typeof ownerHash !== "string" || ownerHash.length !== 56) {
      return null;
    }

    const recipientAddress = serializeAddressObj(recipientField, networkId);
    const offeredLovelace = BigInt(offeredField?.int ?? 0);
    const wantedPolicy = String(wantedPolicyField?.bytes ?? "");
    const wantedNameHex = String(wantedNameField?.bytes ?? "");
    const minAmount = BigInt(minAmountField?.int ?? 0);
    const deadline = Number(deadlineField?.int ?? 0);

    return {
      owner: { kind: ownerKind, hash: ownerHash },
      recipientAddress,
      offeredLovelace,
      wantedPolicy,
      wantedNameHex,
      minAmount,
      deadline,
    };
  } catch {
    return null;
  }
}
