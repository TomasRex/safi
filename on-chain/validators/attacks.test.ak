//// Attack tests (U) against SAFI's configuration of the reused
//// contracts-library rules: the recipient allow list, the per-period lovelace
//// budget, the fee cap, the wallet's own spend checks and the Settings
//// propose/apply delay. Each `fail` test is one attack from the threat model
//// (`docs/threat-model.md`); the plain tests are the honest paths the attacks
//// are variations of. The `safi_admin` attacks (A9 to A12, A16, A17) are in
//// `safi_admin.test.ak`.

use aiken/interval
use cardano/address.{Script}
use cardano/assets
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use contracts_library/settings/spend as settings_spend
use contracts_library/settings/types as settings_types
use contracts_library/smart_wallet/checks
use contracts_library/smart_wallet/types as wallet
use contracts_library/smart_wallet/withdrawal_scripts/fee_cap_logic
use contracts_library/smart_wallet/withdrawal_scripts/full_recipient_list_logic
use safi/fixtures.{
  agent, agent_payment, allowed, attacker, honest_payment, human_1, human_2,
  interval_ms, max_fee, now, pay, period_end, period_limit_ok, period_state,
  provider_a, provider_b, quorum_hash, wallet_datum, wallet_hash,
  wallet_token_name,
}

// ---------------------------------------------------------------- the rules

fn allow_list_ok(tx: Transaction) -> Bool {
  full_recipient_list_logic.only_allowed_recipients(
    tx,
    Script(wallet_hash),
    allowed(),
  )
}

fn fee_cap_ok(tx: Transaction) -> Bool {
  fee_cap_logic.fee_within_cap(tx, max_fee)
}

/// The smart wallet's own `Spend` checks: the members floor (the agent, 1 of
/// 1, read from the members Settings), every spender invoked, and a sound
/// continuation.
fn wallet_spend_ok(tx: Transaction) -> Bool {
  expect [own_input, ..] = tx.inputs
  expect InlineDatum(raw) = own_input.output.datum
  expect datum: wallet.WalletDatum = raw
  and {
    checks.signed_m_of_n(
      tx,
      fixtures.members_settings_policy,
      fixtures.settings_token_name,
    ),
    checks.withdrawals_invoked(datum.spenders, tx.withdrawals),
    checks.validate_spend_continuation(
      datum,
      own_input.output.value,
      own_input.output.address,
      wallet_hash,
      wallet_token_name,
      tx,
    ),
  }
}

/// Everything that runs on a SAFI spend.
fn safi_spend_ok(tx: Transaction) -> Bool {
  and {
    wallet_spend_ok(tx),
    allow_list_ok(tx),
    period_limit_ok(tx),
    fee_cap_ok(tx),
  }
}

// ------------------------------------------------------------- honest paths

test honest_payment_to_approved_provider() {
  safi_spend_ok(honest_payment())
}

test honest_payment_to_enterprise_provider() {
  safi_spend_ok(
    agent_payment(
      500_000_000,
      provider_b(),
      30_000_000,
      period_state(0, 0),
      period_state(period_end, 30_000_000),
      now,
      now + 60_000,
    ),
  )
}

