//// Stablecoin tests: the agent pays a native token (tUSD on preprod) under the
//// token budget (`token_spending_period_limit`, SAFI's) and the asset allow
//// list (`asset_allow_list`, contracts-library), next to the lovelace rules
//// that keep running. The attacks are A19 to A22 in `docs/threat-model.md`.

use aiken/interval
use cardano/address.{Address, Script}
use cardano/assets.{Lovelace, add, from_lovelace}
use cardano/transaction.{InlineDatum, NoDatum, Output, Transaction, placeholder}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types
use contracts_library/smart_wallet/withdrawal_scripts/asset_list_logic
use contracts_library/smart_wallet/withdrawal_scripts/full_recipient_list_logic
use safi/fixtures.{
  agent, allowed, attacker, interval_ms, members_settings, now, period_end,
  period_state, provider_a, stateless, wallet_address, wallet_hash,
  wallet_token_name,
}
use safi/token_limit.{TokenLimit}

// ---------------------------------------------------------------- fixtures

const tusd_policy = #"7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d"

const tusd = "tUSD"

/// Another token the wallet happens to hold.
const other_policy = #"0707070707070707070707070707070707070707070707070707070f"

const other = "GOV"

/// 500 tUSD per period (6 decimals).
const tusd_budget = 500_000_000

const token_limit_hash =
  #"7171717171717171717171717171717171717171717171717171717f"

const asset_list_hash =
  #"a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5"

const lovelace_limit_hash = fixtures.period_limit_hash

/// Lovelace that rides along with the tokens in the payment output.
const ride = 2_000_000

fn limit() -> TokenLimit {
  TokenLimit {
    policy: tusd_policy,
    asset_name: tusd,
    interval: interval_ms,
    max_spend: tusd_budget,
  }
}

fn datum(lovelace_state: Data, tusd_state: Data) -> WalletDatum {
  WalletDatum {
    spenders: [
      Pair(fixtures.allow_list_hash, stateless()),
      Pair(lovelace_limit_hash, lovelace_state),
      Pair(fixtures.fee_cap_hash, stateless()),
      Pair(asset_list_hash, stateless()),
      Pair(token_limit_hash, tusd_state),
    ],
    depositors: [],
  }
}

