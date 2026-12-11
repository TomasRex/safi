# SAFI threat model

The agent is assumed compromised: a prompt injection, a malicious invoice or a
stolen server can make it sign anything. One human key may also be stolen. SAFI
holds if the chain refuses every transaction below. Each attack has a unit test
in `on-chain/validators/` (the `aiken check` suite) and, where marked **e2e**,
a transaction submitted to a Yaci devnet in `off-chain/src/safi.e2e.test.ts`,
whose rejection is checked against the script that must refuse it.

| # | Attack | Refused by | Tests |
|---|---|---|---|
| A1 | Pay an address outside the provider list, alone or split with an honest output | `full_recipient_allow_list` | `a1_*`, e2e |
| A2 | Pay an approved payment key with the attacker's stake key | `full_recipient_allow_list` (full address) | `a2_*` |
| A3 | Exceed the period budget in one payment, across payments, or by understating the new state | `lovelace_spending_period_limit` | `a3_*`, e2e |
| A4 | A validity interval across two periods, to charge the older one | `lovelace_spending_period_limit` | `a4_*` |
| A5 | Charge a period that is already over | `lovelace_spending_period_limit` | `a5_*` |
| A6 | Burn funds through an inflated fee | `fee_cap` | `a6_*`, e2e |
| A7 | Move lovelace out as a certificate deposit or a treasury donation | `full_recipient_allow_list` | `a7_*` |
| A8 | Drop a spender from the wallet during a spend, or skip its withdraw-0 | smart wallet `Spend` | `a8_*` |
| A9 | The agent rewrites the wallet's permissions | `safi_admin` (the agent's key is not the admin) | `a9_*`, e2e |
| A10 | Update the wallet to a policy the humans never approved (other keys, a dropped spender, an extra depositor) | `safi_admin` | `a10_*` |
| A11 | Prove approval with a fake Settings UTxO, or none | `safi_admin` (Settings found by its NFT) | `a11_*` |
| A12 | Update the wallet while a change is pending, even to the current policy | `safi_admin` (`next == None`) | `a12_*`, e2e |
| A13 | One human proposes a change alone | `human_quorum` | `a13_*`, e2e |
| A14 | Apply a change before its waiting period ends | Settings (`next_apply`) | `a14_*`, e2e |
| A15 | Rotate the agent key with no wait | Settings of the members | `a15_*`, e2e |
| A16 | One human, or no quorum at all, closes the wallet | `human_quorum`, `safi_admin` | `a16_*` |
| A17 | Close the wallet to another address, or skim part of the funds, ADA or tokens | `safi_admin` (recovery fixed at deployment, every asset counted) | `a17_*`, e2e |
| A18 | Park funds at the wallet address without the NFT | smart wallet `Spend` | `a18_*` |
| A19 | Pay more of a stablecoin than its budget, at once or split over payments | `token_spending_period_limit` | `a19_*`, e2e |
| A20 | Understate the stablecoin spent so far, stretch the validity over two periods, or leave it unbounded | `token_spending_period_limit` | `a20_*` |
| A21 | Pay the stablecoin to an address outside the provider list | `full_recipient_allow_list` (it checks every output, whatever it carries) | `a21_*`, e2e |
| A22 | Move a token the policy does not list, such as another token the wallet holds | `asset_allow_list` | `a22_*` |
| A23 | Rewrite a budget's stored state (say, a huge negative spend) in a permissions update | smart wallet `UpdatePermissions` (kept spenders keep their `Data`; added ones are published, which checks an empty state) | `registration_needs_an_empty_state` |

| A24 | Pay while paused, before the resume time, with no lower bound, without showing the pause switch, or with a look-alike switch (alone or next to the real one) | `pause_guard` (reads only the NFT of its own pause policy) | `a24_*`, e2e |
| A25 | The agent resumes itself, or "pauses" to an unpaused state | `pause` (resume needs the human quorum; pause can only set paused) | `a25_*`, e2e |
| A26 | One human resumes, or the quorum resumes with no wait or straight to unpaused | `pause` | `a26_*` |
| A27 | Someone outside the humans pauses, or the switch's NFT leaves its address | `pause` | `a27_*` |
| A28 | Drain ADA through dust: many tiny stablecoin payments, each carrying the minimum ADA an output needs | `lovelace_spending_period_limit` (the ADA that rides with a token counts against the ADA budget) | `a28_*` |

A stablecoin payment also pays some ADA (every output carries a minimum), and
that ADA still counts against the lovelace budget.

## What SAFI does not cover

- **Paying an approved provider for nothing.** The agent can still waste the
  period budget on approved providers. The budget bounds that loss; the
  attempt log makes it visible.
- **Two stolen human keys.** The quorum is the root of trust, and two keys
  are the quorum. The waiting period makes a malicious change public before
  it applies, and the third human can pause the agent alone, at once. But
  closing the wallet takes two signatures, so the third human cannot close it
  alone, and the attacker's quorum can resume the agent after the wait.
- **Denial of service.** A compromised agent can stop paying. Funds stay safe.
  One stolen human key can also keep the agent paused (pausing again cancels
  a resume); that stops payments but moves no funds, and the quorum can still
  close the wallet.
- **The libraries.** contracts-library is pre-release and not audited; SAFI
  pins v0.2.0 on both sides.
