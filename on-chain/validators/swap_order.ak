//// Cetone — Swap Intent Order validator.
////
//// Locks offered lovelace from either Everyday (Ed25519 VerificationKey) or
//// Protected (SLH-DSA-SHA2-128s Script withdraw-0) so any off-chain solver
//// can fill the order atomically on-chain.
////
//// Security invariants:
//// - Anti-double-satisfaction: `Fill` requires an output to `datum.recipient`
////   carrying `InlineDatum(own_ref)` (this order's unique `OutputReference`)
////   with at least `datum.min_amount` of `(datum.wanted_policy, datum.wanted_name)`.
//// - Deadline enforcement: `Fill` requires `datum.deadline > 0` and the
////   transaction validity range to be entirely before `datum.deadline`.
//// - Pluggable authorization: `Cancel` delegates to
////   `contracts_library/authorization.is_authorized(datum.owner, ...)` so
////   either an Everyday key (`VerificationKey`) or a PQ withdraw-0 script
////   (`Script`) can cancel at any time.

use aiken/collection/list
use aiken/interval.{before, is_entirely_before}
use cardano/address.{
  Address, Credential, Script, VerificationKey, from_script,
  from_verification_key,
}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/authorization

pub type OrderDatum {
  /// Who may cancel the order (Everyday VerificationKey or PQ Script).
  owner: Credential,
  /// Exact address that must receive the wanted asset.
  recipient: Address,
  /// Offered lovelace amount locked in this order.
  offered_lovelace: Int,
  /// Policy ID of the wanted asset (`#""` for ADA/lovelace).
  wanted_policy: PolicyId,
  /// Asset name of the wanted asset (`#""` for ADA/lovelace).
  wanted_name: AssetName,
  /// Minimum quantity of the wanted asset required to fill.
  min_amount: Int,
  /// POSIX milliseconds deadline; `Fill` must be strictly before `deadline`.
  deadline: Int,
}

pub type OrderRedeemer {
  /// Anyone may fill the order before `deadline` by paying `min_amount` of
  /// `(wanted_policy, wanted_name)` to `recipient` tagged with `InlineDatum(own_ref)`.
  Fill
  /// Only `owner` may cancel via `authorization.is_authorized`.
  Cancel
}

validator swap_order {
  spend(
    datum_opt: Option<OrderDatum>,
    redeemer: OrderRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(datum) = datum_opt

    when redeemer is {
      Fill -> {
        let own_ref_datum = InlineDatum(own_ref)
        let paid =
          list.any(
            self.outputs,
            fn(output) {
              and {
                output.address == datum.recipient,
                output.datum == own_ref_datum,
                assets.quantity_of(
                  output.value,
                  datum.wanted_policy,
                  datum.wanted_name,
                ) >= datum.min_amount,
              }
            },
          )
        and {
          datum.offered_lovelace > 0,
          datum.min_amount > 0,
          datum.deadline > 0,
          is_entirely_before(self.validity_range, datum.deadline),
          paid,
        }
      }

      Cancel ->
        authorization.is_authorized(
          datum.owner,
          self.extra_signatories,
          self.withdrawals,
        )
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

const key_hash = #"22222222222222222222222222222222222222222222222222222222"

const stranger_hash = #"33333333333333333333333333333333333333333333333333333333"

const wallet_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wrong_recipient_hash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const test_policy = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const wrong_policy = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const order_ref_1 =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000010",
    output_index: 0,
  }

const order_ref_2 =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000010",
    output_index: 1,
  }

fn sample_datum(owner: Credential, deadline: Int) -> OrderDatum {
  OrderDatum {
    owner,
    recipient: from_script(wallet_hash),
    offered_lovelace: 5_000_000,
    wanted_policy: test_policy,
    wanted_name: "CETUSD",
    min_amount: 10,
    deadline,
  }
}

test fill_order_succeeds() {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let payout =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_policy, "CETUSD", 10),
      datum: InlineDatum(order_ref_1),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      outputs: [payout],
      validity_range: before(900_000),
    }
  swap_order.spend(Some(datum), Fill, order_ref_1, tx)
}

test fill_fails_on_underpayment() fail {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let payout =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_policy, "CETUSD", 9),
      datum: InlineDatum(order_ref_1),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      outputs: [payout],
      validity_range: before(900_000),
    }
  swap_order.spend(Some(datum), Fill, order_ref_1, tx)
}

test fill_fails_on_wrong_recipient() fail {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let payout =
    Output {
      address: from_verification_key(wrong_recipient_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_policy, "CETUSD", 10),
      datum: InlineDatum(order_ref_1),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      outputs: [payout],
      validity_range: before(900_000),
    }
  swap_order.spend(Some(datum), Fill, order_ref_1, tx)
}

test fill_fails_on_wrong_asset() fail {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let payout =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(wrong_policy, "CETUSD", 10),
      datum: InlineDatum(order_ref_1),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      outputs: [payout],
      validity_range: before(900_000),
    }
  swap_order.spend(Some(datum), Fill, order_ref_1, tx)
}

test fill_rejects_double_satisfaction_wrong_tag() fail {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let payout_for_other_order =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_policy, "CETUSD", 20),
      datum: InlineDatum(order_ref_2),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      outputs: [payout_for_other_order],
      validity_range: before(900_000),
    }
  swap_order.spend(Some(datum), Fill, order_ref_1, tx)
}

test fill_rejects_missing_datum_tag() fail {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let untagged_payout =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_policy, "CETUSD", 10),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      outputs: [untagged_payout],
      validity_range: before(900_000),
    }
  swap_order.spend(Some(datum), Fill, order_ref_1, tx)
}

test fill_fails_after_deadline() fail {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let payout =
    Output {
      address: from_script(wallet_hash),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_policy, "CETUSD", 10),
      datum: InlineDatum(order_ref_1),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      outputs: [payout],
      validity_range: before(1_500_000),
    }
  swap_order.spend(Some(datum), Fill, order_ref_1, tx)
}

test cancel_succeeds_with_pq_owner() {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  let tx =
    Transaction { ..placeholder, withdrawals: [Pair(Script(pq_hash), 0)] }
  swap_order.spend(Some(datum), Cancel, order_ref_1, tx)
}

test cancel_succeeds_with_everyday_key_owner() {
  let datum = sample_datum(VerificationKey(key_hash), 1_000_000)
  let tx = Transaction { ..placeholder, extra_signatories: [key_hash] }
  swap_order.spend(Some(datum), Cancel, order_ref_1, tx)
}

test cancel_fails_with_stranger_key() fail {
  let datum = sample_datum(VerificationKey(key_hash), 1_000_000)
  let tx = Transaction { ..placeholder, extra_signatories: [stranger_hash] }
  swap_order.spend(Some(datum), Cancel, order_ref_1, tx)
}

test cancel_fails_without_owner_authorization() fail {
  let datum = sample_datum(Script(pq_hash), 1_000_000)
  swap_order.spend(Some(datum), Cancel, order_ref_1, placeholder)
}
