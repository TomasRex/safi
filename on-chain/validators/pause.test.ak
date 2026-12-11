//// Pause switch tests: one human pauses at once, the quorum resumes after a
//// wait, and the wallet's `pause_guard` refuses every payment while paused.
//// The attacks are A24 to A27 in `docs/threat-model.md`.

use aiken/interval
use cardano/address.{Script}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use safi/fixtures.{
  agent, honest_payment, human_1, human_2, human_3, humans, now, outsider,
  quorum_hash,
}
use safi/pause.{Pause, PauseConfig, PauseState, Resume, pause_token_name}

// ---------------------------------------------------------------- fixtures

const pause_hash = #"9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a"

const fake_hash = #"9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b"

/// Ten minutes, as on preprod.
const delay = 600_000

fn seed() -> OutputReference {
  fixtures.out_ref(7)
}

fn config() -> PauseConfig {
  PauseConfig {
    seed: seed(),
    humans: humans(),
    quorum: Script(quorum_hash),
    delay,
  }
}

fn state(paused: Bool, resume_at: Option<Int>) -> PauseState {
  PauseState { paused, resume_at }
}

fn pause_output(policy: ByteArray, s: PauseState) -> Output {
  let raw: Data = s
  Output {
    address: address.from_script(policy),
    value: from_lovelace(2_000_000) |> add(policy, pause_token_name, 1),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

fn pause_input(s: PauseState) -> Input {
  Input {
    output_reference: fixtures.out_ref(8),
    output: pause_output(pause_hash, s),
  }
}

/// Spend the pause UTxO from `before` to `after`, signed by `signers`,
/// with the quorum withdrawal when `quorum` is set.
fn switch(
  before: PauseState,
  after: PauseState,
  signers: List<ByteArray>,
  quorum: Bool,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [pause_input(before)],
    outputs: [pause_output(pause_hash, after)],
    extra_signatories: signers,
    withdrawals: if quorum {
      [Pair(Script(quorum_hash), 0)]
    } else {
      []
    },
    validity_range: interval.between(now, now + 60_000),
  }
}

fn spend_ok(action, tx: Transaction) -> Bool {
  pause.validate_spend(config(), action, fixtures.out_ref(8), tx)
}

/// The honest agent payment, with the pause UTxO as a reference input.
fn payment_seeing(s: PauseState) -> Transaction {
  let tx = honest_payment()
  Transaction {
    ..tx,
    reference_inputs: [pause_input(s), ..tx.reference_inputs],
  }
}

fn guard_ok(tx: Transaction) -> Bool {
  pause.spend_allowed(pause_hash, tx)
}

// -------------------------------------------------------------------- mint

fn mint_tx(inputs: List<Input>, s: PauseState) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs: [pause_output(pause_hash, s)],
    mint: from_asset(pause_hash, pause_token_name, 1),
  }
}

fn seed_input() -> Input {
  Input {
    output_reference: seed(),
    output: fixtures.pay(address.from_verification_key(human_1), 10_000_000),
  }
}

test mint_the_switch_once() {
  pause.validate_mint(
    config(),
    pause_hash,
    mint_tx([seed_input()], pause.initial_state()),
  )
}

test mint_without_the_seed() fail {
  pause.validate_mint(config(), pause_hash, mint_tx([], pause.initial_state()))
}

test mint_already_paused() fail {
  pause.validate_mint(
    config(),
    pause_hash,
    mint_tx([seed_input()], state(True, None)),
  )
}

// ------------------------------------------------------------ pause, resume

test one_human_pauses() {
  spend_ok(
    Pause,
    switch(state(False, None), state(True, None), [human_3], False),
  )
}

/// Pausing again cancels a scheduled resume.
test pause_cancels_a_scheduled_resume() {
  spend_ok(
    Pause,
    switch(
      state(True, Some(now + delay * 2)),
      state(True, None),
      [human_2],
      False,
    ),
  )
}

test quorum_resumes_after_the_wait() {
  spend_ok(
    Resume,
    switch(
      state(True, None),
      state(True, Some(now + 60_000 + delay)),
      [human_1, human_2],
      True,
    ),
  )
}

