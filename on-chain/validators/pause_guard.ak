use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal.{Spender}
use safi/pause

/// A delegated spender of the smart wallet: every spend must show the pause
/// UTxO (a reference input holding the pause NFT) and the agent must not be
/// paused at the transaction's lower bound. Stateless, like the library's
/// reference scripts, whose `publish` and `withdraw` guards it reuses.
validator pause_guard(
  wallet: Credential,
  wallet_token_name: AssetName,
  pause_policy: PolicyId,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash): Credential = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      Spender,
      fn(tx) { pause.spend_allowed(pause_policy, tx) },
    )
  }

  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      Spender,
      withdrawal.stateless_data_valid,
    )
  }

  else(_) {
    fail
  }
}
