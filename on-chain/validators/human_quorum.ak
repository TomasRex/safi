use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/checks
use contracts_library/withdraw_zero

/// M of N human signatures, run as a withdraw-0 script so it can serve as a
/// script `Credential` wherever contracts-library takes one: `propose_auth` and
/// `apply_auth` of both SAFI Settings instances, and the quorum `safi_admin`
/// requires to close the wallet. SAFI deploys it as 2 of 3.
///
/// The signature count is the library's own `members_signed`: duplicates count
/// once, and `threshold` must lie in `1..=distinct members`.
validator human_quorum(humans: List<VerificationKeyHash>, threshold: Int) {
  withdraw(_redeemer: Data, _account: Credential, self: Transaction) {
    checks.members_signed(humans, threshold, self.extra_signatories)
  }

  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
