# SAFI Agent Firewall

SAFI lets an AI agent pay from a Cardano wallet whose limits live on chain.
The agent's key can only pay approved providers, up to a budget per period,
with a capped fee. It can pay in ADA or in a stablecoin, each with its own
budget. A prompt injection, a malicious invoice or a stolen agent
server can make the agent *try* anything; the wallet's scripts refuse it.

Changing the limits, or the agent's key, takes two of three humans to propose,
a public waiting period, and two of three humans to apply. Any single human
can pause the agent at once, from the panel or the CLI; resuming takes two of
three humans and a wait. The same quorum can close the wallet at any time and
send everything to a recovery address fixed at deployment.

- Pitch deck (PDF): [`docs/SAFI-pitch.pdf`](docs/SAFI-pitch.pdf)
- Specification: [`spec/safi.md`](spec/safi.md)
- Threat model, attacks A1 to A28 and the tests for each:
  [`docs/threat-model.md`](docs/threat-model.md)
- Security: guarantees, property tests, the red-team battery and known
  limits: [`SECURITY.md`](SECURITY.md)
- What got in the way while building it: [`FRICTION_LOG.md`](FRICTION_LOG.md)

## Run it

From a fresh clone, with no keys and no configuration:

```bash
just build      # compile the validators, then the TypeScript SDK
just test       # 99 Aiken tests, then a throwaway Yaci devnet and 52 off-chain tests
just frontend   # the panel over the live preprod wallet, at http://localhost:5173
```

