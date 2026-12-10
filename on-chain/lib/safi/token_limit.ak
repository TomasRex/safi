//// SAFI's per-period budget for one native token, such as a stablecoin.
////
//// contracts-library caps lovelace per period (`lovelace_spending_period_limit`)
//// but has no such cap for native tokens. This is the same rule for one asset
//// class `(policy, asset_name)`: at most `max_spend` units leave the wallet per
//// fixed period of `interval` ms. It keeps the library's state type
//// (`SpendingPeriodState`) and reads it through the library's withdraw-0
//// helpers, so the wallet stores and checks it like any library spender.
////
//// Which tokens may move at all is the job of the library's `asset_allow_list`,
//// which SAFI deploys next to this script.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/lovelace_spending_period_limit_logic.{
  SpendingPeriodState,
} as period_logic

/// The token budget's parameters, grouped.
pub type TokenLimit {
  policy: PolicyId,
  asset_name: AssetName,
  /// Period length in ms.
  interval: Int,
  /// Units of the token the wallet may send per period.
  max_spend: Int,
}

/// A usable configuration: a positive period and a non-negative budget.
pub fn params_valid(limit: TokenLimit) -> Bool {
  limit.interval > 0 && limit.max_spend >= 0
}

/// The state a wallet must store when it adds this script: nothing spent.
pub fn initial_state_valid(data: Data) -> Bool {
  period_logic.initial_state_valid(data)
}

/// Validate one `Spend`, as the library's lovelace rule does: both validity
/// bounds finite and inside one `[start, end)` period; the outflow adds up
/// within the stored period, a later period starts from zero, an earlier one
/// is refused; and the wallet output must carry exactly the new state.
pub fn validate_withdraw(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  limit: TokenLimit,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  expect current: SpendingPeriodState =
    withdrawal.own_withdrawal_data_in(self, wallet, wallet_token_name, own_hash)
  expect next: SpendingPeriodState =
    withdrawal.own_withdrawal_data(self, wallet, wallet_token_name, own_hash)
  if params_valid(limit) {
    let tx_spend = net_outflow(self, wallet, wallet_token_name, limit)
    let period = period_end(lower, limit.interval)
    let same_period =
      if self.validity_range.upper_bound.is_inclusive {
        upper < period
      } else {
        upper <= period
      }
    let spent =
      if current.period == period {
        current.acc_spend + tx_spend
      } else {
        tx_spend
      }
    and {
      same_period,
      period > 0,
      period >= current.period,
      spent <= limit.max_spend,
      next.period == period,
      next.acc_spend == spent,
    }
  } else {
    False
  }
}

/// End of the period containing `time`.
pub fn period_end(time: Int, interval: Int) -> Int {
  ( time / interval + 1 ) * interval
}

/// Units of the token leaving the wallet: held in the NFT-bearing wallet
/// inputs minus held in the NFT-bearing wallet outputs.
fn net_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  limit: TokenLimit,
) -> Int {
  let input =
    sum_at_credential(
      list.map(self.inputs, fn(input) { input.output }),
      wallet,
      wallet_token_name,
    )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.quantity_of(input, limit.policy, limit.asset_name) - assets.quantity_of(
    output,
    limit.policy,
    limit.asset_name,
  )
}
