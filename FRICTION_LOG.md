# Friction log

What got in our way while building SAFI with cardano-init, contracts-library,
MeshJS and Yaci on Windows, with Demeter for preprod. Each entry says what
happened and what we did about it.

## cardano-init

- **No `git init` when a parent folder is a repo.** The home folder of the
  machine we used was itself a git repository, so cardano-init saw a repo
  above the new project and skipped `git init`. The first commit has to come
  from cardano-init, so we regenerated with
  `GIT_CEILING_DIRECTORIES=<parent of the project>`. A warning (or a flag to
  force `git init`) would have saved the guess.
- **The Justfiles need `sh`.** On Windows, `just build` from PowerShell fails
  with "could not find the shell `sh`". We added `windows-shell` to each
  Justfile pointing to a small `scripts/windows-sh.cmd` that finds Git's bash
  next to `git.exe`. just resolves that path from the directory it was
  started in, not from the Justfile, so each component needs its own stub.
- **The devnet does not run on Windows.** The `@bloxbean/yaci-devkit` npm
  package installs on win32 but cannot start the node there. We run it in
  Docker (`node:22-bookworm`) from `devnet/scripts/devnet-test.sh`. Inside
  that image, the `NODE_VERSION` environment variable is read by Yaci as the
  cardano-node version to download, so it has to be unset first.

## contracts-library

- **No spending limit for native tokens.** The library caps lovelace per
  period (`lovelace_spending_period_limit`) and can restrict which tokens move
  (`asset_allow_list`), but nothing caps how much of a token leaves. For
  stablecoins we wrote `token_spending_period_limit`, reusing the library's
  state type, its withdraw-0 helpers and its publish handler, so it was about
  a hundred lines.
- **The admin cannot know the wallet's hash.** The smart wallet takes its
  admin as a parameter, so the admin script is hashed first and cannot be
  parameterised by the wallet. `safi_admin` recognises wallet inputs by shape
  (a script UTxO holding that script's `safi` NFT) instead.
- **Everything hangs off one hash.** The delegated scripts are parameterised
  by the wallet and the wallet by the admin, so changing any SAFI validator
  changes every address. To close an old deployment after a validator change
  we had to rebuild the old blueprint, close, and rebuild the new one.
- **The fee is fixed in advance.** The agent signs but adds no inputs (any
  change output to the agent would fail the recipient allow list), so the fee
  is paid from the wallet and must be set before building. A fixed 0.6 ADA
  stopped being enough once a policy had five delegated scripts instead of
  three; the fee now grows with the number of scripts.
- **Which script refused?** A failed spend reports a failing redeemer such as
  `Reward[3]`, indexed over the withdrawals sorted by hash. To tell the user
  "the recipient allow list refused it" we map that index back to the script
  (`off-chain/src/rejection.ts`).
- **Pre-release.** v0.2.0 is not audited, and the Aiken package and the npm
  package must be bumped together; we pin both.

## Our own mistake, caught by adding tokens

- `safi_admin`'s close check only counted lovelace going to the recovery
  address. With a stablecoin in the wallet, a close could have sent the
  tokens elsewhere. It now requires every asset to reach recovery, with a
  test for it (A17).

## Preprod, Demeter and the faucet

- **The Demeter endpoint format.** The console shows a host such as
  `https://cardano-preprod.blockfrost-m1.dmtr.host`, and the key goes in front
  of the host (`https://<key>.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`)
  and the path needs `/api/v0`. It took some trial to find. We added
  `DEMETER_URL` so the exact URL can be set.
- **One faucet request per address per day.** We funded one human wallet and
  moved test ADA between our own test wallets from there.
- **A failed deploy step with no clear cause.** During the redeploy the CLI
  reported a refusal right after the first step (the seed UTxOs) had landed.
  The error advised checking the chain before retrying, which we did. The
  retry went through; we also made deploy skip scripts that are already
  registered, since an earlier deployment with the same humans may have
  registered them.

## Tooling on Windows

- `npx tsx -e` with top-level `await` hangs on Windows; a `.mts` file works.
- Vitest (Vite) could not resolve
  `@anthropic-ai/sdk/helpers/beta/json-schema` without the `.mjs` extension.
- A long-running panel kept the blueprint it loaded at start, so after a
  redeploy it showed the old, closed wallet. `just frontend` now restarts the
  panel when the code or the blueprint changes.
