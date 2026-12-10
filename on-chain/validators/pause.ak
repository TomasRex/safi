use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential}
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use safi/pause.{PauseAction, PauseConfig, PauseState} as rules

/// The pause switch: holds the pause NFT and whether the agent may pay. One
/// human pauses at once; the quorum resumes after a wait. See `safi/pause`.
validator pause(
  seed: OutputReference,
  humans: List<VerificationKeyHash>,
  quorum: Credential,
  delay: Int,
) {
  mint(_redeemer: Data, own_policy: PolicyId, self: Transaction) {
    rules.validate_mint(
      PauseConfig { seed, humans, quorum, delay },
      own_policy,
      self,
    )
  }

  spend(
    _datum: Option<PauseState>,
    action: PauseAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    rules.validate_spend(
      PauseConfig { seed, humans, quorum, delay },
      action,
      own_ref,
      self,
    )
  }

  else(_) {
    fail
  }
}