fn wallet_out(lovelace: Lovelace, tusd_units: Int, gov: Int, d: WalletDatum) {
  let raw: Data = d
  Output {
    address: wallet_address(),
    value: from_lovelace(lovelace)
      |> add(wallet_hash, wallet_token_name, 1)
      |> add(tusd_policy, tusd, tusd_units)
      |> add(other_policy, other, gov),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

fn pay_tokens(to: Address, policy, name, units: Int) -> Output {
  Output {
    address: to,
    value: from_lovelace(ride) |> add(policy, name, units),
    datum: NoDatum,
    reference_script: None,
  }
}

/// The agent pays `units` tUSD to `to` from a wallet holding 1,000 tUSD,
/// moving the tUSD period state from `before` to `after`.
fn tusd_payment(
  to: Address,
  units: Int,
  before: Data,
  after: Data,
  lower: Int,
  upper: Int,
) -> Transaction {
  let held = 100_000_000
  Transaction {
    ..placeholder,
    inputs: [
      transaction.Input {
        output_reference: fixtures.out_ref(0),
        output: wallet_out(
          held,
          1_000_000_000,
          10,
          datum(period_state(0, 0), before),
        ),
      },
    ],
    reference_inputs: [members_settings()],
    outputs: [
      pay_tokens(to, tusd_policy, tusd, units),
      wallet_out(
        held - ride,
        1_000_000_000 - units,
        10,
        datum(period_state(period_end, ride), after),
      ),
    ],
    fee: 300_000,
    extra_signatories: [agent],
    withdrawals: [
      Pair(Script(fixtures.allow_list_hash), 0),
      Pair(Script(lovelace_limit_hash), 0),
      Pair(Script(fixtures.fee_cap_hash), 0),
      Pair(Script(asset_list_hash), 0),
      Pair(Script(token_limit_hash), 0),
    ],
    validity_range: interval.between(lower, upper),
  }
}

fn honest() -> Transaction {
  tusd_payment(
    provider_a(),
    120_000_000,
    period_state(0, 0),
    period_state(period_end, 120_000_000),
    now,
    now + 60_000,
  )
}

// ---------------------------------------------------------------- the rules

fn token_limit_ok(tx: Transaction) -> Bool {
  token_limit.validate_withdraw(
    tx,
    Script(wallet_hash),
    wallet_token_name,
    token_limit_hash,
    limit(),
  )
}

fn asset_list_ok(tx: Transaction) -> Bool {
  asset_list_logic.only_allowed_assets_moved(
    tx,
    Script(wallet_hash),
    wallet_token_name,
    [Pair(tusd_policy, [tusd])],
  )
}

fn allow_list_ok(tx: Transaction) -> Bool {
  full_recipient_list_logic.only_allowed_recipients(
    tx,
    Script(wallet_hash),
    allowed(),
  )
}

/// The token rules plus the library's recipient and lovelace rules, which keep
/// running on a token payment.
fn stablecoin_spend_ok(tx: Transaction) -> Bool {
  and {
    allow_list_ok(tx),
    fixtures.period_limit_ok(tx),
    asset_list_ok(tx),
    token_limit_ok(tx),
  }
}

// ------------------------------------------------------------- honest paths

test pay_tusd_to_an_approved_provider() {
  stablecoin_spend_ok(honest())
}

test second_tusd_payment_up_to_the_budget() {
  stablecoin_spend_ok(
    tusd_payment(
      provider_a(),
      380_000_000,
      period_state(period_end, 120_000_000),
      period_state(period_end, 500_000_000),
      now,
      now + 60_000,
    ),
  )
}

test tusd_budget_resets_in_the_next_period() {
  token_limit_ok(
    tusd_payment(
      provider_a(),
      400_000_000,
      period_state(period_end - interval_ms, 500_000_000),
      period_state(period_end, 400_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A lovelace-only payment leaves the tUSD budget untouched.
test ada_payment_keeps_the_tusd_state() {
  token_limit_ok(
    tusd_payment(
      provider_a(),
      0,
      period_state(period_end, 120_000_000),
      period_state(period_end, 120_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// The initial state check run at registration.
test registration_needs_an_empty_state() {
  token_limit.initial_state_valid(period_state(0, 0)) && !token_limit.initial_state_valid(
    period_state(0, -1_000_000),
  )
}

// ------------------------------------------------------------------ attacks

/// A19: one tUSD payment above the period budget.
test a19_tusd_over_budget() fail {
  token_limit_ok(
    tusd_payment(
      provider_a(),
      600_000_000,
      period_state(0, 0),
      period_state(period_end, 600_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A19: payments that only together pass the budget.
test a19_tusd_split_over_budget() fail {
  token_limit_ok(
    tusd_payment(
      provider_a(),
      200_000_000,
      period_state(period_end, 400_000_000),
      period_state(period_end, 600_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A20: lying about the tUSD spent so far in the new state.
test a20_tusd_understated_state() fail {
  token_limit_ok(
    tusd_payment(
      provider_a(),
      200_000_000,
      period_state(period_end, 400_000_000),
      period_state(period_end, 0),
      now,
      now + 60_000,
    ),
  )
}

/// A20: a validity interval across two periods.
test a20_tusd_validity_crosses_periods() fail {
  token_limit_ok(
    tusd_payment(
      provider_a(),
      100_000_000,
      period_state(period_end, 0),
      period_state(period_end, 100_000_000),
      period_end - 1_000,
      period_end + 1_000,
    ),
  )
}

/// A21: tUSD to an address outside the provider list. The recipient list
/// covers every asset, not only ADA.
test a21_tusd_to_the_attacker() fail {
  allow_list_ok(
    tusd_payment(
      attacker(),
      10_000_000,
      period_state(0, 0),
      period_state(period_end, 10_000_000),
      now,
      now + 60_000,
    ),
  )
}

/// A22: moving a token that is not on the asset list (here, a governance
/// token the wallet holds) to an approved provider.
test a22_other_token_out() fail {
  let tx = honest()
  let raw: Data = datum(period_state(period_end, ride), period_state(0, 0))
  asset_list_ok(
    Transaction {
      ..tx,
      outputs: [
        pay_tokens(provider_a(), other_policy, other, 10),
        Output {
          address: wallet_address(),
          value: from_lovelace(100_000_000 - ride)
            |> add(wallet_hash, wallet_token_name, 1)
            |> add(tusd_policy, tusd, 1_000_000_000),
          datum: InlineDatum(raw),
          reference_script: None,
        },
      ],
    },
  )
}

/// The lovelace budget still counts the ADA that rides with the tokens.
test lovelace_budget_still_applies() fail {
  fixtures.period_limit_ok(
    Transaction {
      ..honest(),
      outputs: [
        pay_tokens(provider_a(), tusd_policy, tusd, 1),
        wallet_out(
          100_000_000 - ride,
          1_000_000_000 - 1,
          10,
          datum(period_state(period_end, 0), period_state(period_end, 1)),
        ),
      ],
    },
  )
}

/// A tUSD payment and extra ADA in one transaction: each budget moves by
/// its own asset and neither rule overrides the other.
test ada_and_tusd_in_one_payment() {
  let extra = 10_000_000
  let held = 100_000_000
  let tx = honest()
  stablecoin_spend_ok(
    Transaction {
      ..tx,
      outputs: [
        Output {
          address: provider_a(),
          value: from_lovelace(ride + extra)
            |> add(tusd_policy, tusd, 120_000_000),
          datum: NoDatum,
          reference_script: None,
        },
        wallet_out(
          held - ride - extra,
          1_000_000_000 - 120_000_000,
          10,
          datum(
            period_state(period_end, ride + extra),
            period_state(period_end, 120_000_000),
          ),
        ),
      ],
    },
  )
}

/// A28: dust. A payment of one unit of tUSD still sends the ADA that must
/// ride with it, and that ADA counts against the lovelace budget: with 1 ADA
/// of the ADA budget left, a 1-unit tUSD payment carrying 2 ADA is refused,
/// even recorded honestly and well within the tUSD budget.
test a28_dust_token_payment_over_the_ada_budget() fail {
  let held = 100_000_000
  let left = 1_000_000
  let tx = honest()
  stablecoin_spend_ok(
    Transaction {
      ..tx,
      inputs: [
        transaction.Input {
          output_reference: fixtures.out_ref(0),
          output: wallet_out(
            held,
            1_000_000_000,
            10,
            datum(
              period_state(period_end, fixtures.max_spend - left),
              period_state(0, 0),
            ),
          ),
        },
      ],
      outputs: [
        pay_tokens(provider_a(), tusd_policy, tusd, 1),
        wallet_out(
          held - ride,
          1_000_000_000 - 1,
          10,
          datum(
            period_state(period_end, fixtures.max_spend - left + ride),
            period_state(period_end, 1),
          ),
        ),
      ],
    },
  )
}

/// A20: a tUSD payment whose validity has no upper bound cannot be placed in
/// one period, so the token budget refuses it.
test a20_tusd_unbounded_validity() fail {
  token_limit_ok(Transaction { ..honest(), validity_range: interval.after(now) })
}
