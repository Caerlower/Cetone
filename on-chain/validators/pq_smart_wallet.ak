//// Cetone — Post-Quantum Smart Wallet validator (`pq_smart_wallet`).
////
//// Composed from ContractsLibrary v0.2.0 (`contracts_library/smart_wallet`
//// and `contracts_library/authorization`), parameterized by:
////   - `seed_utxo`: one-shot mint nonce for the wallet NFT
////   - `wallet_token_name`: asset name of the wallet NFT
////   - `owner`: pluggable `Credential` (the user's `slh_dsa_wallet_v3`
////     withdraw-0 script credential) serving as both `admin` and sole spend
////     authority — no settings contract, no M-of-N Ed25519 floor, and no
////     delegated `spenders`/`depositors`.
////
//// Ordinary incoming payments sent to the wallet address WITHOUT the wallet
//// NFT (with no datum or ANY arbitrary datum) are spendable directly by
//// `owner`, because `spend` accepts `Option<Data>` and decodes `WalletDatum`
//// only in the NFT-bearing branch.

use aiken/collection/list
use cardano/address.{Credential, Script, VerificationKey, from_script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Publish, Transaction,
  find_input, placeholder,
}
use contracts_library/authorization
use contracts_library/smart_wallet/checks
use contracts_library/smart_wallet/mint as sw_mint
use contracts_library/smart_wallet/types.{
  Burn, Close, Deposit, Mint, MintRedeemer, Spend, SpendRedeemer,
  UpdatePermissions, WalletDatum,
}

validator pq_smart_wallet(
  seed_utxo: OutputReference,
  wallet_token_name: AssetName,
  owner: Credential,
) {
  mint(redeemer: MintRedeemer, own_policy: PolicyId, self: Transaction) {
    when redeemer is {
      Mint { out_ix } -> {
        expect Some(wallet_output) = list.at(self.outputs, out_ix)
        expect InlineDatum(raw) = wallet_output.datum
        expect wallet_datum: WalletDatum = raw
        and {
          sw_mint.validate_mint(
            seed_utxo,
            out_ix,
            own_policy,
            wallet_token_name,
            owner,
            self,
          ),
          list.is_empty(wallet_datum.spenders),
          list.is_empty(wallet_datum.depositors),
        }
      }
      Burn -> sw_mint.validate_burn(own_policy, self)
    }
  }

  spend(
    datum_opt: Option<Data>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(own_input) = find_input(self.inputs, own_ref)
    expect Script(own_hash) = own_input.output.address.payment_credential

    if assets.has_nft(own_input.output.value, own_hash, wallet_token_name) {
      // Wallet UTxO branch: decode WalletDatum ONLY here.
      expect Some(raw_datum) = datum_opt
      expect wallet_datum: WalletDatum = raw_datum

      when redeemer is {
        Spend -> and {
            authorization.is_authorized(
              owner,
              self.extra_signatories,
              self.withdrawals,
            ),
            checks.validate_spend_continuation(
              wallet_datum,
              own_input.output.value,
              own_input.output.address,
              own_hash,
              wallet_token_name,
              self,
            ),
          }

        Deposit { out_ix } ->
          checks.validate_deposit(out_ix, own_ref, wallet_token_name, self)

        Close -> checks.validate_close(owner, own_ref, self)

        UpdatePermissions { .. } -> False
      }
    } else {
      // Ordinary payment UTxO at the wallet address (no wallet NFT, with no
      // datum or ANY arbitrary datum): owner authorization only.
      authorization.is_authorized(owner, self.extra_signatories, self.withdrawals)
    }
  }

  else(_) {
    fail
  }
}

// =========================================================================
// Unit tests
// =========================================================================

const pq_hash = #"11111111111111111111111111111111111111111111111111111111"

const other_script_hash =
  #"22222222222222222222222222222222222222222222222222222222"

const everyday_vkh =
  #"33333333333333333333333333333333333333333333333333333333"

const pq_owner: Credential = Script(pq_hash)

const wallet_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const other_policy = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const token_name = "CETONE"

const seed_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000001",
    output_index: 0,
  }

const wallet_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000002",
    output_index: 0,
  }

const payment_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000003",
    output_index: 1,
  }

fn empty_datum() -> WalletDatum {
  WalletDatum { spenders: [], depositors: [] }
}

