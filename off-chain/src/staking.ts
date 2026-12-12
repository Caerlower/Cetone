import {
  core,
  deserializePoolId,
  EmbeddedWallet,
  type IFetcher,
  type ISubmitter,
  MeshTxBuilder,
  type MeshWallet,
} from "@meshsdk/core";

export interface PreprodStakePool {
  poolId: string;
  ticker: string;
  name: string;
}

/** Curated active Cardano Preprod stake pools (verified live on Blockfrost Preprod). */
export const PREPROD_STAKE_POOLS: PreprodStakePool[] = [
  {
    poolId: "pool1wn6a6f23ctq06udwhw27ravdpd6zcr7jlut3yez0wzdackz3222",
    ticker: "ANGEL",
    name: "ANGEL stake pool",
  },
  {
    poolId: "pool1vvkurfxhajtj4f7x8wjkeet7rg8amz34duy5nux76per5sn3npx",
    ticker: "CAN1",
    name: "CanadaStakes",
  },
  {
    poolId: "pool1p9ldx03yshlzj4dlhlaxd59nukysjd3mldc8cuv5ae897q7ky2z",
    ticker: "SION",
    name: "SION stake pool",
  },
  {
    poolId: "pool1mp96jpc2dtaruz0cazmljh03dev0969c4rq3wr6hnc4rjdxn8aw",
    ticker: "PANL",
    name: "PANL Stake Pool (Pre-Production)",
  },
  {
    poolId: "pool1vntql3yhyzzm3p846mds33nmuzz30jrn56fvjdd3hhu9u5n9d4d",
    ticker: "INTRT",
    name: "intertree Flight",
  },
];

export const STAKE_KEY_DEPOSIT_LOVELACE = 2_000_000n;
const POOL_ID_RE = /^pool1[0-9a-z]{50,60}$/;

export interface EverydayStakeInfo {
  rewardAddress: string;
  registered: boolean;
  poolId: string | null;
  withdrawableLovelace: bigint;
  controlledAmountLovelace: bigint;
}

export interface PreparedEverydayStakeAction {
  kind: "delegate" | "withdraw";
  actionLabel: string;
  rewardAddress: string;
  poolId?: string;
  withdrawableLovelace?: bigint;
  depositLovelace: bigint;
  feeLovelace: bigint;
  sizeBytes: number;
  signAndSubmit: (
    onProgress?: (step: string) => void,
  ) => Promise<{ txHash: string; feeLovelace: bigint; sizeBytes: number }>;
}

/**
 * Resolve either a Bech32 `pool1...` ID or a known Preprod pool ticker (e.g. `ANGEL`)
 * into a validated Bech32 pool ID.
 */
export function resolvePreprodPoolInput(input: string): string {
  const trimmed = input.trim();
  if (POOL_ID_RE.test(trimmed)) {
    // Also verify Bech32 checksum via MeshJS deserializePoolId
    deserializePoolId(trimmed);
    return trimmed;
  }
  const upper = trimmed.toUpperCase();
  const match = PREPROD_STAKE_POOLS.find((p) => p.ticker.toUpperCase() === upper);
  if (match) return match.poolId;
  throw new Error(
    `Invalid pool "${input}". Provide a Bech32 pool ID (pool1...) or a Preprod ticker (${PREPROD_STAKE_POOLS.map((p) => p.ticker).join(", ")}).`,
  );
}

/**
 * Query Blockfrost for the Everyday account's current stake registration,
 * pool delegation, and withdrawable rewards.
 */
export async function getEverydayStakeInfo(
  blockfrostProjectId: string,
  rewardAddress: string,
  network: "preprod" | "mainnet" = "preprod",
): Promise<EverydayStakeInfo> {
  const base =
    network === "mainnet"
      ? "https://cardano-mainnet.blockfrost.io/api/v0"
      : "https://cardano-preprod.blockfrost.io/api/v0";

  const resp = await fetch(`${base}/accounts/${rewardAddress}`, {
    headers: { project_id: blockfrostProjectId },
  });

  if (resp.status === 404) {
    return {
      rewardAddress,
      registered: false,
      poolId: null,
      withdrawableLovelace: 0n,
      controlledAmountLovelace: 0n,
    };
  }
  if (!resp.ok) {
    throw new Error(`Blockfrost stake account lookup failed (${resp.status}).`);
  }

  const data = (await resp.json()) as {
    active?: boolean;
    pool_id?: string | null;
    withdrawable_amount?: string;
    controlled_amount?: string;
  };

  return {
    rewardAddress,
    registered: Boolean(data.active),
    poolId: data.pool_id ?? null,
    withdrawableLovelace: BigInt(data.withdrawable_amount ?? "0"),
    controlledAmountLovelace: BigInt(data.controlled_amount ?? "0"),
  };
}

function inspectUnsignedTx(txHex: string): {
  sizeBytes: number;
  feeLovelace: bigint;
} {
  const tx = core.Transaction.fromCbor(core.TxCBOR(txHex));
  return {
    sizeBytes: txHex.length / 2,
    feeLovelace: tx.body().fee(),
  };
}

/**
 * MeshWallet.signTx in MeshJS v2 only attaches the payment VKey witness.
 * Staking certificates (delegation) and reward withdrawals also require the
 * Everyday stake VKey witness, so attach both via EmbeddedWallet.
 */
