//// SAFI admin rules: the logic behind the `safi_admin` validator.
////
//// The smart wallet from contracts-library takes its `admin` as a fixed
//// `Credential` and asks only that it authorizes `Mint`, `UpdatePermissions`
//// and `Close`. SAFI sets that admin to the `safi_admin` withdraw-0 script,
//// which decides *what* the admin may approve:
////
//// - `Mint` and `UpdatePermissions`: the wallet's new set of delegated scripts
////   must be exactly the one approved in the policy Settings instance, and no
////   change may be pending there. Approving a set takes 2 of 3 humans to
////   propose, a waiting period, and 2 of 3 humans to apply (enforced by the
////   reused Settings validator, not here).
//// - `Close` (kill switch): the human quorum must authorize, and the recovery
////   address fixed at deployment must receive at least the lovelace held by the
////   closed wallet UTxOs.
//// - Anything else fails.
////
//// The admin cannot be parameterized by the wallet's script hash (the wallet is
//// parameterized by the admin), so wallet UTxOs are recognised by shape: an
//// input at `Script(h)` holding the NFT `h.wallet_token_name`. Every such
//// input is checked, so a decoy can only add checks, never skip one.

use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName, PolicyId, has_nft, quantity_of}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use contracts_library/authorization
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/smart_wallet/types as wallet

/// The value stored in the policy Settings instance: the exact, ordered key
/// lists the wallet datum must carry. The configuration of each script (the
/// allowed addresses, the budget, the fee cap) is part of its hash, so the keys
/// pin the whole policy; the mutable `Data` of stateful scripts is left to them.
pub type PolicyApproval {
  spenders: List<ScriptHash>,
  depositors: List<ScriptHash>,
}

/// The validator parameters, grouped.
pub type AdminConfig {
  /// Policy ID of the policy Settings NFT (read as a reference input).
  policy_settings_policy: PolicyId,
  /// Asset name of the policy Settings NFT.
  policy_settings_token_name: AssetName,
  /// Asset name of the wallet NFT.
  wallet_token_name: AssetName,
  /// The human quorum (2 of 3), required to close the wallet.
  quorum: Credential,
  /// Where a closed wallet's funds must go.
  recovery: Address,
}

/// What a transaction asks the admin to approve.
type Actions {
  /// Output indexes of wallet outputs whose datum must match the approval.
  configured: List<Int>,
  /// Wallet inputs being closed.
  closed: List<Input>,
}

/// Whether the transaction is a wallet action the SAFI admin approves.
pub fn validate(config: AdminConfig, self: Transaction) -> Bool {
  let Actions { configured, closed } = collect_actions(config, self)
  and {
    !list.is_empty(configured) || !list.is_empty(closed),
    list.is_empty(configured) || configured_as_approved(
      config,
      configured,
      self,
    ),
    list.is_empty(closed) || closed_to_recovery(config, closed, self),
  }
}

/// The wallet NFT of `input`, if it sits at a script holding its own NFT.
fn is_wallet_input(input: Input, wallet_token_name: AssetName) -> Bool {
  when input.output.address.payment_credential is {
    Script(hash) -> has_nft(input.output.value, hash, wallet_token_name)
    _ -> False
  }
}

fn collect_actions(config: AdminConfig, self: Transaction) -> Actions {
  let spends = self.inputs
    |> list.filter(
        fn(input) { is_wallet_input(input, config.wallet_token_name) },
      )
    |> list.map(
        fn(input) {
          expect Some(raw) = pairs.get_first(
            self.redeemers,
            transaction.Spend(input.output_reference),
          )
          expect action: wallet.SpendRedeemer = raw
          Pair(input, action)
        },
      )
  let updated = list.filter_map(
    spends,
    fn(pair) {
      when pair.2nd is {
        wallet.UpdatePermissions { out_ix } -> Some(out_ix)
        _ -> None
      }
    },
  )
  let closed = list.filter_map(
    spends,
    fn(pair) {
      when pair.2nd is {
        wallet.Close -> Some(pair.1st)
        _ -> None
      }
    },
  )
  let minted = list.filter_map(
    self.redeemers,
    fn(pair) {
      when pair.1st is {
        transaction.Mint(policy) ->
          if quantity_of(self.mint, policy, config.wallet_token_name) == 1 {
            expect action: wallet.MintRedeemer = pair.2nd
            when action is {
              wallet.Mint { out_ix } -> Some(out_ix)
              wallet.Burn -> None
            }
          } else {
            None
          }
        _ -> None
      }
    },
  )
  Actions { configured: list.concat(updated, minted), closed }
}

/// The approved policy, read from the policy Settings reference input. Fails
/// when the instance is missing or a change is still pending.
pub fn approved_policy(config: AdminConfig, self: Transaction) -> PolicyApproval {
  let datum = get_settings_datum(
    self,
    config.policy_settings_policy,
    config.policy_settings_token_name,
  )
  expect None = datum.next
  expect approval: PolicyApproval = datum.current
  approval
}

/// Whether a wallet datum carries exactly the approved scripts, in order.
pub fn matches_approval(
  datum: wallet.WalletDatum,
  approval: PolicyApproval,
) -> Bool {
  pairs.keys(datum.spenders) == approval.spenders && pairs.keys(
    datum.depositors,
  ) == approval.depositors
}

fn configured_as_approved(
  config: AdminConfig,
  out_ixs: List<Int>,
  self: Transaction,
) -> Bool {
  let approval = approved_policy(config, self)
  list.all(
    out_ixs,
    fn(out_ix) {
      expect Some(Output { datum: InlineDatum(raw), .. }) = list.at(
        self.outputs,
        out_ix,
      )
      expect datum: wallet.WalletDatum = raw
      matches_approval(datum, approval)
    },
  )
}

fn closed_to_recovery(
  config: AdminConfig,
  closed: List<Input>,
  self: Transaction,
) -> Bool {
  // Everything the closed wallets held, minus their NFTs (burned by Close):
  // lovelace and every native token, such as a stablecoin.
  let held =
    list.foldl(
      closed,
      assets.zero,
      fn(input, acc) {
        expect Script(wallet_hash) = input.output.address.payment_credential
        assets.merge(acc, input.output.value)
          |> assets.add(wallet_hash, config.wallet_token_name, -1)
      },
    )
  let recovered =
    list.foldl(
      self.outputs,
      assets.zero,
      fn(output, acc) {
        if output.address == config.recovery {
          assets.merge(acc, output.value)
        } else {
          acc
        }
      },
    )
  and {
    authorization.is_authorized(
      config.quorum,
      self.extra_signatories,
      self.withdrawals,
    ),
    list.all(
      assets.flatten(held),
      fn(asset) {
        let (policy, name, quantity) = asset
        quantity_of(recovered, policy, name) >= quantity
      },
    ),
  }
}