fn wallet_utxo(lovelace: Int, datum: WalletDatum) -> Input {
  Input {
    output_reference: wallet_ref,
    output: Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(lovelace)
        |> assets.add(wallet_hash, token_name, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn wallet_out(lovelace: Int, datum: WalletDatum) -> Output {
  Output {
    address: from_script(wallet_hash),
    value: assets.from_lovelace(lovelace)
      |> assets.add(wallet_hash, token_name, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn seed_input() -> Input {
  Input {
    output_reference: seed_ref,
    output: Output {
      address: from_script(pq_hash),
      value: assets.from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

// --- Mint / Burn ---

test mint_succeeds_with_owner_and_empty_maps() {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_input()],
      outputs: [wallet_out(5_000_000, empty_datum())],
      mint: assets.from_asset(wallet_hash, token_name, 1),
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.mint(
    seed_ref,
    token_name,
    pq_owner,
    Mint { out_ix: 0 },
    wallet_hash,
    tx,
  )
}

test mint_fails_with_no_authorization() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_input()],
      outputs: [wallet_out(5_000_000, empty_datum())],
      mint: assets.from_asset(wallet_hash, token_name, 1),
    }
  pq_smart_wallet.mint(
    seed_ref,
    token_name,
    pq_owner,
    Mint { out_ix: 0 },
    wallet_hash,
    tx,
  )
}

test mint_fails_with_another_script_withdrawal() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_input()],
      outputs: [wallet_out(5_000_000, empty_datum())],
      mint: assets.from_asset(wallet_hash, token_name, 1),
      withdrawals: [Pair(Script(other_script_hash), 0)],
    }
  pq_smart_wallet.mint(
    seed_ref,
    token_name,
    pq_owner,
    Mint { out_ix: 0 },
    wallet_hash,
    tx,
  )
}

test mint_fails_with_only_key_signature() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_input()],
      outputs: [wallet_out(5_000_000, empty_datum())],
      mint: assets.from_asset(wallet_hash, token_name, 1),
      extra_signatories: [pq_hash, everyday_vkh],
    }
  pq_smart_wallet.mint(
    seed_ref,
    token_name,
    pq_owner,
    Mint { out_ix: 0 },
    wallet_hash,
    tx,
  )
}

test mint_fails_with_non_empty_spenders() fail {
  let zero: Data = 0
  let cert =
    RegisterCredential { credential: Script(other_script_hash), deposit: Never }
  let bad_datum =
    WalletDatum { spenders: [Pair(other_script_hash, zero)], depositors: [] }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_input()],
      outputs: [wallet_out(5_000_000, bad_datum)],
      mint: assets.from_asset(wallet_hash, token_name, 1),
      withdrawals: [Pair(pq_owner, 0)],
      certificates: [cert],
      redeemers: [Pair(Publish { at: 0, certificate: cert }, zero)],
    }
  pq_smart_wallet.mint(
    seed_ref,
    token_name,
    pq_owner,
    Mint { out_ix: 0 },
    wallet_hash,
    tx,
  )
}

test mint_fails_with_non_empty_depositors() fail {
  let zero: Data = 0
  let cert =
    RegisterCredential { credential: Script(other_script_hash), deposit: Never }
  let bad_datum =
    WalletDatum { spenders: [], depositors: [Pair(other_script_hash, zero)] }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_input()],
      outputs: [wallet_out(5_000_000, bad_datum)],
      mint: assets.from_asset(wallet_hash, token_name, 1),
      withdrawals: [Pair(pq_owner, 0)],
      certificates: [cert],
      redeemers: [Pair(Publish { at: 0, certificate: cert }, zero)],
    }
  pq_smart_wallet.mint(
    seed_ref,
    token_name,
    pq_owner,
    Mint { out_ix: 0 },
    wallet_hash,
    tx,
  )
}

test burn_succeeds() {
  let tx =
    Transaction {
      ..placeholder,
      mint: assets.from_asset(wallet_hash, token_name, -1),
    }
  pq_smart_wallet.mint(seed_ref, token_name, pq_owner, Burn, wallet_hash, tx)
}

test burn_fails_with_wrong_quantity() fail {
  let tx =
    Transaction {
      ..placeholder,
      mint: assets.from_asset(wallet_hash, token_name, 1),
    }
  pq_smart_wallet.mint(seed_ref, token_name, pq_owner, Burn, wallet_hash, tx)
}

// --- Spend (NFT branch) ---

test spend_nft_succeeds_with_owner() {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [wallet_out(4_000_000, d)],
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Spend,
    wallet_ref,
    tx,
  )
}

test spend_nft_fails_with_no_authorization() fail {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [wallet_out(4_000_000, d)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Spend,
    wallet_ref,
    tx,
  )
}

test spend_nft_fails_with_another_script_withdrawal() fail {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [wallet_out(4_000_000, d)],
      withdrawals: [Pair(Script(other_script_hash), 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Spend,
    wallet_ref,
    tx,
  )
}

test spend_nft_fails_with_only_key_signature() fail {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [wallet_out(4_000_000, d)],
      extra_signatories: [pq_hash, everyday_vkh],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Spend,
    wallet_ref,
    tx,
  )
}

test spend_nft_fails_when_nft_removed() fail {
  let d = empty_datum()
  let d_data: Data = d
  let cont_without_nft =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(4_000_000),
      datum: InlineDatum(d),
      reference_script: None,
    }
  let stolen_nft_elsewhere =
    Output {
      address: from_script(other_script_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(wallet_hash, token_name, 1),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [cont_without_nft, stolen_nft_elsewhere],
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Spend,
    wallet_ref,
    tx,
  )
}

test spend_nft_fails_when_lovelace_added() fail {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [wallet_out(15_000_000, d)],
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Spend,
    wallet_ref,
    tx,
  )
}

