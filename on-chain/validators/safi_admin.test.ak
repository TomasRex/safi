//// Unit tests for `safi_admin` and `human_quorum`. Attack tests that compose
//// these with the reused contracts-library scripts live in `attacks.test.ak`.

use cardano/address.{Script}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{Transaction, placeholder}
use contracts_library/authorization
use contracts_library/smart_wallet/types as wallet
use human_quorum
use safi/fixtures.{
  admin_config, agent, approval, human_1, human_2, human_3, new_approval,
  outsider, pay, period_state, policy_settings, quorum_hash, recovery,
  settings_input, wallet_datum, wallet_datum_new_allow_list, wallet_hash,
  wallet_input, wallet_output, wallet_token_name,
}
use safi_admin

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

fn run_quorum(tx: Transaction) -> Bool {
  human_quorum.human_quorum.withdraw(
    fixtures.humans(),
    fixtures.quorum_threshold,
    Void,
    Script(quorum_hash),
    tx,
  )
}

// --------------------------------------------------------- UpdatePermissions

const held = 500_000_000

/// Swap the allow list for the approved successor, keeping the period state.
fn update_tx(
  new_datum: wallet.WalletDatum,
  settings: transaction.Input,
) -> Transaction {
  let redeemer: Data = wallet.UpdatePermissions { out_ix: 0 }
  let state = period_state(fixtures.period_end, 20_000_000)
  Transaction {
    ..placeholder,
    inputs: [wallet_input(held, wallet_datum(state))],
    reference_inputs: [settings],
    outputs: [wallet_output(held, new_datum)],
    redeemers: [
      Pair(
        transaction.Spend(fixtures.out_ref(fixtures.wallet_ref_index)),
        redeemer,
      ),
    ],
    withdrawals: [Pair(Script(fixtures.admin_hash), 0)],
  }
}

fn new_wallet_datum() {
  wallet_datum_new_allow_list(period_state(fixtures.period_end, 20_000_000))
}

test update_to_the_approved_policy() {
  run_admin(update_tx(new_wallet_datum(), policy_settings(new_approval())))
}

/// A10: the new datum is not the one the humans approved.
test a10_update_to_an_unapproved_policy() fail {
  run_admin(update_tx(new_wallet_datum(), policy_settings(approval())))
}

/// A10: dropping a spender (here `fee_cap`) is also a different policy.
test a10_update_dropping_a_spender() fail {
  let datum = wallet.WalletDatum {
    spenders: [
      Pair(fixtures.new_allow_list_hash, fixtures.stateless()),
      Pair(
        fixtures.period_limit_hash,
        period_state(fixtures.period_end, 20_000_000),
      ),
    ],
    depositors: [],
  }
  run_admin(update_tx(datum, policy_settings(new_approval())))
}

/// A10: adding a depositor the humans never approved.
test a10_update_adding_a_depositor() fail {
  let datum = wallet.WalletDatum {
    ..new_wallet_datum(),
    depositors: [Pair(fixtures.allow_list_hash, fixtures.stateless())],
  }
  run_admin(update_tx(datum, policy_settings(new_approval())))
}

/// A11: a Settings UTxO under another policy proves nothing.
test a11_update_with_a_fake_settings() fail {
  let raw: Data = new_approval()
  let fake = settings_input(fixtures.fake_settings_policy, raw, None, None)
  run_admin(update_tx(new_wallet_datum(), fake))
}

/// A11: no Settings reference input at all.
test a11_update_without_settings() fail {
  run_admin(
    Transaction {
      ..update_tx(new_wallet_datum(), policy_settings(new_approval())),
      reference_inputs: [],
    },
  )
}

/// A12: the change is still pending (proposed, not applied).
test a12_update_with_a_pending_proposal() fail {
  let current: Data = approval()
  let next: Data = new_approval()
  let pending = settings_input(
    fixtures.policy_settings_policy,
    current,
    Some(next),
    Some(fixtures.now),
  )
  run_admin(update_tx(new_wallet_datum(), pending))
}