async function signEverydayWithPaymentAndStake(
  everydayWallet: MeshWallet,
  unsignedHex: string,
): Promise<string> {
  const embedded = (
    everydayWallet as unknown as {
      _wallet?: EmbeddedWallet;
      _accountIndex?: number;
      _keyIndex?: number;
    }
  )._wallet;
  if (!embedded) {
    return everydayWallet.signTx(unsignedHex, false);
  }
  const accountIndex =
    (everydayWallet as unknown as { _accountIndex?: number })._accountIndex ?? 0;
  const keyIndex =
    (everydayWallet as unknown as { _keyIndex?: number })._keyIndex ?? 0;
  const paymentWit = embedded.signTx(
    unsignedHex,
    accountIndex,
    keyIndex,
    "payment",
  );
  const stakeWit = embedded.signTx(
    unsignedHex,
    accountIndex,
    keyIndex,
    "stake",
  );
  return EmbeddedWallet.addWitnessSets(unsignedHex, [paymentWit, stakeWit]);
}

/**
 * Prepare an Everyday-only stake delegation transaction (registering the Everyday
 * stake credential in the same tx if not already registered).
 * Never touches the Protected wallet.
 */
export async function prepareDelegateEveryday(
  everydayWallet: MeshWallet,
  provider: IFetcher & ISubmitter,
  poolInput: string,
  alreadyRegistered: boolean,
): Promise<PreparedEverydayStakeAction> {
  const poolId = resolvePreprodPoolInput(poolInput);
  const poolHash = deserializePoolId(poolId);

  await everydayWallet.init();
  const rewardAddresses = await everydayWallet.getRewardAddresses();
  const rewardAddress = rewardAddresses[0];
  if (!rewardAddress) {
    throw new Error("Everyday wallet has no stake reward address.");
  }
  const changeAddress = await everydayWallet.getChangeAddress();
  const utxos = await everydayWallet.getUtxos();
  if (utxos.length === 0) {
    throw new Error("Everyday balance has no UTxOs to pay staking deposit and fee.");
  }

  const txBuilder = new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
  });

  if (!alreadyRegistered) {
    txBuilder.registerStakeCertificate(rewardAddress);
  }
  txBuilder
    .delegateStakeCertificate(rewardAddress, poolHash)
    .selectUtxosFrom(utxos)
    .changeAddress(changeAddress);

  const unsignedHex = await txBuilder.complete();
  const { sizeBytes, feeLovelace } = inspectUnsignedTx(unsignedHex);
  const depositLovelace = alreadyRegistered ? 0n : STAKE_KEY_DEPOSIT_LOVELACE;

  return {
    kind: "delegate",
    actionLabel: alreadyRegistered
      ? `Delegate Everyday to ${poolId.slice(0, 14)}...`
      : `Register & Delegate Everyday to ${poolId.slice(0, 14)}...`,
    rewardAddress,
    poolId,
    depositLovelace,
    feeLovelace,
    sizeBytes,
    signAndSubmit: async (onProgress) => {
      onProgress?.("Signing Everyday delegation with payment + stake Ed25519 keys...");
      await new Promise((r) => setTimeout(r, 20));
      const signedHex = await signEverydayWithPaymentAndStake(
        everydayWallet,
        unsignedHex,
      );
      onProgress?.("Submitting delegation transaction to Cardano Preprod...");
      const txHash = await everydayWallet.submitTx(signedHex);
      return { txHash, feeLovelace, sizeBytes };
    },
  };
}

/**
 * Prepare an Everyday-only staking reward withdrawal transaction.
 * Never touches the Protected wallet.
 */
export async function prepareWithdrawEverydayRewards(
  everydayWallet: MeshWallet,
  provider: IFetcher & ISubmitter,
  withdrawableLovelace: bigint,
): Promise<PreparedEverydayStakeAction> {
  if (withdrawableLovelace <= 0n) {
    throw new Error("No withdrawable Everyday staking rewards available.");
  }

  await everydayWallet.init();
  const rewardAddresses = await everydayWallet.getRewardAddresses();
  const rewardAddress = rewardAddresses[0];
  if (!rewardAddress) {
    throw new Error("Everyday wallet has no stake reward address.");
  }
  const changeAddress = await everydayWallet.getChangeAddress();
  const utxos = await everydayWallet.getUtxos();
  if (utxos.length === 0) {
    throw new Error("Everyday balance has no UTxOs to pay withdrawal fee.");
  }

  const txBuilder = new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
  });

  txBuilder
    .withdrawal(rewardAddress, withdrawableLovelace.toString())
    .selectUtxosFrom(utxos)
    .changeAddress(changeAddress);

  const unsignedHex = await txBuilder.complete();
  const { sizeBytes, feeLovelace } = inspectUnsignedTx(unsignedHex);

  return {
    kind: "withdraw",
    actionLabel: "Withdraw Everyday Staking Rewards",
    rewardAddress,
    withdrawableLovelace,
    depositLovelace: 0n,
    feeLovelace,
    sizeBytes,
    signAndSubmit: async (onProgress) => {
      onProgress?.("Signing Everyday reward withdrawal with payment + stake Ed25519 keys...");
      await new Promise((r) => setTimeout(r, 20));
      const signedHex = await signEverydayWithPaymentAndStake(
        everydayWallet,
        unsignedHex,
      );
      onProgress?.("Submitting reward withdrawal to Cardano Preprod...");
      const txHash = await everydayWallet.submitTx(signedHex);
      return { txHash, feeLovelace, sizeBytes };
    },
  };
}