test spend_nft_fails_when_token_added() fail {
  let d = empty_datum()
  let d_data: Data = d
  let added_asset_out =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(8_000_000)
        |> assets.add(wallet_hash, token_name, 1)
        |> assets.add(other_policy, "EXTRA", 1),
      datum: InlineDatum(d),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [added_asset_out],
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Spend,
    wallet_ref,
    tx,
  )
}

// --- Deposit (NFT branch) ---

test deposit_succeeds_without_owner_when_depositors_empty() {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(5_000_000, d)],
      outputs: [wallet_out(15_000_000, d)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Deposit { out_ix: 0 },
    wallet_ref,
    tx,
  )
}

test deposit_fails_when_value_decreases() fail {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [wallet_out(5_000_000, d)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Deposit { out_ix: 0 },
    wallet_ref,
    tx,
  )
}

// --- Close (NFT branch) ---

test close_succeeds_with_owner_and_burn() {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [],
      mint: assets.from_asset(wallet_hash, token_name, -1),
      withdrawals: [Pair(pq_owner, 0)],
    }
  and {
    pq_smart_wallet.spend(
      seed_ref,
      token_name,
      pq_owner,
      Some(d_data),
      Close,
      wallet_ref,
      tx,
    ),
    pq_smart_wallet.mint(seed_ref, token_name, pq_owner, Burn, wallet_hash, tx),
  }
}

test close_fails_without_authorization() fail {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [],
      mint: assets.from_asset(wallet_hash, token_name, -1),
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    Close,
    wallet_ref,
    tx,
  )
}

// --- UpdatePermissions (always rejected) ---

test update_permissions_rejected_even_with_owner() fail {
  let d = empty_datum()
  let d_data: Data = d
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_utxo(10_000_000, d)],
      outputs: [wallet_out(10_000_000, d)],
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(d_data),
    UpdatePermissions { out_ix: 0 },
    wallet_ref,
    tx,
  )
}

// --- Ordinary payments (NO wallet NFT) ---

test ordinary_payment_no_datum_succeeds_with_owner() {
  let ordinary_input =
    Input {
      output_reference: payment_ref,
      output: Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(25_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [ordinary_input],
      outputs: [],
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    None,
    Spend,
    payment_ref,
    tx,
  )
}

/// Crucially tests that an ordinary incoming payment carrying an arbitrary
/// non-WalletDatum inline datum (e.g. a swap order's `OutputReference` tag or
/// any third-party datum) does NOT get stuck — `spend` takes `Option<Data>`
/// and never tries to decode `WalletDatum` when the wallet NFT is absent.
test ordinary_payment_arbitrary_datum_succeeds_with_owner() {
  let arbitrary_datum: Data = payment_ref
  let ordinary_input =
    Input {
      output_reference: payment_ref,
      output: Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(9_000_000),
        datum: InlineDatum(arbitrary_datum),
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [ordinary_input],
      outputs: [],
      withdrawals: [Pair(pq_owner, 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(arbitrary_datum),
    Spend,
    payment_ref,
    tx,
  )
}

test ordinary_payment_with_arbitrary_datum_fails_without_authorization() fail {
  let arbitrary_datum: Data = 42
  let ordinary_input =
    Input {
      output_reference: payment_ref,
      output: Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(25_000_000),
        datum: InlineDatum(arbitrary_datum),
        reference_script: None,
      },
    }
  let tx = Transaction { ..placeholder, inputs: [ordinary_input], outputs: [] }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    Some(arbitrary_datum),
    Spend,
    payment_ref,
    tx,
  )
}

test ordinary_payment_fails_with_no_authorization() fail {
  let ordinary_input =
    Input {
      output_reference: payment_ref,
      output: Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(25_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let tx = Transaction { ..placeholder, inputs: [ordinary_input], outputs: [] }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    None,
    Spend,
    payment_ref,
    tx,
  )
}

test ordinary_payment_fails_with_another_script_withdrawal() fail {
  let ordinary_input =
    Input {
      output_reference: payment_ref,
      output: Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(25_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [ordinary_input],
      outputs: [],
      withdrawals: [Pair(Script(other_script_hash), 0)],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    None,
    Spend,
    payment_ref,
    tx,
  )
}

test ordinary_payment_fails_with_only_key_signature() fail {
  let ordinary_input =
    Input {
      output_reference: payment_ref,
      output: Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(25_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [ordinary_input],
      outputs: [],
      extra_signatories: [pq_hash, everyday_vkh],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    pq_owner,
    None,
    Spend,
    payment_ref,
    tx,
  )
}

/// Also confirms that `VerificationKey` owner works via `extra_signatories`
/// when `owner` is a key credential (pluggable `authorization.is_authorized`).
test key_owner_ordinary_payment_succeeds() {
  let key_owner: Credential = VerificationKey(everyday_vkh)
  let ordinary_input =
    Input {
      output_reference: payment_ref,
      output: Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(5_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [ordinary_input],
      outputs: [],
      extra_signatories: [everyday_vkh],
    }
  pq_smart_wallet.spend(
    seed_ref,
    token_name,
    key_owner,
    None,
    Spend,
    payment_ref,
    tx,
  )
}
