//// Test fixtures: a SAFI wallet as the unit and attack tests see it. Every
//// hash is a fixed dummy value; only the relations between them matter.

use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Lovelace, add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletConfig,
  WalletDatum} as wallet_types
use contracts_library/smart_wallet/withdrawal_scripts/lovelace_spending_period_limit_logic.{
  SpendingPeriodState,
} as period_logic
use safi/admin.{AdminConfig, PolicyApproval}

// ------------------------------------------------------------------ actors

pub const agent: VerificationKeyHash =
  #"a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1"

pub const human_1: VerificationKeyHash =
  #"01010101010101010101010101010101010101010101010101010101"

pub const human_2: VerificationKeyHash =
  #"02020202020202020202020202020202020202020202020202020202"

pub const human_3: VerificationKeyHash =
  #"03030303030303030303030303030303030303030303030303030303"

pub const outsider: VerificationKeyHash =
  #"0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e"

pub fn humans() -> List<VerificationKeyHash> {
  [human_1, human_2, human_3]
}

pub const quorum_threshold = 2

// ----------------------------------------------------------------- scripts

pub const wallet_hash: ScriptHash =
  #"5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a"

pub const admin_hash: ScriptHash =
  #"ad0dad0dad0dad0dad0dad0dad0dad0dad0dad0dad0dad0dad0dad0d"

pub const quorum_hash: ScriptHash =
  #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

pub const allow_list_hash: ScriptHash =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

/// The allow list after a governed change (one more provider).
pub const new_allow_list_hash: ScriptHash =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

pub const period_limit_hash: ScriptHash =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

pub const fee_cap_hash: ScriptHash =
  #"f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"

pub const policy_settings_policy: ScriptHash =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

pub const members_settings_policy: ScriptHash =
  #"3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e"

pub const fake_settings_policy: ScriptHash =
  #"666666666666666666666666666666666666666666666666666666ff"

pub const settings_token_name = "settings"

pub const wallet_token_name = "safi"

// ------------------------------------------------------------- parameters

/// Budget per period: 100 ADA.
pub const max_spend: Lovelace = 100_000_000

/// Demo period: 10 minutes.
pub const interval_ms = 600_000

/// Fee cap per transaction: 1 ADA.
pub const max_fee: Lovelace = 1_000_000

/// A time inside the period that ends at `period_end`.
pub const now = 1_765_400_100_000

/// End of the `[start, end)` period that contains `now`.
pub const period_end = 1_765_400_400_000

// --------------------------------------------------------------- addresses

pub const provider_a_key: VerificationKeyHash =
  #"aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000"

pub const provider_a_stake: VerificationKeyHash =
  #"aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111"

pub const provider_b_key: VerificationKeyHash =
  #"bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000"

pub const attacker_key: VerificationKeyHash =
  #"deaddeaddeaddeaddeaddeaddeaddeaddeaddeaddeaddeaddeaddead"

pub const attacker_stake: VerificationKeyHash =
  #"dead1111dead1111dead1111dead1111dead1111dead1111dead1111"

pub const recovery_key: VerificationKeyHash =
  #"ec0eec0eec0eec0eec0eec0eec0eec0eec0eec0eec0eec0eec0eec0e"

/// Approved provider A: payment key with its own stake key.
pub fn provider_a() -> Address {
  address.from_verification_key(provider_a_key)
    |> address.with_delegation_key(provider_a_stake)
}

/// Approved provider B: enterprise address.
pub fn provider_b() -> Address {
  address.from_verification_key(provider_b_key)
}

pub fn attacker() -> Address {
  address.from_verification_key(attacker_key)
}

/// Provider A's payment key with the attacker's stake key (A2).
pub fn provider_a_with_attacker_stake() -> Address {
  Address {
    payment_credential: VerificationKey(provider_a_key),
    stake_credential: Some(Inline(VerificationKey(attacker_stake))),
  }
}

pub fn recovery() -> Address {
  address.from_verification_key(recovery_key)
}

pub fn allowed() -> List<Address> {
  [provider_a(), provider_b()]
}

pub fn wallet_address() -> Address {
  address.from_script(wallet_hash)
}

pub fn admin_config() -> AdminConfig {
  AdminConfig {
    policy_settings_policy,
    policy_settings_token_name: settings_token_name,
    wallet_token_name,
    quorum: Script(quorum_hash),
    recovery: recovery(),
  }
}

// ------------------------------------------------------------------ datums