test second_payment_within_budget() {
  safi_spend_ok(
    agent_payment(
      480_000_000,
      provider_b(),
      80_000_000,
      period_state(period_end, 20_000_000),
      period_state(period_end, 100_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A new period starts from zero, whatever was spent in the last one.
test budget_resets_in_next_period() {
  safi_spend_ok(
    agent_payment(
      400_000_000,
      provider_a(),
      90_000_000,
      period_state(period_end - interval_ms, 100_000_000),
      period_state(period_end, 90_000_000),
      now,
      now + 60_000,
    ),
  )
}

// ------------------------------------------------------------------ attacks

/// A1: the prompt-injection payment to an address outside the list.
test a1_payment_to_unknown_address() fail {
  allow_list_ok(
    agent_payment(
      500_000_000,
      attacker(),
      20_000_000,
      period_state(0, 0),
      period_state(period_end, 20_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A1 with a split: one honest output and one to the attacker.
test a1_payment_split_with_unknown_address() fail {
  let tx = honest_payment()
  allow_list_ok(
    Transaction { ..tx, outputs: [pay(attacker(), 1_000_000), ..tx.outputs] },
  )
}

/// A2: an approved payment key with the attacker's stake key.
test a2_approved_payment_key_other_stake() fail {
  allow_list_ok(
    agent_payment(
      500_000_000,
      fixtures.provider_a_with_attacker_stake(),
      20_000_000,
      period_state(0, 0),
      period_state(period_end, 20_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A3: one payment above the period budget.
test a3_single_payment_over_budget() fail {
  period_limit_ok(
    agent_payment(
      500_000_000,
      provider_a(),
      120_000_000,
      period_state(0, 0),
      period_state(period_end, 120_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A3: a second payment that, added to the first, exceeds the budget.
test a3_split_payments_over_budget() fail {
  period_limit_ok(
    agent_payment(
      420_000_000,
      provider_a(),
      30_000_000,
      period_state(period_end, 80_000_000),
      period_state(period_end, 110_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A3: lying about the spent amount in the new state.
test a3_understated_period_state() fail {
  period_limit_ok(
    agent_payment(
      420_000_000,
      provider_a(),
      30_000_000,
      period_state(period_end, 80_000_000),
      period_state(period_end, 0),
      now,
      now + 60_000,
    ),
  )
}

/// A4: a validity interval spanning two periods, to charge the old one.
test a4_validity_crosses_two_periods() fail {
  period_limit_ok(
    agent_payment(
      420_000_000,
      provider_a(),
      30_000_000,
      period_state(period_end, 0),
      period_state(period_end, 30_000_000),
      period_end - 1_000,
      period_end + 1_000,
    ),
  )
}

/// A5: charging a period that is already over.
test a5_charge_a_past_period() fail {
  period_limit_ok(
    agent_payment(
      420_000_000,
      provider_a(),
      30_000_000,
      period_state(period_end + interval_ms, 100_000_000),
      period_state(period_end, 30_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A6: an inflated fee to burn wallet funds.
test a6_inflated_fee() fail {
  fee_cap_ok(Transaction { ..honest_payment(), fee: 5_000_000 })
}

/// A7: lovelace leaving through a stake registration deposit.
test a7_certificate_deposit() fail {
  allow_list_ok(
    Transaction {
      ..honest_payment(),
      certificates: [
        RegisterCredential {
          credential: address.VerificationKey(fixtures.attacker_key),
          deposit: Never,
        },
      ],
    },
  )
}

/// A7: lovelace leaving as a treasury donation.
test a7_treasury_donation() fail {
  allow_list_ok(
    Transaction { ..honest_payment(), treasury_donation: Some(50_000_000) },
  )
}

/// A8: dropping `fee_cap` from the wallet during a Spend.
test a8_remove_spender_during_spend() fail {
  let tx = honest_payment()
  let stripped = wallet.WalletDatum {
    spenders: [
      Pair(fixtures.allow_list_hash, fixtures.stateless()),
      Pair(fixtures.period_limit_hash, period_state(period_end, 20_000_000)),
    ],
    depositors: [],
  }
  wallet_spend_ok(
    Transaction {
      ..tx,
      outputs: [
        pay(provider_a(), 20_000_000),
        fixtures.wallet_output(480_000_000, stripped),
      ],
    },
  )
}

/// A8: skipping a spender's withdraw-0 so it never runs.
test a8_skip_spender_invocation() fail {
  wallet_spend_ok(
    Transaction {
      ..honest_payment(),
      withdrawals: [
        Pair(Script(fixtures.allow_list_hash), 0),
        Pair(Script(fixtures.period_limit_hash), 0),
      ],
    },
  )
}

/// A18: parking funds at the wallet address without the NFT.
test a18_output_without_nft_at_wallet() fail {
  let tx = honest_payment()
  let raw: Data = wallet_datum(period_state(0, 0))
  let parked = Output {
    address: fixtures.wallet_address(),
    value: assets.from_lovelace(50_000_000),
    datum: InlineDatum(raw),
    reference_script: None,
  }
  wallet_spend_ok(Transaction { ..tx, outputs: [parked, ..tx.outputs] })
}

/// Someone other than the agent signs a spend.
test spend_without_agent_signature() fail {
  wallet_spend_ok(
    Transaction { ..honest_payment(), extra_signatories: [human_1, human_2] },
  )
}

// -------------------------------------------------------- Settings (A13-A15)

const apply_delay = 300_000

fn settings_tx(
  current: Data,
  next: Option<Data>,
  next_apply: Option<Int>,
  validity: interval.Interval,
  with_quorum: Bool,
) -> (Option<settings_types.SettingsDatum>, Transaction) {
  let own = fixtures.settings_input(
    fixtures.members_settings_policy,
    current,
    None,
    None,
  )
  let in_datum = settings_types.SettingsDatum {
    current,
    next: None,
    next_apply: None,
  }
  let out_datum: Data = settings_types.SettingsDatum {
    current,
    next,
    next_apply,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [own],
    outputs: [Output { ..own.output, datum: InlineDatum(out_datum) }],
    validity_range: validity,
    extra_signatories: [human_1, human_2],
    withdrawals: if with_quorum {
      [Pair(Script(quorum_hash), 0)]
    } else {
      []
    },
  }
  (Some(in_datum), tx)
}

fn members(member: ByteArray) -> Data {
  let config: Data = wallet.WalletConfig { members: [member], threshold: 1 }
  config
}

fn propose(next_apply: Int, with_quorum: Bool) -> Bool {
  let new_agent = #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"
  let (datum, tx) = settings_tx(
    members(agent),
    Some(members(new_agent)),
    Some(next_apply),
    interval.between(now, now + 60_000),
    with_quorum,
  )
  settings_spend.validate_propose(
    Script(quorum_hash),
    apply_delay,
    datum,
    0,
    fixtures.out_ref(9),
    tx,
    fn(_) { True },
  )
}

/// Rotating the agent key: proposal by the quorum, delay respected.
test rotate_agent_key_proposal() {
  propose(now + 60_000 + apply_delay, True)
}

/// A13: a proposal without the quorum (one human signing alone never
/// produces the quorum withdrawal; see `quorum_one_of_three`).
test a13_propose_without_quorum() fail {
  propose(now + 60_000 + apply_delay, False)
}

/// A15: rotating the agent key with no waiting period.
test a15_rotate_agent_key_without_delay() fail {
  propose(now + 60_000, True)
}

fn apply(valid_from: Int) -> Bool {
  let new_agent = #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"
  let next_apply = now + 360_000
  let current = members(agent)
  let next = members(new_agent)
  let own = fixtures.settings_input(
    fixtures.members_settings_policy,
    current,
    Some(next),
    Some(next_apply),
  )
  let applied: Data = settings_types.SettingsDatum {
    current: next,
    next: None,
    next_apply: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [own],
    outputs: [Output { ..own.output, datum: InlineDatum(applied) }],
    validity_range: interval.between(valid_from, valid_from + 60_000),
    extra_signatories: [human_1, human_2],
    withdrawals: [Pair(Script(quorum_hash), 0)],
  }
  settings_spend.validate_apply(
    Script(quorum_hash),
    Some(
      settings_types.SettingsDatum {
        current,
        next: Some(next),
        next_apply: Some(next_apply),
      },
    ),
    0,
    fixtures.out_ref(9),
    tx,
    fn(_) { True },
  )
}

test apply_after_delay() {
  apply(now + 360_000)
}

/// A14: applying before `next_apply`.
test a14_apply_before_delay() fail {
  apply(now + 359_999)
}
