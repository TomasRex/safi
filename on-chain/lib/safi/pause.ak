//// SAFI's pause switch: a softer kill switch than `Close`.
////
//// One UTxO, marked by an NFT, holds whether the agent may pay. Any single
//// human can pause it at once, so one person who sees something wrong stops
//// the agent within a block. Resuming takes the human quorum (2 of 3) and a
//// public wait: the quorum sets a resume time at least `delay` ms after its
//// transaction, and the pause lifts by itself once the chain reaches it. Any
//// human can pause again in the meantime, which cancels the resume. The agent
//// holds no human key, so it can neither resume itself nor stop a pause.
////
//// The wallet sees the switch through `pause_guard`, a delegated spender that
//// reads the pause UTxO as a reference input on every spend.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId, has_nft}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization

/// Asset name of the pause NFT.
pub const pause_token_name = "pause"

/// The state the pause UTxO carries.
pub type PauseState {
  paused: Bool,
  /// While paused: when the pause lifts, once the quorum has asked to resume.
  resume_at: Option<Int>,
}

pub type PauseAction {
  /// One human stops the agent now.
  Pause
  /// The quorum schedules the end of a pause.
  Resume
}

/// The validator parameters, grouped.
pub type PauseConfig {
  /// The UTxO the one-shot NFT mint consumes.
  seed: OutputReference,
  /// Who may pause, one signature each.
  humans: List<VerificationKeyHash>,
  /// Who may resume: SAFI's `human_quorum`.
  quorum: Credential,
  /// The least wait between a resume and the end of the pause, in ms.
  delay: Int,
}

pub fn initial_state() -> PauseState {
  PauseState { paused: False, resume_at: None }
}

/// Whether the agent may pay at a time no earlier than `lower`.
pub fn active(state: PauseState, lower: Int) -> Bool {
  if state.paused {
    when state.resume_at is {
      Some(at) -> lower >= at
      None -> False
    }
  } else {
    True
  }
}

/// Mint the pause NFT once: the seed is spent, exactly one NFT is minted, and
/// it lands at the pause address with the initial, unpaused state.
pub fn validate_mint(
  config: PauseConfig,
  own_policy: PolicyId,
  self: Transaction,
) -> Bool {
  expect Some(_) = find_input(self.inputs, config.seed)
  expect [Pair(name, 1)] = self.mint
    |> assets.tokens(own_policy)
    |> dict.to_pairs()
  expect [output] = outputs_at(self.outputs, own_policy)
  and {
    name == pause_token_name,
    has_nft(output.value, own_policy, pause_token_name),
    state_of(output) == initial_state(),
  }
}

/// Spend the pause UTxO: `Pause` (one human) or `Resume` (quorum, with a wait).
/// The UTxO stays at its address with its NFT; only the state moves.
pub fn validate_spend(
  config: PauseConfig,
  action: PauseAction,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  expect Some(Input { output: own, .. }) = find_input(self.inputs, own_ref)
  expect Script(own_policy) = own.address.payment_credential
  expect has_nft(own.value, own_policy, pause_token_name)
  expect [continuation] = outputs_at(self.outputs, own_policy)
  expect has_nft(continuation.value, own_policy, pause_token_name)
  expect continuation.address == own.address
  let current = state_of(own)
  let next = state_of(continuation)
  when action is {
    Pause -> and {
        list.any(config.humans, list.has(self.extra_signatories, _)),
        next == PauseState { paused: True, resume_at: None },
      }
    Resume -> {
      expect Finite(upper) = self.validity_range.upper_bound.bound_type
      expect PauseState { paused: True, resume_at: Some(at) } = next
      and {
        current.paused,
        authorization.is_authorized(
          config.quorum,
          self.extra_signatories,
          self.withdrawals,
        ),
        at >= upper + config.delay,
      }
    }
  }
}

/// The `pause_guard` rule: the pause UTxO, read as a reference input, lets
/// the agent pay at the transaction's (finite) lower bound.
pub fn spend_allowed(pause_policy: PolicyId, self: Transaction) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect [pause] = list.filter(
    self.reference_inputs,
    fn(input) { has_nft(input.output.value, pause_policy, pause_token_name) },
  )
  active(state_of(pause.output), lower)
}

fn outputs_at(outputs: List<Output>, policy: PolicyId) -> List<Output> {
  list.filter(
    outputs,
    fn(output) { output.address.payment_credential == Script(policy) },
  )
}

fn state_of(output: Output) -> PauseState {
  expect InlineDatum(raw) = output.datum
  expect state: PauseState = raw
  state
}