test payments_resume_once_the_wait_is_over() {
  guard_ok(payment_seeing(state(True, Some(now))))
}

test payments_run_when_not_paused() {
  guard_ok(payment_seeing(state(False, None)))
}

// ------------------------------------------------------------------ attacks

/// A24: the agent pays while paused.
test a24_payment_while_paused() fail {
  guard_ok(payment_seeing(state(True, None)))
}

/// A24: the agent pays before the scheduled resume time.
test a24_payment_before_the_resume_time() fail {
  guard_ok(payment_seeing(state(True, Some(now + 1))))
}

/// A24: the agent leaves the pause UTxO out of the transaction.
test a24_payment_without_the_switch() fail {
  guard_ok(honest_payment())
}

/// A24: the agent shows a look-alike switch from another policy, unpaused.
test a24_payment_with_a_fake_switch() fail {
  let tx = honest_payment()
  guard_ok(
    Transaction {
      ..tx,
      reference_inputs: [
        Input {
          output_reference: fixtures.out_ref(5),
          output: pause_output(fake_hash, state(False, None)),
        },
        ..tx.reference_inputs
      ],
    },
  )
}

/// A25: the agent resumes itself: its key is not a human's and it cannot
/// invoke the quorum.
test a25_agent_resumes() fail {
  spend_ok(
    Resume,
    switch(
      state(True, None),
      state(True, Some(now + 60_000 + delay)),
      [agent],
      False,
    ),
  )
}

/// A25: the agent signs a "pause" that actually unpauses.
test a25_agent_unpauses_through_pause() fail {
  spend_ok(Pause, switch(state(True, None), state(False, None), [agent], False))
}

/// A25: a human unpauses through `Pause` alone.
test a25_one_human_unpauses() fail {
  spend_ok(
    Pause,
    switch(state(True, None), state(False, None), [human_1], False),
  )
}

/// A26: one human resumes without the quorum.
test a26_one_human_resumes() fail {
  spend_ok(
    Resume,
    switch(
      state(True, None),
      state(True, Some(now + 60_000 + delay)),
      [human_1],
      False,
    ),
  )
}

/// A26: the quorum resumes with no wait.
test a26_quorum_resumes_without_the_wait() fail {
  spend_ok(
    Resume,
    switch(
      state(True, None),
      state(True, Some(now + 60_000)),
      [human_1, human_2],
      True,
    ),
  )
}

/// A26: the quorum "resumes" straight to unpaused.
test a26_quorum_unpauses_at_once() fail {
  spend_ok(
    Resume,
    switch(state(True, None), state(False, None), [human_1, human_2], True),
  )
}

/// A27: someone outside the humans pauses (griefing).
test a27_outsider_pauses() fail {
  spend_ok(
    Pause,
    switch(state(False, None), state(True, None), [outsider], False),
  )
}

/// A27: the switch's NFT is moved away from the pause address.
test a27_switch_nft_moved_away() fail {
  let tx = switch(state(False, None), state(True, None), [human_1], False)
  spend_ok(
    Pause,
    Transaction {
      ..tx,
      outputs: [
        Output {
          ..pause_output(pause_hash, state(True, None)),
          address: address.from_verification_key(human_1),
        },
      ],
    },
  )
}

/// A24: the real switch is paused and the agent adds a look-alike from another
/// policy, unpaused, with the same token name. `pause_guard` reads only the
/// NFT of the exact pause policy it was deployed with.
test a24_paused_switch_next_to_a_fake() fail {
  let tx = payment_seeing(state(True, None))
  guard_ok(
    Transaction {
      ..tx,
      reference_inputs: [
        Input {
          output_reference: fixtures.out_ref(5),
          output: pause_output(fake_hash, state(False, None)),
        },
        ..tx.reference_inputs
      ],
    },
  )
}

/// A24: a payment with no lower bound cannot claim to be past a resume time.
test a24_payment_without_a_lower_bound() fail {
  let tx = payment_seeing(state(True, Some(now)))
  guard_ok(
    Transaction { ..tx, validity_range: interval.before(now + 60_000) },
  )
}

