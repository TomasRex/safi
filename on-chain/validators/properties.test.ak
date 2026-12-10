//// Property tests: each invariant checked on random inputs instead of one
//// hand-picked example. In the `!(...)` properties every draw is an attack,
//// and the rule must refuse all of them. See `SECURITY.md`.

use aiken/fuzz
use aiken/interval
use cardano/address.{Script}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use contracts_library/smart_wallet/types as wallet
use contracts_library/smart_wallet/withdrawal_scripts/full_recipient_list_logic
use safi/fixtures.{
  admin_config, agent_payment, allowed, honest_payment, human_1, human_2,
  max_spend, now, pay, period_end, period_limit_ok, period_state, quorum_hash,
  recovery, wallet_datum, wallet_hash, wallet_input, wallet_token_name,
}
use safi/pause.{Pause, PauseConfig, PauseState, Resume, pause_token_name}
use safi_admin

const held = 500_000_000

fn key_hash() -> Fuzzer<ByteArray> {
  fuzz.bytearray_fixed(28)
}

// ------------------------------------------------------- recipients, budget

fn allow_list_ok(tx: Transaction) -> Bool {
  full_recipient_list_logic.only_allowed_recipients(
    tx,
    Script(wallet_hash),
    allowed(),
  )
}

/// No payment to an address outside the list passes, whoever it is.
test prop_never_pays_outside_the_list(key via key_hash()) {
  !allow_list_ok(
    agent_payment(
      held,
      address.from_verification_key(key),
      1_000_000,
      period_state(0, 0),
      period_state(period_end, 1_000_000),
      now,
      now + 60_000,
    ),
  )
}

fn over_budget() -> Fuzzer<(Int, Int, Int)> {
  let spent <- fuzz.and_then(fuzz.int_between(0, max_spend))
  let amount <- fuzz.and_then(fuzz.int_between(max_spend - spent + 1, held))
  let claimed <- fuzz.map(fuzz.int_between(0, 3 * max_spend))
  (spent, amount, claimed)
}

/// Already spent `spent` this period, paying more than what is left fails,
/// whatever new state the agent writes.
test prop_budget_never_exceeded(input via over_budget()) {
  let (spent, amount, claimed) = input
  !period_limit_ok(
    agent_payment(
      held,
      fixtures.provider_a(),
      amount,
      period_state(period_end, spent),
      period_state(period_end, claimed),
      now,
      now + 60_000,
    ),
  )
}

fn within_budget() -> Fuzzer<(Int, Int)> {
  let spent <- fuzz.and_then(fuzz.int_between(0, max_spend))
  let amount <- fuzz.map(fuzz.int_between(0, max_spend - spent))
  (spent, amount)
}

/// Within the budget, a payment that records its spend honestly passes.
test prop_budget_allows_what_is_left(input via within_budget()) {
  let (spent, amount) = input
  period_limit_ok(
    agent_payment(
      held,
      fixtures.provider_a(),
      amount,
      period_state(period_end, spent),
      period_state(period_end, spent + amount),
      now,
      now + 60_000,
    ),
  )
}

// -------------------------------------------------------------------- pause

const pause_hash = #"9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a"

const delay = 600_000

fn pause_input(s: PauseState) -> Input {
  let raw: Data = s
  Input {
    output_reference: fixtures.out_ref(8),
    output: Output {
      address: address.from_script(pause_hash),
      value: from_lovelace(2_000_000) |> add(pause_hash, pause_token_name, 1),
      datum: InlineDatum(raw),
      reference_script: None,
    },
  }
}

/// The honest payment, valid from `lower`, seeing the switch in state `s`.
fn payment_seeing(s: PauseState, lower: Int) -> Transaction {
  let tx = honest_payment()
  Transaction {
    ..tx,
    reference_inputs: [pause_input(s), ..tx.reference_inputs],
    validity_range: interval.between(lower, lower + 60_000),
  }
}

/// Paused with no resume scheduled: no payment passes, at any time.
fn any_time() -> Fuzzer<Int> {
  fuzz.int_between(0, now * 2)
}

