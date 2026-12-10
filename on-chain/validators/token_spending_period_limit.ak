use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal.{Spender}
use safi/token_limit.{TokenLimit}

/// A per-period budget for one native token (SAFI uses it for a stablecoin),
/// delegated by the smart wallet as a withdraw-0 spender. Its state lives in
/// the wallet datum's `spenders` map, under its own hash, as the library's
/// `SpendingPeriodState`.
validator token_spending_period_limit(
  wallet: Credential,
  wallet_token_name: AssetName,
  policy: PolicyId,
  asset_name: AssetName,
  interval: Int,
  max_spend: Int,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash): Credential = account
    token_limit.validate_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      TokenLimit { policy, asset_name, interval, max_spend },
    )
  }

  /// Registration checks the initial state (nothing spent); unregistration is
  /// allowed only when the script leaves the wallet, as for library spenders.
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      Spender,
      token_limit.initial_state_valid,
    )
  }

  else(_) {
    fail
  }
}