/// A12: even re-asserting the current policy is refused while a change is
/// pending, so a pending revocation cannot be raced.
test a12_update_to_current_policy_while_pending() fail {
  let current: Data = approval()
  let next: Data = new_approval()
  let pending = settings_input(
    fixtures.policy_settings_policy,
    current,
    Some(next),
    Some(fixtures.now),
  )
  let datum = wallet_datum(period_state(fixtures.period_end, 20_000_000))
  run_admin(update_tx(datum, pending))
}

/// A decoy "wallet" (another script holding a token of the same name) does
/// not hide the real wallet's update from the check.
test update_checked_despite_a_decoy_wallet() fail {
  let decoy_hash = #"de0cde0cde0cde0cde0cde0cde0cde0cde0cde0cde0cde0cde0cde0c"
  let decoy = transaction.Input {
    output_reference: fixtures.out_ref(5),
    output: transaction.Output {
      ..wallet_output(2_000_000, new_wallet_datum()),
      address: address.from_script(decoy_hash),
      value: from_lovelace(2_000_000) |> add(decoy_hash, wallet_token_name, 1),
    },
  }
  let decoy_redeemer: Data = wallet.UpdatePermissions { out_ix: 1 }
  let base = update_tx(new_wallet_datum(), policy_settings(approval()))
  run_admin(
    Transaction {
      ..base,
      inputs: [decoy, ..base.inputs],
      outputs: [
        wallet_output(held, new_wallet_datum()),
        wallet_output(held, wallet_datum(period_state(0, 0))),
      ],
      redeemers: [
        Pair(transaction.Spend(fixtures.out_ref(5)), decoy_redeemer),
        ..base.redeemers
      ],
    },
  )
}

// -------------------------------------------------------------------- Mint

fn mint_tx(datum: wallet.WalletDatum) -> Transaction {
  let redeemer: Data = wallet.Mint { out_ix: 0 }
  Transaction {
    ..placeholder,
    reference_inputs: [policy_settings(approval())],
    outputs: [wallet_output(held, datum)],
    mint: from_asset(wallet_hash, wallet_token_name, 1),
    redeemers: [Pair(transaction.Mint(wallet_hash), redeemer)],
  }
}

test mint_with_the_approved_policy() {
  run_admin(mint_tx(wallet_datum(period_state(0, 0))))
}

test mint_with_an_unapproved_policy() fail {
  run_admin(mint_tx(wallet_datum_new_allow_list(period_state(0, 0))))
}

// ------------------------------------------------------------------- Close

fn close_tx(
  signers: List<ByteArray>,
  to: address.Address,
  amount: Int,
) -> Transaction {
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
    extra_signatories: signers,
    withdrawals: [
      Pair(Script(quorum_hash), 0),
      Pair(Script(fixtures.admin_hash), 0),
    ],
  }
}

test close_to_recovery_with_quorum() {
  let tx = close_tx([human_1, human_3], recovery(), held)
  run_admin(tx) && run_quorum(tx)
}

/// A16: one human cannot close: the quorum script refuses.
test a16_close_with_one_human() fail {
  run_quorum(close_tx([human_2], recovery(), held))
}

/// A16: without the quorum withdrawal the admin refuses.
test a16_close_without_quorum_invocation() fail {
  let tx = close_tx([human_1, human_2], recovery(), held)
  run_admin(
    Transaction { ..tx, withdrawals: [Pair(Script(fixtures.admin_hash), 0)] },
  )
}

/// A17: closing pays someone other than the recovery address.
test a17_close_to_another_address() fail {
  run_admin(close_tx([human_1, human_2], fixtures.attacker(), held))
}

/// A17: recovery gets only part of the funds.
test a17_close_skimming_funds() fail {
  run_admin(close_tx([human_1, human_2], recovery(), held - 1))
}