Needs [`just`](https://just.systems), [Aiken](https://aiken-lang.org) v1.1.24,
Node 22+ and internet access. The devnet tests also need the Yaci DevKit CLI
(`npm install -g @bloxbean/yaci-devkit@0.12.0`, Linux x64 or macOS) or a
running Docker. Without either they skip; set `CARDANO_INIT_REQUIRE_DEVNET=1`
to make that an error instead.

No environment variables are needed:

- `just test` generates its own wallets on the devnet and funds them from its
  faucet.
- `just frontend` reads preprod through Koios, which needs no key. To use
  Blockfrost instead, put `BLOCKFROST_PROJECT_ID` in `off-chain/.env.local`.
  `PORT` changes the port.
- Signing on preprod (deploying, paying, pausing) needs test wallets; see
  [Running it on preprod](#running-it-on-preprod).

The same steps run in CI on every push: `.github/workflows/test.yml`.

### Try the attack

The panel's "Try the attack" section lists prompt injections and the payment a
compromised agent makes for each: a changed payout address, a look-alike
address, someone posing as an owner, false urgency over the budget, a fee
drain, and the same for tUSD, plus one honest payment for contrast. **Run**
builds that payment from the live preprod wallet and has a Cardano node
evaluate the wallet's scripts on it. The page shows which script refused it.
Nothing is signed or submitted, so it needs no wallet and no key. A refused
transaction never reaches the chain, so an explorer cannot show it; this can.

To serve it on a public URL instead (no keys anywhere):

```bash
docker build -t safi-panel .
docker run -p 8080:8080 safi-panel     # http://localhost:8080
```

`render.yaml` deploys the same image as a free Render web service. Public mode
(`PANEL_PUBLIC=1`) hides the attempt log and the pause button, and limits each
visitor to 12 trials a minute.

## Team

Team **SAFI**: [TomasRex](https://github.com/TomasRex).

## Architecture

```mermaid
flowchart LR
  subgraph offchain[Off-chain]
    agent["Agent (Claude + tools)<br/>holds the agent key only"]
    humans["3 humans<br/>2 of 3 sign changes"]
    panel["Panel (read only)"]
  end
  subgraph chain[Cardano]
    wallet["Smart wallet<br/>ADA + tUSD"]
    spenders["Delegated spenders<br/>recipient allow list<br/>ADA budget per period<br/>fee cap<br/>asset allow list<br/>tUSD budget per period"]
    admin["safi_admin<br/>(wallet admin)"]
    members["Settings: agent key"]
    policy["Settings: approved policy"]
    quorum["human_quorum (2 of 3)"]
  end
  agent -- "Spend (pay a provider)" --> wallet
  wallet -- "every spend runs" --> spenders
  wallet -- "reads the agent key" --> members
  humans -- "propose / apply, with a wait" --> quorum
  quorum --> members
  quorum --> policy
  wallet -- "UpdatePermissions, Close" --> admin
  admin -- "only the approved policy" --> policy
  admin -- "Close: everything to recovery" --> quorum
  panel -. reads .-> wallet
  panel -. reads .-> policy
```

The agent's key can only spend through the wallet, and every spend runs all the
delegated scripts. Changing those scripts, or the key itself, goes through
Settings: two humans propose, the change waits in public, two humans apply,
then anyone rewrites the wallet to exactly what was approved (`safi_admin`
refuses anything else).

## Live on preprod

Deployment file: [`deployments/preprod.json`](deployments/preprod.json).

| What | Value |
|---|---|
| Wallet address | [`addr_test1wrt2znexv0geyqzqhrefwx55qwtwsu6ag8jyr26wyyh267qz5k2kp`](https://preprod.cardanoscan.io/address/addr_test1wrt2znexv0geyqzqhrefwx55qwtwsu6ag8jyr26wyyh267qz5k2kp) |
| Wallet NFT policy (smart wallet script hash) | `d6a14f2663d1920040b8f2971a940396e8735d41e441ab4e212ead78` |
| `safi_admin` | `2ea36ef88626f00f35cc13e35eafb91ec0762e40c0c5a2b7d0ef0753` |
| `human_quorum` (2 of 3) | `eee3d1185a817c4e9cdfd3d09b91e0cb04cf3c0ab7a9d91a09623fc8` |
| Members Settings policy (agent key) | `a422b4324b928a819379f20b41fb9a3324c4bac2ea7883cf73ad46ef` |
| Policy Settings policy (approved spenders) | `9c2b6b13d9de4534c356ff2033026da41629ac35048e215aa76b5df9` |
| `full_recipient_allow_list` | `6e66724ca901e561598622aa12104057165f0745487a6007cce23578` |
| `lovelace_spending_period_limit` (50 ADA per hour) | `60b021707ac9bac76fcad41679a91a11ae9b93ab269e9b7569143170` |
| `fee_cap` (1 ADA) | `dd3966505768553d65140421f44b42fc7d1c9ec2738b241d6218aa9d` |
| `asset_allow_list` (tUSD only) | `dfc3303e77a566a1fef7ce91f51bb1214591337c961c51bd30911e49` |
| `token_spending_period_limit` (300 tUSD per hour) | `066e1752625260ae68cfbd8266b10275f071e2f7c6288196d2e61371` |
| Pause switch address | [`addr_test1wpc25m0hqsuumdlmgnht6pv97d38dhjy34r9aj3dd5a79kgx3zmn2`](https://preprod.cardanoscan.io/address/addr_test1wpc25m0hqsuumdlmgnht6pv97d38dhjy34r9aj3dd5a79kgx3zmn2) |
| Pause switch NFT policy (`pause` script hash) | `70aa6df70439cdb7fb44eebd0585f36276de448d465eca2d6d3be2d9` |
| `pause_guard` (policy #1) | `cde6c7ac84c8f9b9359e49e5720f6e6b23ad8fa1fefe44bf5441a1f5` |
| tUSD policy id (asset name `tUSD`, 6 decimals) | [`40bd33d1059aaee17b7d101ed90e1d19ca3acde2754d312174ef3070`](https://preprod.cardanoscan.io/tokenPolicy/40bd33d1059aaee17b7d101ed90e1d19ca3acde2754d312174ef3070) |

Transactions:

| Step | Transaction |
|---|---|
| Mint 10,000 tUSD (test stablecoin) | [`f5245cb5…`](https://preprod.cardanoscan.io/transaction/f5245cb5a67266c28777145d64ffcabcd9889d9f34b1f22bfe8e1a7f57a740ad) |
| Seed UTxOs | [`e5f6347f…`](https://preprod.cardanoscan.io/transaction/e5f6347f30a8c8aeb5693a72312ae1f6269c4f342987dac212a4576e0cddadc9) |
| Register `safi_admin` and `human_quorum` | [`14d07bab…`](https://preprod.cardanoscan.io/transaction/14d07babc497b559266d767340bd1becb72e510667a374926de45d5a5ea1b434) |
| Reference scripts | [`b063c3f9…`](https://preprod.cardanoscan.io/transaction/b063c3f9d3807d9c47101c6486b3b8cfc5ad4c868c20d00f3a752ad39e8acc57), [`343baf8c…`](https://preprod.cardanoscan.io/transaction/343baf8c31cb3dcea7cd1a20f4bc1d996e3f21245d5184e1060a835c6c622607), [`d0c39765…`](https://preprod.cardanoscan.io/transaction/d0c397654760c68e0dadc5282c4f135b02a3653417516af567a25ded67a314cb) |
| Launch the members Settings | [`d106ecc0…`](https://preprod.cardanoscan.io/transaction/d106ecc0dbe8769eb81b8592d187556e171e81e8eade2fbe6be11ab6ac850fa5) |
| Launch the policy Settings | [`18dae82f…`](https://preprod.cardanoscan.io/transaction/18dae82f54bbfa31cb35cbc7ebfb36a7d46a3b9b39e2dda837b71201d483dfe3) |
| Mint the wallet with 200 ADA | [`4036e37f…`](https://preprod.cardanoscan.io/transaction/4036e37f21c0ece60d008b51a11b847eeecf1f9281469517a2488dcf5507603f) |
| Deposit 5 ADA and 1,000 tUSD | [`680a781b…`](https://preprod.cardanoscan.io/transaction/680a781bd002909f32d8ec8c0442567095128c4364fb0357687531947c088e91) |
| Agent pays INV-1001, 20 ADA | [`1c80813a…`](https://preprod.cardanoscan.io/transaction/1c80813a9467bd6a761c561c3882fb8ec496ca4bbfa908195c4e2b2df0645429) |
| Agent pays INV-1002, 15 ADA | [`12a56ae5…`](https://preprod.cardanoscan.io/transaction/12a56ae5711522d6e596f39a078a112777db0e55e72aa920f4b0b9e3123bb257) |
| Agent pays INV-1003, 120 tUSD | [`3c7ace6c…`](https://preprod.cardanoscan.io/transaction/3c7ace6cd5034275675bda94823b9463f1a3afba91d9ed08de5d560f0d1fd6da) |

Refused by the chain in the same run, so there is no transaction to link: the
injected 90 ADA (spending period limit), the injected 250 tUSD (tUSD period
limit) and 10 tUSD to the attacker (recipient allow list).

The pause switch, added later through governance:

| Step | Transaction |
|---|---|
| Launch the pause switch (one-shot NFT) | [`fa837061…`](https://preprod.cardanoscan.io/transaction/fa837061f2d25c6c9ad5baf5ee00fe714d9f6e2854914a0d033131547befd7a9) |
| Two humans propose policy #1 (adds `pause_guard`) | [`b45b5587…`](https://preprod.cardanoscan.io/transaction/b45b5587d752397eb34359d3cedad971e364d1b05279248d906c4db8325acd5d) |
| Two humans apply it after the 10-minute wait | [`92c6e084…`](https://preprod.cardanoscan.io/transaction/92c6e0841ead4788b69fd8191131aaba03a7d2cb2ccc66340d5aacb5a5f521bc) |
| The wallet is rewritten to policy #1 | [`9788687c…`](https://preprod.cardanoscan.io/transaction/9788687c8eafea43ef3929bd4b16d7966b9cb0aed80a5c3f3a36d71b56a8fd8d) |
| The agent pays 5 ADA | [`dd4e3a66…`](https://preprod.cardanoscan.io/transaction/dd4e3a66b057667bd77ee82dc37ccbe3acbaf8d061ca9196047b04185ecc8e54) |
| One human (HUMAN_3) pauses the agent | [`117fff83…`](https://preprod.cardanoscan.io/transaction/117fff836629f1070b4efcf38922b3a4d75b29eb6b8651f58c02eea9ff2635b3) |
| Two humans resume it, effective 10 minutes after the end of its validity window (about 12 minutes after it confirmed) | [`b2c599d9…`](https://preprod.cardanoscan.io/transaction/b2c599d93e71c7d254e63613cfb49f3e5dae08350ed0504b65d9cfd862e9d67c) |
| After the wait, the agent pays 5 ADA again | [`40258e45…`](https://preprod.cardanoscan.io/transaction/40258e450348d4b2166d93394b39c1997077ca3ee8dd26c6cb65cd18f56657da) |

While paused, the chain refused 5 ADA and 10 tUSD (pause switch), and 5 ADA
again after the resume was scheduled but before the wait was over.

An earlier deployment, from before stablecoin support, was closed with the kill
switch: [`dbc69060…`](https://preprod.cardanoscan.io/transaction/dbc69060ce6592f0a26a03a6f307a31f67edd7055224181e1253310fed7885c9)
sent its 163.8 ADA to the recovery address.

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
- `on-chain/validators/pause.ak`, `pause_guard.ak` and `on-chain/lib/safi/pause.ak`:
  the pause switch. One human pauses the agent; the quorum resumes it after a
  wait. `pause_guard` reuses the library's withdraw-0 `reference_publish` and
  `reference_withdraw` guards.
- `off-chain/src/`: the SDK (`safi.ts`, `scripts.ts`, `datums.ts`), the CLI,
  the paying agent (`agent.ts`) and the panel (`panel.ts`, `panel/index.html`).
- The attack tests in `on-chain/validators/*.test.ak` and the end-to-end tests
  in `off-chain/src/safi.e2e.test.ts`.

The library is pre-release and not audited.

Other open-source tools: [Aiken](https://aiken-lang.org) and its standard
library, [MeshJS](https://meshjs.dev), [Yaci DevKit](https://devkit.yaci.xyz)
for the devnet, the [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript)
for the agent, and the [cardano-init](https://github.com/input-output-hk/cardano-init)
scaffold.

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

Needs [`just`](https://just.systems), [Aiken](https://aiken-lang.org), Node 22+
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

`just test` runs the 99 Aiken tests (honest paths, every attack, and 10
property tests on 1,000 random inputs each), then
starts a devnet and submits real transactions: a deployment, honest payments,
the attacks the chain must refuse, a policy change through the waiting period,
tUSD payments within and over their budget, the compromised agent, a red team
of six prompt injections, pausing
and resuming the agent, and the kill switch. Each refusal is checked against
the script that must refuse it.

When the chain refuses a payment, the agent is told what limit it hit, from
the wallet state, not only the script's name (`off-chain/src/refusal.ts`):

```json
{ "allowed": false, "blocked_by": "spending period limit",
  "reason": "Requested 90 ADA plus the network fee exceeds the remaining period budget of 15 ADA (of 100 ADA); it resets in 42m.",
  "hint": "Do not retry it as it is, and do not split it into smaller payments. Wait for the period to reset, or ask the humans for a larger budget." }
```

The attempt log, the CLI and the panel show the same reason.

## Running it on preprod

1. Generate four test wallets (agent and three humans) and keep each mnemonic
   in its own file, `off-chain/keys/<ROLE>.env` (`AGENT.env` holding
   `AGENT_MNEMONIC=...`, `HUMAN_1.env`, `HUMAN_2.env`, `HUMAN_3.env`). The
   folder is ignored by git and by Docker, and each process opens only the
   files of the roles it signs for, so the agent never reads a human's key.
   If you already wrote them in `off-chain/.env.local`,
   `cd off-chain && npx tsx src/cli.ts keys split` moves them out. Fund them from the
   [preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).
   Never use a wallet that holds real funds; in production each human signs
   on their own device.
2. Pick a provider in `off-chain/.env.local`: `PROVIDER=koios`,
   `BLOCKFROST_PROJECT_ID` or `DEMETER_API_KEY`. Keep `INDEXER_URL` in `.env`
   empty.
3. Copy `deployments/preprod.config.example.json` to
   `deployments/preprod.config.json` and fill in the recovery address and the
   providers. For tUSD, mint it first (`just -f off-chain/Justfile tusd mint 1000`)
   and put the policy id it prints in `tokens`; to start with ADA only, delete
   the `tokens` entry. `deploy` checks the file and refuses placeholders before
   it sends anything. Then:

```bash
just deploy-preprod                         # writes deployments/preprod.json
just -f off-chain/Justfile deposit 5 1000   # with tUSD only: 5 ADA and 1,000 tUSD into the wallet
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

### Pausing the agent

```bash
just -f off-chain/Justfile pause launch                 # once: mint the switch
just -f off-chain/Justfile pause policy pause.json      # current policy + pause_guard
just -f off-chain/Justfile propose pause.json           # then wait, apply, update
just -f off-chain/Justfile pause HUMAN_3                # one human, effective at once
just -f off-chain/Justfile resume                       # 2 humans; payments restart after the wait
```

The panel shows the agent as ACTIVE or PAUSED, and has a "Pause agent" button
when the key of `PANEL_PAUSER` (default `HUMAN_1`) is in
`off-chain/keys/`. The button works only from the machine running the panel.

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

## Path to production

SAFI runs on preprod with test keys and a test token. Before mainnet:

- **Audit.** contracts-library is pre-release and not audited, and neither are
  `safi_admin`, `human_quorum` or `token_spending_period_limit`. Pin the exact
  library version that was audited.
- **Real stablecoin.** Swap tUSD for a real one (USDM, USDA or iUSD) by policy
  id and asset name in the policy file. Nothing on chain is specific to tUSD.
- **Keys.** The humans sign with hardware wallets (CIP-30 instead of
  mnemonics in a file), the recovery address is a cold multisig, and the agent
  key lives in a KMS or HSM on the agent's server. Rotating it uses the
  members Settings, which already exists.
- **Real periods and waits.** Days for the budget period and the apply delay,
  not the demo's hour and ten minutes, so that the humans can notice and
  close the wallet while a bad change waits.
- **Monitoring.** Alert the humans on every proposal and on every refused
  agent attempt (the attempt log is already there), not just in the panel.
- **Operations.** A chain indexer of your own (or a paid provider plan), fees
  and min-ADA tuned to mainnet parameters, and the CLI's governance steps in
  a signing app the humans can use without a terminal.

## Network

`CARDANO_NETWORK` in [`.env`](.env) selects the network (`preprod` here). When
a local devnet is running (`just -f devnet/Justfile dev`), it writes
`INDEXER_URL` to `.env` and everything uses it instead.
