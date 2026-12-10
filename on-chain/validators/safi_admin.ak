use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/withdraw_zero
use safi/admin.{AdminConfig}

/// The admin of a SAFI smart wallet (contracts-library `smart_wallet`), run as
/// a withdraw-0 script. See `safi/admin` for the rules and `spec/safi.md` for
/// the design.
validator safi_admin(
  policy_settings_policy: PolicyId,
  policy_settings_token_name: AssetName,
  wallet_token_name: AssetName,
  quorum: Credential,
  recovery: Address,
) {
  withdraw(_redeemer: Data, _account: Credential, self: Transaction) {
    admin.validate(
      AdminConfig {
        policy_settings_policy,
        policy_settings_token_name,
        wallet_token_name,
        quorum,
        recovery,
      },
      self,
    )
  }

  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
