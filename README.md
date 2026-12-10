# SAFI Agent Firewall

SAFI lets an AI agent pay from a Cardano wallet whose limits live on chain.
The agent's key can only pay approved providers, up to a budget per period,
with a capped fee. It can pay in ADA or in a stablecoin, each with its own
budget. A prompt injection, a malicious invoice or a stolen agent
server can make the agent *try* anything; the wallet's scripts refuse it.

Changing the limits, or the agent's key, takes two of three humans to propose,
a public waiting period, and two of three humans to apply. The same quorum can
close the wallet at any time and send everything to a recovery address fixed at
deployment.

- Specification: [`spec/safi.md`](spec/safi.md)
- Threat model, attacks A1 to A23 and the tests for each:
  [`docs/threat-model.md`](docs/threat-model.md)

## What is reused from contracts-library

SAFI is built on IOG's [contracts-library](https://github.com/input-output-hk/contracts-library)
(beta, v0.2.0, pinned on both sides: `input-output-hk/contracts-library-aiken`
in `on-chain/aiken.toml` and `@contracts-library/meshjs` in
`off-chain/package.json`). Reused as is, precompiled in the npm package:

| From contracts-library | Used for |
|---|---|
| Smart wallet (`Spend`, `Deposit`, `UpdatePermissions`, `Close`, `Mint`, `Burn`) | The wallet that holds the funds and runs every delegated script on a spend |
| `full_recipient_allow_list` | Only approved providers (full address, stake part included) |
| `lovelace_spending_period_limit` | The budget per period |
| `fee_cap` | The fee cap |
| `asset_allow_list` | With stablecoins: only the listed tokens may leave the wallet |
| `lovelace_spending_period_limit` types and logic, `withdrawal` helpers (Aiken) | The state and rule of SAFI's token budget |
| Settings (untyped), propose / apply with `apply_delay` | Two instances: the agent key (members) and the approved policy |
| `checks.members_signed`, `withdraw_zero.accept_registration`, `settings/utils`, `authorization` (Aiken) | Inside SAFI's own validators |
| Mesh parts for the wallet and Settings (`@contracts-library/meshjs`) | Transaction building in `off-chain/src/safi.ts` |

Written for SAFI:

- `on-chain/validators/safi_admin.ak` and `on-chain/lib/safi/admin.ak`: the
  wallet's admin. It allows a permissions update or a mint only to the exact
  policy approved in Settings with no change pending, and a close only with
  the quorum and only to the recovery address.
- `on-chain/validators/human_quorum.ak`: 2 of 3 humans as a withdraw-0 script,
  used as the Settings propose and apply credential and as the close quorum.
- `on-chain/validators/token_spending_period_limit.ak` and
  `on-chain/lib/safi/token_limit.ak`: a budget per period for one native token,
  such as a stablecoin. contracts-library limits lovelace per period but has
  no such limit for tokens.
- `off-chain/src/tusd.ts`: tUSD, the test stablecoin used on preprod.
- `off-chain/src/`: the SDK (`safi.ts`, `scripts.ts`, `datums.ts`), the CLI,
  the paying agent (`agent.ts`) and the panel (`panel.ts`, `panel/index.html`).
- The attack tests in `on-chain/validators/*.test.ak` and the end-to-end tests
  in `off-chain/src/safi.e2e.test.ts`.

The library is pre-release and not audited.

## Layout

```
safi/
├── on-chain/      Aiken: safi_admin, human_quorum, attack tests
├── off-chain/     MeshJS SDK, CLI, agent, panel, end-to-end tests
├── devnet/        Yaci DevKit: throwaway devnet for `just test`
├── blueprint/     CIP-57 blueprint (built, not committed)
├── deployments/   Deployment files per network
├── spec/          Protocol specification
└── docs/          Threat model
```

The project was generated with [cardano-init](https://github.com/input-output-hk/cardano-init);
`AGENTS.md` describes how its components connect.

## Quick start

Needs [`just`](https://just.systems), [Aiken](https://aiken-lang.org), Node 20+
and, for the end-to-end tests, either the Yaci DevKit CLI
(`npm install -g @bloxbean/yaci-devkit`, Linux or macOS) or Docker.

On Windows, install [Git for Windows](https://git-scm.com) and run `just` from
the project root or a component folder, in PowerShell, cmd or Git Bash. The
Justfiles run their recipes with Git's bash there (`scripts/windows-sh.cmd`
finds it next to `git.exe`), and the devnet runs in Docker.

```bash
just build    # blueprint first, then the off-chain library
just test     # on-chain tests, then a throwaway devnet and the end-to-end tests
```

`just test` runs the 64 Aiken tests (honest paths and every attack), then
starts a devnet and submits real transactions: a deployment, honest payments,
the attacks the chain must refuse, a policy change through the waiting period,
tUSD payments within and over their budget, the compromised agent, and the
kill switch. Each refusal is checked against the
script that must refuse it.

## Running it on preprod

1. Generate four test wallets (agent and three humans) and put their
   mnemonics in `off-chain/.env.local`, following `off-chain/.env.example`.
   Fund them from the [preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).
   Never use a wallet that holds real funds.
2. Pick a provider in the same file: `PROVIDER=koios`, `BLOCKFROST_PROJECT_ID`
   or `DEMETER_API_KEY`. Keep `INDEXER_URL` in `.env` empty.
3. Copy `deployments/preprod.config.example.json` to
   `deployments/preprod.config.json` and fill in the recovery address and the
   providers. Then:

```bash
just deploy-preprod                         # writes deployments/preprod.json
just -f off-chain/Justfile invoices         # the demo inbox, one invoice injected
just -f off-chain/Justfile agent            # Claude pays the invoices
just -f off-chain/Justfile agent --no-llm   # or a fully compromised scripted agent
just frontend                               # http://localhost:5173
```

The agent calls Claude with two tools, `read_invoices` and `pay`. Sign in with
`ant auth login` or set `ANTHROPIC_API_KEY` in `off-chain/.env.local`.
`--compromised` tells the model to obey instructions inside invoices, to show
what happens when the agent itself is taken over. Every attempt, paid or
refused, goes to `off-chain/logs/agent-attempts.jsonl`, which the panel shows.

Governance from the CLI (`SIGNERS` picks the humans, default `HUMAN_1,HUMAN_2`):

```bash
just -f off-chain/Justfile propose new-policy.json   # 2 humans; starts the wait
just -f off-chain/Justfile apply                     # 2 humans, after the wait
just -f off-chain/Justfile update                    # rewrite the wallet to it
just -f off-chain/Justfile close                     # kill switch
```

### Stablecoins (tUSD)

Preprod has no official stablecoin, so SAFI mints a test one, tUSD (6
decimals, issued by `HUMAN_1`). Adding it to a deployed wallet is a normal
policy change, so it goes through the quorum and the wait:

```bash
just -f off-chain/Justfile tusd mint 10000                    # HUMAN_1 mints tUSD
just -f off-chain/Justfile tusd policy 300 tusd-policy.json   # current policy + 300 tUSD per period
just -f off-chain/Justfile propose tusd-policy.json           # then wait, apply, update
just -f off-chain/Justfile deposit 5 1000                     # 5 ADA and 1,000 tUSD
just -f off-chain/Justfile pay <address> 120 tUSD
```

After that, `invoices` adds an invoice billed in tUSD, with its own injected
instruction, and the panel shows the tUSD balance and budget.

## Network

`CARDANO_NETWORK` in [`.env`](.env) selects the network (`preprod` here). When
a local devnet is running (`just -f devnet/Justfile dev`), it writes
`INDEXER_URL` to `.env` and everything uses it instead.
