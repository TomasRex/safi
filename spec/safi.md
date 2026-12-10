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

Written for SAFI (`on-chain/validators/`):

| Script | Parameters | Rule |
|---|---|---|
| `human_quorum` | `humans`, `threshold` | Withdraw-0: at least `threshold` distinct `humans` signed (the library's `members_signed`). Deployed as 2 of 3. |
| `safi_admin` | policy Settings policy and token name, wallet token name, `quorum`, `recovery` | Withdraw-0 admin of the smart wallet. See below. |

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
  receives at least the lovelace held by the closed wallet inputs.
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

Applying a change takes the quorum too (the default chosen for the open
question in the plan), so a single stolen human key can neither propose nor
apply.

## Invariants

1. Only the agent can move funds out, and only through every spender.
2. A spend pays only approved providers, within the period budget and fee cap.
3. The wallet's spenders change only to a set two humans proposed, that waited
   `apply_delay` in public, and that two humans applied.
4. No wallet update is accepted while a policy change is pending.
5. The agent key changes only the same way, through the members Settings.
6. Two humans can always close the wallet; its funds go only to recovery.

The attacks each invariant answers are in
[`docs/threat-model.md`](../docs/threat-model.md).