/// The canonical `Data` of a stateless delegated script.
pub fn stateless() -> Data {
  let zero: Data = 0
  zero
}

pub fn period_state(period: Int, acc_spend: Int) -> Data {
  let state: Data = SpendingPeriodState { period, acc_spend }
  state
}

/// The wallet datum SAFI deploys: three spenders, no depositors.
pub fn wallet_datum(period: Data) -> WalletDatum {
  WalletDatum {
    spenders: [
      Pair(allow_list_hash, stateless()),
      Pair(period_limit_hash, period),
      Pair(fee_cap_hash, stateless()),
    ],
    depositors: [],
  }
}

/// The same wallet with the allow list swapped for its governed successor.
pub fn wallet_datum_new_allow_list(period: Data) -> WalletDatum {
  WalletDatum {
    spenders: [
      Pair(new_allow_list_hash, stateless()),
      Pair(period_limit_hash, period),
      Pair(fee_cap_hash, stateless()),
    ],
    depositors: [],
  }
}

pub fn approval() -> PolicyApproval {
  PolicyApproval {
    spenders: [allow_list_hash, period_limit_hash, fee_cap_hash],
    depositors: [],
  }
}

pub fn new_approval() -> PolicyApproval {
  PolicyApproval {
    spenders: [new_allow_list_hash, period_limit_hash, fee_cap_hash],
    depositors: [],
  }
}

// ------------------------------------------------------------------- UTxOs

pub fn out_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    output_index: index,
  }
}

pub fn wallet_value(lovelace: Lovelace) {
  from_lovelace(lovelace) |> add(wallet_hash, wallet_token_name, 1)
}

pub fn wallet_output(lovelace: Lovelace, datum: WalletDatum) -> Output {
  let raw: Data = datum
  Output {
    address: wallet_address(),
    value: wallet_value(lovelace),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

pub const wallet_ref_index = 0

pub fn wallet_input(lovelace: Lovelace, datum: WalletDatum) -> Input {
  Input {
    output_reference: out_ref(wallet_ref_index),
    output: wallet_output(lovelace, datum),
  }
}

pub fn pay(to: Address, lovelace: Lovelace) -> Output {
  Output {
    address: to,
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn settings_input(
  policy: ScriptHash,
  current: Data,
  next: Option<Data>,
  next_apply: Option<Int>,
) -> Input {
  let datum: Data = SettingsDatum { current, next, next_apply }
  Input {
    output_reference: out_ref(9),
    output: Output {
      address: address.from_script(policy),
      value: from_lovelace(2_000_000) |> add(policy, settings_token_name, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

/// The policy Settings reference input with `current` approved and nothing
/// pending.
pub fn policy_settings(current: PolicyApproval) -> Input {
  let raw: Data = current
  settings_input(policy_settings_policy, raw, None, None)
}

/// The members Settings reference input: the agent alone, 1 of 1.
pub fn members_settings() -> Input {
  let config: Data = WalletConfig { members: [agent], threshold: 1 }
  settings_input(members_settings_policy, config, None, None)
}

// ------------------------------------------------------------ transactions

/// The agent pays `amount` to `to` from a wallet holding `held`, valid in
/// `[lower, upper]`, moving the period state from `before` to `after`.
pub fn agent_payment(
  held: Lovelace,
  to: Address,
  amount: Lovelace,
  before: Data,
  after: Data,
  lower: Int,
  upper: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(held, wallet_datum(before))],
    reference_inputs: [members_settings()],
    outputs: [
      pay(to, amount),
      wallet_output(held - amount, wallet_datum(after)),
    ],
    fee: 300_000,
    extra_signatories: [agent],
    withdrawals: [
      Pair(Script(allow_list_hash), 0),
      Pair(Script(period_limit_hash), 0),
      Pair(Script(fee_cap_hash), 0),
    ],
    validity_range: interval.between(lower, upper),
  }
}

/// The agent pays 20 ADA to provider A, first spend of the period.
pub fn honest_payment() -> Transaction {
  agent_payment(
    500_000_000,
    provider_a(),
    20_000_000,
    period_state(0, 0),
    period_state(period_end, 20_000_000),
    now,
    now + 60_000,
  )
}

/// Whether the period limit accepts `tx`, as deployed by SAFI.
pub fn period_limit_ok(tx: Transaction) -> Bool {
  period_logic.validate_withdraw(
    tx,
    Script(wallet_hash),
    wallet_token_name,
    period_limit_hash,
    interval_ms,
    max_spend,
  )
}