/// A17: a wallet holding a stablecoin; the close sends the ADA to recovery
/// and the tokens elsewhere.
test a17_close_skimming_tokens() fail {
  let tx = close_tx([human_1, human_2], recovery(), held)
  let tusd = #"7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d"
  expect [input] = tx.inputs
  run_admin(
    Transaction {
      ..tx,
      inputs: [
        transaction.Input {
          ..input,
          output: transaction.Output {
            ..input.output,
            value: add(input.output.value, tusd, "tUSD", 1_000),
          },
        },
      ],
      outputs: [
        pay(recovery(), held),
        transaction.Output {
          ..pay(fixtures.attacker(), 2_000_000),
          value: from_lovelace(2_000_000) |> add(tusd, "tUSD", 1_000),
        },
      ],
    },
  )
}

/// The same close is accepted when the tokens go to recovery too.
test close_with_tokens_to_recovery() {
  let tx = close_tx([human_1, human_2], recovery(), held)
  let tusd = #"7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d"
  expect [input] = tx.inputs
  run_admin(
    Transaction {
      ..tx,
      inputs: [
        transaction.Input {
          ..input,
          output: transaction.Output {
            ..input.output,
            value: add(input.output.value, tusd, "tUSD", 1_000),
          },
        },
      ],
      outputs: [
        transaction.Output {
          ..pay(recovery(), held),
          value: from_lovelace(held) |> add(tusd, "tUSD", 1_000),
        },
      ],
    },
  )
}

// --------------------------------------------------------- everything else

/// A9: the agent's own signature never satisfies the admin credential.
test a9_agent_signature_is_not_the_admin() {
  !authorization.is_authorized(Script(fixtures.admin_hash), [agent], [])
}

/// The admin approves nothing outside Mint, UpdatePermissions and Close.
test admin_without_wallet_action() fail {
  run_admin(
    Transaction {
      ..placeholder,
      reference_inputs: [policy_settings(approval())],
      extra_signatories: [human_1, human_2, human_3],
    },
  )
}

/// A plain Spend is not an admin action either.
test admin_on_a_spend() fail {
  let redeemer: Data = wallet.Spend
  run_admin(
    Transaction {
      ..fixtures.honest_payment(),
      reference_inputs: [policy_settings(approval())],
      redeemers: [
        Pair(
          transaction.Spend(fixtures.out_ref(fixtures.wallet_ref_index)),
          redeemer,
        ),
      ],
    },
  )
}

test admin_accepts_registration() {
  safi_admin.safi_admin.publish(
    fixtures.policy_settings_policy,
    fixtures.settings_token_name,
    wallet_token_name,
    Script(quorum_hash),
    recovery(),
    Void,
    RegisterCredential {
      credential: Script(fixtures.admin_hash),
      deposit: Never,
    },
    placeholder,
  )
}

test admin_refuses_unregistration() fail {
  safi_admin.safi_admin.publish(
    fixtures.policy_settings_policy,
    fixtures.settings_token_name,
    wallet_token_name,
    Script(quorum_hash),
    recovery(),
    Void,
    UnregisterCredential {
      credential: Script(fixtures.admin_hash),
      refund: Never,
    },
    placeholder,
  )
}

// ------------------------------------------------------------ human_quorum

fn signed_by(signers: List<ByteArray>) -> Transaction {
  Transaction { ..placeholder, extra_signatories: signers }
}

test quorum_two_of_three() {
  run_quorum(signed_by([human_1, human_2])) && run_quorum(
    signed_by([human_2, human_3]),
  ) && run_quorum(signed_by([human_1, human_2, human_3]))
}

test quorum_one_of_three() fail {
  run_quorum(signed_by([human_3]))
}

test quorum_same_human_twice() fail {
  run_quorum(signed_by([human_1, human_1]))
}

test quorum_human_and_outsider() fail {
  run_quorum(signed_by([human_1, outsider]))
}

test quorum_agent_and_human() fail {
  run_quorum(signed_by([agent, human_2]))
}
