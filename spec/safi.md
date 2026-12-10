# SAFI Agent Firewall

SAFI lets an AI agent pay from a Cardano wallet whose limits are enforced by
the chain, not by the agent's prompt or its server. The agent holds a key that
can only pay approved providers, within a budget per period, with a capped fee.
Changing those limits takes two of three humans, a public waiting period, and
two of three humans again. The same quorum can close the wallet at any time and
send everything to a recovery address fixed at deployment.

## Actors

- **Agent**: an off-chain service with one payment key. It signs payments.
- **Humans**: three keys. Any two form the quorum.
- **Providers**: the addresses the agent may pay (full addresses, stake part
  included).
- **Recovery**: the address a closed wallet's funds go to.

## Assets

- **Wallet NFT**: minted once by the smart wallet script, asset name `safi`.
  The UTxO holding it at the wallet address is the wallet.
- **Members Settings NFT** and **Policy Settings NFT**: one per Settings
  instance, each identifying the UTxO that holds its current value and any
  pending change.

## Scripts

Reused from [contracts-library](https://github.com/input-output-hk/contracts-library)
(v0.2.0, precompiled in `@contracts-library/meshjs`):

| Script | Role in SAFI |
|---|---|
| Smart wallet | Holds the funds. `Spend` needs the members read from the members Settings (the agent, 1 of 1) and runs every delegated spender. `Mint`, `UpdatePermissions` and `Close` need the admin credential, which SAFI sets to `safi_admin`. |
| Settings (untyped) | Two instances. **Members** holds `WalletConfig { members: [agent], threshold: 1 }`. **Policy** holds `PolicyApproval { spenders, depositors }`. Both use `human_quorum` as `propose_auth` and `apply_auth`, with an `apply_delay`. |
| `full_recipient_allow_list` | Every output of a spend goes to an approved provider or back to the wallet. |
| `lovelace_spending_period_limit` | At most `max_spend` lovelace leaves the wallet per period of `interval_ms`. State: `SpendingPeriodState { period, acc_spend }`. |
| `fee_cap` | The transaction fee is at most `max_fee`. |
| `asset_allow_list` | Only with stablecoins: only the listed tokens may leave the wallet (ADA is not a token here and is governed by the scripts above). |

Written for SAFI (`on-chain/validators/`):

| Script | Parameters | Rule |
|---|---|---|
| `human_quorum` | `humans`, `threshold` | Withdraw-0: at least `threshold` distinct `humans` signed (the library's `members_signed`). Deployed as 2 of 3. |
| `safi_admin` | policy Settings policy and token name, wallet token name, `quorum`, `recovery` | Withdraw-0 admin of the smart wallet. See below. |
| `token_spending_period_limit` | wallet, wallet token name, token `policy` and `asset_name`, `interval`, `max_spend` | Withdraw-0 spender: at most `max_spend` units of one token leave the wallet per period. Same rule and state as `lovelace_spending_period_limit` (whose types and helpers it reuses), counting the token instead of lovelace. Registration requires an empty state. One per token. |

### Pause switch

A softer kill switch than `Close`: it stops the agent and keeps the wallet.

| Script | Parameters | Rule |
|---|---|---|
| `pause` | `seed`, `humans`, `quorum`, `delay` | Mint: one-shot NFT `pause`, at the script's own address, state `{ paused: False, resume_at: None }`. Spend `Pause`: one of `humans` signs; the new state is `{ paused: True, resume_at: None }`. Spend `Resume`: the state was paused, `quorum` authorizes, and the new state is `{ paused: True, resume_at: Some(t) }` with `t >= upper bound + delay`. The NFT never leaves the address. |
| `pause_guard` | wallet, wallet token name, `pause_policy` | Withdraw-0 spender, stateless: the transaction shows exactly one reference input holding the `pause` NFT, and at its lower bound the agent is active (not paused, or `resume_at` reached). |

One human pauses at once; resuming takes the quorum and a public wait
(`delay` is the deployment's `apply_delay`), and any human can pause again
during it. A wallet obeys the switch once its policy includes `pause_guard`,
which is added like any policy change.

### Stablecoins

A policy may list tokens, each with its own budget per period. The wallet then
has, after the three lovelace scripts, `asset_allow_list` with those tokens
and one `token_spending_period_limit` per token. All budgets share the period.
A token payment carries about 2 ADA, which counts against the lovelace budget;
the recipient list applies to it like to any output. On preprod the token is
tUSD, a test stablecoin SAFI mints itself (`off-chain/src/tusd.ts`: a native
script policy signed by the first human, 6 decimals), standing in for a real
one such as USDM.

### `safi_admin`

The wallet is parameterized by its admin, so the admin cannot know the wallet's
hash. It recognises wallet inputs by shape: a UTxO at `Script(h)` holding the
NFT `h.safi`. For every such input it decodes the spend redeemer, and it also
looks at wallet mints. It approves a transaction only if it has at least one
wallet action and:

- **`Mint{out_ix}` and `UpdatePermissions{out_ix}`**: the datum at `out_ix` has
  exactly the spender and depositor keys of the policy Settings' current
  value, and that Settings has no pending change (`next == None`). The policy
  Settings is read as a reference input identified by its NFT.
- **`Close`**: the quorum credential is invoked, and the recovery address
  receives at least everything the closed wallet inputs held (lovelace and
  every token, the burned wallet NFT aside).
- Anything else fails.

Each spender's configuration (the provider list, the budget, the fee cap) is
part of its script hash, so the key lists pin the whole policy.

## Transactions

| Transaction | Signed by | Checks |
|---|---|---|
| Deploy | a human | Register the withdraw-0 scripts, publish reference scripts, launch both Settings, mint the wallet with the approved policy. |
| Pay | agent | Wallet `Spend`, members Settings as reference input, every spender invoked. The fee comes from the wallet; the agent adds no inputs. Validity interval inside one period. |
| Deposit | anyone | Wallet `Deposit`, value only grows. |
| Propose | 2 of 3 humans | Settings propose: new value, `next_apply >= upper + apply_delay`. |
| Apply | 2 of 3 humans | Settings apply after `next_apply`. |
| Update | anyone | Wallet `UpdatePermissions` to the applied policy (deregisters removed spenders, registers new ones). |
| Close | 2 of 3 humans | Wallet `Close`, NFT burned, everything to recovery. |
| Pause | 1 human | `pause` spend `Pause`. Every later payment fails `pause_guard`. |
| Resume | 2 of 3 humans | `pause` spend `Resume`; payments restart after the wait. |

Applying a change takes the quorum too (the default chosen for the open
question in the plan), so a single stolen human key can neither propose nor
apply.

## Invariants

1. Only the agent can move funds out, and only through every spender.
2. A spend pays only approved providers, within the period budget and fee cap,
   and moves only listed tokens, each within its own budget.
3. The wallet's spenders change only to a set two humans proposed, that waited
   `apply_delay` in public, and that two humans applied.
4. No wallet update is accepted while a policy change is pending.
5. The agent key changes only the same way, through the members Settings.
6. Two humans can always close the wallet; its funds go only to recovery.
7. Any one human can pause the agent at once; only the quorum, after a wait,
   can resume it.

The attacks each invariant answers are in
[`docs/threat-model.md`](../docs/threat-model.md).
