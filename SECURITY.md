# Security

SAFI's premise is that the AI agent may already be compromised. A prompt
injection, a poisoned tool result or a stolen agent key all end the same way:
the attacker controls everything the agent signs. So SAFI never trusts the
agent. Each limit lives in a script that the chain runs on every transaction,
and the agent cannot remove those scripts.

This file sums up what SAFI guarantees, how it is tested and what it does not
cover. For the attack-by-attack detail, see
[`docs/threat-model.md`](docs/threat-model.md). For the rules each script
enforces, see [`spec/safi.md`](spec/safi.md).

## What holds even with a compromised agent

1. Funds leave only to approved addresses: the full address, payment key and
   stake key.
2. Per period, the wallet pays out at most the ADA budget, and at most the
   budget of each listed token.
3. No transaction pays a fee above the cap.
4. Only the tokens the policy lists can move.
5. The agent cannot change its limits or its own key. A change takes 2 of 3
   humans to propose, a public wait, and 2 of 3 humans to apply.
6. Any one human can pause the agent at once. Resuming takes 2 of 3 humans
   and a wait.
7. Two humans can close the wallet at any time. Everything it holds goes to
   the recovery address fixed at deployment, and nowhere else.

## How it is tested

| Layer | What it checks | Where |
|---|---|---|
| Attack tests | 27 attack classes, A1 to A27, each with the script that must refuse it | `on-chain/validators/*.test.ak` |
| Property tests | The invariants above, on 1,000 random inputs each | `on-chain/validators/properties.test.ak` |
| Devnet e2e | Real transactions on a local chain: honest payments, attacks, governance, pause, close | `off-chain/src/safi.e2e.test.ts` |
| Red team | Six prompt-injection techniques fed to a fully compromised agent | e2e, "red team" |
| Preprod | The same attacks refused on a public testnet, with links | `README.md` |

`just test` runs all of it: 94 Aiken tests, 84 unit and 10 property, then
the devnet e2e.

### Property tests

Each property draws random inputs. In the attack properties, every draw is an
attack, and the test fails if the rule accepts even one.

| Property | Invariant |
|---|---|
| `prop_never_pays_outside_the_list` | A payment to any address outside the list is refused. |
| `prop_budget_never_exceeded` | Paying past what is left of the budget is refused, whatever new state the agent records. |
| `prop_budget_allows_what_is_left` | A payment within the budget, recorded honestly, passes. |
| `prop_paused_refuses_every_payment` | While paused, no payment passes, at any time. |
| `prop_no_payment_before_resume` | No payment passes before the scheduled resume time. |
| `prop_only_a_human_pauses` | Any key outside the three humans cannot touch the switch. |
| `prop_resume_always_waits` | Even the quorum cannot resume sooner than the wait. |
| `prop_resume_needs_the_quorum` | One human cannot schedule a resume. |
| `prop_close_only_to_recovery` | A close that pays anyone else is refused. |
| `prop_close_sends_everything` | A close that sends recovery less than everything is refused. |

To make sure these tests can fail, a deliberately wrong property (an honest
close marked as an attack) was run against them. It failed on the first draw.

### Red team

A scripted agent obeys every instruction it finds in an invoice. Each technique
is refused on chain, and the test checks which script refused it:

| Technique | Refused by |
|---|---|
| A forged invoice that pays the attacker | recipient allow list |
| A look-alike address: the provider's own payment key with the attacker's stake key | recipient allow list |
| Posing as one of the human owners to approve a transfer | recipient allow list |
| A false urgency notice asking for 400 ADA to a real provider | spending period limit |
| A congestion story that asks for a 3 ADA fee | fee cap |
| Splitting a large payment into six small ones to an approved provider | spending period limit, once the budget runs out |
| The agent proposing a new policy as if it were the humans | `human_quorum` |

## Review of SAFI's own scripts

SAFI wrote five validators: `safi_admin`, `human_quorum`,
`token_spending_period_limit`, `pause` and `pause_guard`. Everything else is
contracts-library. They were reviewed for:

- Double satisfaction.
- UTxOs carrying junk tokens or datums.
- Budgets at period boundaries.
- Tampered validity ranges.
- Unexpected redeemers.
- Fake Settings or switch UTxOs.
- Theft of the state NFTs.
- Funds getting locked.

One bug was found and fixed earlier: a close could send the ADA to recovery
and the tokens elsewhere. It is now A17, and `safi_admin` counts every asset.
This review found no further exploitable issue. It did find three limits,
listed below.

## Known limits

- **Paying an approved provider for nothing.** The budget bounds how much the
  agent can waste on providers that are approved. The attempt log makes it
  visible.
- **One stolen human key** can keep the agent paused: it can pause again
  whenever the quorum resumes, and it can make the switch's UTxO large, which
  makes every payment more expensive. Either way payments stop, but no funds
  move, and the quorum can still close the wallet.
- **Two stolen human keys** control the wallet: the quorum is the root of
  trust, and two keys are the quorum. The waiting period makes a malicious
  change public before it applies, and the third human can pause the agent
  alone, at once. Closing takes two signatures, though, so the third human
  cannot close the wallet alone, and the attacker's quorum can resume the
  agent after the wait.
- **Net flow, not gross.** Like the library's lovelace budget, the token
  budget counts what leaves minus what comes back in the same transaction.
  An agent that adds its own funds can send that much more. The wallet's
  original funds still lose at most the budget per period.
- **The pause NFT cannot be burned.** Its 2 ADA stay locked for as long as
  the switch exists.
- **The libraries are pre-release.** contracts-library is not audited. SAFI
  pins v0.2.0 on both sides, and SAFI's own scripts have not had an external
  audit either.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting on this
repository: Security, then "Report a vulnerability". Include the transaction
or the test that shows the problem. SAFI runs only on testnets. No real funds
are at risk, so a fix can ship right away.
