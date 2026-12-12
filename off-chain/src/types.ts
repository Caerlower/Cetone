import type { Asset, UTxO } from "@meshsdk/core";

export const LANGUAGE_VERSION = "V3" as const;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export type CetoneValidators = {
  pqSmartWalletMint: string;
  pqSmartWalletSpend: string;
  swapOrderSpend: string;
  pqVestingSpend: string;
};

export type SeedUtxo = {
  txHash: string;
  outputIndex: number;
};

export type PqKeyPair = {
  /** 32-byte SLH-DSA-SHA2-128s public key (hex, 64 chars). */
  publicKeyHex: string;
  /** 64-byte SLH-DSA-SHA2-128s secret key (hex, 128 chars). */
  secretKeyHex: string;
};

export type SlotTiming = {
  /** Unix epoch ms corresponding to slot 0 (or zeroSlot). */
  zeroTime: number;
  /** Reference slot number (default 0). */
  zeroSlot: number;
  /** Length of one slot in ms (1000 on preprod and Yaci devnet). */
  slotLengthMs: number;
};

export type SwapOrderOwner = {
  kind: "key" | "script";
  hash: string;
};

export type SwapOrderDatum = {
  owner: SwapOrderOwner;
  recipientAddress: string;
  offeredLovelace: bigint;
  wantedPolicy: string;
  wantedNameHex: string;
  minAmount: bigint;
  deadline: number;
};

export type SwapOrderStatus = "open" | "filled" | "cancelled";

export type SwapOrderUtxo = {
  utxo: UTxO;
  datum: SwapOrderDatum;
};

export type ProtectedBalanceSummary = {
  walletAddress: string;
  walletUtxo: UTxO | null;
  ordinaryUtxos: UTxO[];
  walletLovelace: bigint;
  ordinaryLovelace: bigint;
  totalLovelace: bigint;
  assets: Asset[];
};
