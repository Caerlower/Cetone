//// Cetone — Post-Quantum Linear Vesting validator.
////
//// Thin wrapper over `contracts_library/vesting/linear`, enabling linear
//// vesting schedules whose `beneficiary` is the user's SLH-DSA-SHA2-128s
//// withdraw-0 script credential (`Script(pq_script_hash)`).

use aiken/interval.{after}
use cardano/address.{Script, VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/vesting/linear.{validate_cancel, validate_claim}
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}

validator pq_vesting {
  spend(
    datum_opt: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(datum) = datum_opt

    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        validate_claim(datum, own_input.output, self)
      }
      Cancel -> validate_cancel(datum, self)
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

const locker_vkh = #"33333333333333333333333333333333333333333333333333333333"

const vesting_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const vest_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000020",
    output_index: 0,
  }

fn sample_vesting() -> VestingDatum {
  VestingDatum {
    beneficiary: Script(pq_hash),
    locker: VerificationKey(locker_vkh),
    vesting: [VestedAsset { policy: #"", name: #"", total: 10_000_000 }],
    start_time: 1_000,
    end_time: 2_000,
    recovery_time: 3_000,
  }
}

test pq_beneficiary_can_claim_half_at_midpoint() {
  let datum = sample_vesting()
  let vest_in =
    Input {
      output_reference: vest_ref,
      output: Output {
        address: from_script(vesting_hash),
        value: assets.from_lovelace(10_000_000),
        datum: InlineDatum(datum),
        reference_script: None,
      },
    }
  let vest_cont =
    Output {
      address: from_script(vesting_hash),
      value: assets.from_lovelace(5_000_000),
      datum: InlineDatum(datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vest_in],
      outputs: [vest_cont],
      validity_range: after(1_500),
      withdrawals: [Pair(Script(pq_hash), 0)],
    }
  pq_vesting.spend(Some(datum), Claim, vest_ref, tx)
}

test claim_fails_without_pq_withdrawal() fail {
  let datum = sample_vesting()
  let vest_in =
    Input {
      output_reference: vest_ref,
      output: Output {
        address: from_script(vesting_hash),
        value: assets.from_lovelace(10_000_000),
        datum: InlineDatum(datum),
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vest_in],
      outputs: [],
      validity_range: after(2_500),
    }
  pq_vesting.spend(Some(datum), Claim, vest_ref, tx)
}

test locker_can_cancel_after_recovery_time() {
  let datum = sample_vesting()
  let tx =
    Transaction {
      ..placeholder,
      validity_range: after(3_001),
      extra_signatories: [locker_vkh],
    }
  pq_vesting.spend(Some(datum), Cancel, vest_ref, tx)
}