test prop_paused_refuses_every_payment(lower via any_time()) {
  !pause.spend_allowed(
    pause_hash,
    payment_seeing(PauseState { paused: True, resume_at: None }, lower),
  )
}

fn before_resume() -> Fuzzer<(Int, Int)> {
  let at <- fuzz.and_then(fuzz.int_between(now, now * 2))
  let early <- fuzz.map(fuzz.int_between(1, at))
  (at, at - early)
}

/// Resume scheduled at `at`: a payment valid from any earlier time fails.
test prop_no_payment_before_resume(input via before_resume()) {
  let (at, lower) = input
  !pause.spend_allowed(
    pause_hash,
    payment_seeing(PauseState { paused: True, resume_at: Some(at) }, lower),
  )
}

fn config() -> PauseConfig {
  PauseConfig {
    seed: fixtures.out_ref(7),
    humans: fixtures.humans(),
    quorum: Script(quorum_hash),
    delay,
  }
}

fn switch(
  after: PauseState,
  signers: List<ByteArray>,
  quorum: Bool,
  upper: Int,
) -> Transaction {
  let next = pause_input(after)
  Transaction {
    ..placeholder,
    inputs: [pause_input(PauseState { paused: True, resume_at: None })],
    outputs: [next.output],
    extra_signatories: signers,
    withdrawals: if quorum {
      [Pair(Script(quorum_hash), 0)]
    } else {
      []
    },
    validity_range: interval.between(upper - 60_000, upper),
  }
}

/// Anyone but the three humans cannot pause (or touch) the switch.
test prop_only_a_human_pauses(key via key_hash()) {
  !pause.validate_spend(
    config(),
    Pause,
    fixtures.out_ref(8),
    switch(PauseState { paused: True, resume_at: None }, [key], False, now),
  )
}

/// Even the quorum cannot resume sooner than `delay` after its transaction.
fn too_soon() -> Fuzzer<Int> {
  fuzz.int_between(1, delay * 100)
}

test prop_resume_always_waits(short via too_soon()) {
  !pause.validate_spend(
    config(),
    Resume,
    fixtures.out_ref(8),
    switch(
      PauseState { paused: True, resume_at: Some(now + delay - short) },
      [human_1, human_2],
      True,
      now,
    ),
  )
}

/// Without the quorum, no resume time is ever accepted.
test prop_resume_needs_the_quorum(at via any_time()) {
  !pause.validate_spend(
    config(),
    Resume,
    fixtures.out_ref(8),
    switch(
      PauseState { paused: True, resume_at: Some(at) },
      [human_1],
      False,
      now,
    ),
  )
}

// -------------------------------------------------------------------- close

fn run_admin(tx: Transaction) -> Bool {
  let c = admin_config()
  safi_admin.safi_admin.withdraw(
    c.policy_settings_policy,
    c.policy_settings_token_name,
    c.wallet_token_name,
    c.quorum,
    c.recovery,
    Void,
    Script(fixtures.admin_hash),
    tx,
  )
}

fn close_tx(to: address.Address, amount: Int) -> Transaction {
  let redeemer: Data = wallet.Close
  Transaction {
    ..placeholder,
    inputs: [wallet_input(held, wallet_datum(period_state(0, 0)))],
    outputs: [pay(to, amount)],
    mint: from_asset(wallet_hash, wallet_token_name, -1),
    redeemers: [
      Pair(
        transaction.Spend(fixtures.out_ref(fixtures.wallet_ref_index)),
        redeemer,
      ),
    ],
    extra_signatories: [human_1, human_2],
    withdrawals: [
      Pair(Script(quorum_hash), 0),
      Pair(Script(fixtures.admin_hash), 0),
    ],
  }
}

/// A close that sends the funds anywhere but recovery fails, even with the
/// quorum.
test prop_close_only_to_recovery(key via key_hash()) {
  !run_admin(close_tx(address.from_verification_key(key), held))
}

/// A close that sends recovery less than everything fails.
test prop_close_sends_everything(short via fuzz.int_between(1, held)) {
  !run_admin(close_tx(recovery(), held - short))
}
