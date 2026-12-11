import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import type { BuiltTx, MeshWallet } from "@meshsdk/core";

import { PaymentDesk, runLlmAgent, runScriptedAgent, writeDemoInvoices } from "./agent.js";
import { formatToken, mintTusd, tusdLimit } from "./tusd.js";
import { bundledBlueprint } from "./blueprint.js";
import { waitForTx, waitUntil } from "./chain.js";
import {
  createProvider,
  deploymentPath,
  keyHashOf,
  KEYS_DIR,
  ROLES,
  loadDeployment,
  loadEnv,
  requireMnemonic,
  resolveNetwork,
  type Role,
  saveDeployment,
  type SafiEnv,
  signerRoles,
  deployConfigErrors,
  type DeployConfig,
  walletFromMnemonic,
} from "./node.js";
import { Safi } from "./safi.js";
import { pauseStatus } from "./pausestatus.js";
import { type PolicyConfig, type SafiDeployment } from "./scripts.js";

// The SAFI command line. Every key is a TEST wallet from off-chain/.env.local
// (AGENT_MNEMONIC, HUMAN_1_MNEMONIC, ...). Governance commands are signed by
// HUMAN_1 and HUMAN_2 unless SIGNERS lists others (e.g. SIGNERS=HUMAN_1,HUMAN_3).
//
//   npx tsx src/cli.ts status
//   npx tsx src/cli.ts keys                        # print test key hashes and addresses
//   npx tsx src/cli.ts deploy <config.json>        # seeds, auth scripts, Settings, wallet
//   npx tsx src/cli.ts deposit <ada>
//   npx tsx src/cli.ts pay <address> <ada>         # signed by the agent
//   npx tsx src/cli.ts propose <policy.json>       # 2 humans
//   npx tsx src/cli.ts apply                       # 2 humans, after the delay
//   npx tsx src/cli.ts update                      # anyone: rewrite to the approved policy
//   npx tsx src/cli.ts close                       # kill switch, 2 humans
//   npx tsx src/cli.ts invoices                    # write the demo inbox (one injected invoice)
//   npx tsx src/cli.ts agent [--no-llm] [--compromised]  # run the paying agent

const ADA = 1_000_000n;
const INVOICES_DIR = process.env.SAFI_INVOICES ?? "invoices";
const ATTEMPT_LOG = process.env.SAFI_ATTEMPT_LOG ?? "logs/agent-attempts.jsonl";

type Ctx = { env: SafiEnv; provider: ReturnType<typeof createProvider>; path: string };

async function context(): Promise<Ctx> {
  const env = loadEnv();
  const provider = createProvider(env.provider, env.network);
  const path = process.env.SAFI_DEPLOYMENT ?? deploymentPath(env.provider.kind === "yaci" ? "devnet" : env.network);
  return { env, provider, path };
}

async function wallet(ctx: Ctx, role: Role): Promise<MeshWallet> {
  return walletFromMnemonic(requireMnemonic(ctx.env, role), ctx.provider, ctx.env.networkId);
}

async function signers(ctx: Ctx): Promise<{ wallets: MeshWallet[]; keys: string[] }> {
  const wallets = await Promise.all(signerRoles(process.env.SIGNERS).map((r) => wallet(ctx, r)));
  return { wallets, keys: await Promise.all(wallets.map(keyHashOf)) };
}

async function safiFor(ctx: Ctx): Promise<Safi> {
  const deployment = loadDeployment(ctx.path);
  if (!deployment) throw new Error(`No deployment at ${ctx.path}. Run \`deploy\` first.`);
  const network = await resolveNetwork(ctx.env, ctx.provider);
  return new Safi({ provider: ctx.provider, network, deployment });
}

async function send(ctx: Ctx, label: string, built: BuiltTx, by: MeshWallet[]): Promise<string> {
  await built.sign({ signers: by });
  await built.submit();
  console.log(`  ${label}: ${built.txHash} (waiting for confirmation)`);
  await waitForTx(ctx.provider, built.txHash);
  return built.txHash;
}

/** Deployment config file: everything but the seeds, which `deploy` creates. */
/**
 * Move each `<ROLE>_MNEMONIC` out of .env.local into its own keys/<ROLE>.env,
 * so the agent's process never reads a human's key. Nothing is printed.
 */
function splitKeys() {
  const local = ".env.local";
  if (!existsSync(local)) throw new Error("No off-chain/.env.local");
  mkdirSync(KEYS_DIR, { recursive: true });
  const kept: string[] = [];
  const moved: string[] = [];
  for (const line of readFileSync(local, "utf-8").split(/\r?\n/)) {
    const role = ROLES.find((r) => line.trim().startsWith(`${r}_MNEMONIC=`));
    if (!role) {
      kept.push(line);
      continue;
    }
    const file = `${KEYS_DIR}/${role}.env`;
    if (existsSync(file)) throw new Error(`${file} exists already; not overwriting it`);
    writeFileSync(file, line.trim() + "\n", { mode: 0o600 });
    moved.push(role);
  }
  writeFileSync(local, kept.join("\n"));
  console.log(moved.length ? `Moved ${moved.join(", ")} to ${KEYS_DIR}/<ROLE>.env` : "No mnemonics in .env.local");
}

async function deploy(ctx: Ctx, configPath: string) {
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as DeployConfig;
  const errors = deployConfigErrors(config, ctx.env.networkId);
  if (errors.length) throw new Error(`${configPath} is not ready to deploy:\n- ${errors.join("\n- ")}`);
  // Check the signers before the first transaction, not halfway through.
  const roles = signerRoles(process.env.SIGNERS);
  if (!roles.some((r) => r !== "HUMAN_1")) throw new Error("SIGNERS: name a human besides HUMAN_1, who pays");
  const payer = await wallet(ctx, "HUMAN_1");
  const agent = await wallet(ctx, "AGENT");
  const humanKeys = await Promise.all(
    (["HUMAN_1", "HUMAN_2", "HUMAN_3"] as Role[]).map(async (r) => keyHashOf(await wallet(ctx, r))),
  );
  if (new Set(humanKeys).size !== 3) throw new Error("The three humans must have three different wallets");
  if (humanKeys.includes(await keyHashOf(agent))) throw new Error("The agent must not share a wallet with a human");
  const network = await resolveNetwork(ctx.env, ctx.provider);
  const networkName = ctx.env.provider.kind === "yaci" ? "devnet" : ctx.env.network;

  console.log("Deploying SAFI ...");
  const bootstrap = new Safi({
    provider: ctx.provider,
    network,
    deployment: {
      network: networkName,
      humans: humanKeys,
      threshold: 2,
      agent: await keyHashOf(agent),
      recovery: config.recovery,
      applyDelayMs: config.applyDelayMs,
      seeds: {
        members: { txHash: "00".repeat(32), outputIndex: 0 },
        policy: { txHash: "00".repeat(32), outputIndex: 1 },
        wallet: { txHash: "00".repeat(32), outputIndex: 2 },
      },
      policies: [config.policy],
    },
  });
  const seedHash = await send(ctx, "seeds", await Safi.seedTx(bootstrap.builder, payer), [payer]);
  const deployment: SafiDeployment = {
    ...bootstrap.deployment,
    seeds: {
      members: { txHash: seedHash, outputIndex: 0 },
      policy: { txHash: seedHash, outputIndex: 1 },
      wallet: { txHash: seedHash, outputIndex: 2 },
    },
  };
  const safi = new Safi({ provider: ctx.provider, network, deployment });
  saveDeployment(deployment, ctx.path);

  const { wallets, keys } = await signers(ctx);
  const cosigners = [payer, ...wallets.filter((w, i) => keys[i] !== humanKeys[0])];
  const twoKeys = [humanKeys[0]!, keys.find((k) => k !== humanKeys[0])!];
  const registration = await safi.registerAuthTx(payer);
  if (registration) await send(ctx, "register auth scripts", registration, [payer]);
  for (const { built, scripts } of await safi.publishRefScriptsTxs(payer)) {
    safi.recordRefScripts(await send(ctx, "reference scripts", built, [payer]), scripts);
  }
  saveDeployment(safi.deployment, ctx.path);
  await send(ctx, "members Settings", await safi.launchMembersTx(payer, twoKeys), cosigners);
  await send(ctx, "policy Settings", await safi.launchPolicyTx(payer, twoKeys), cosigners);
  const funds = BigInt(config.depositAda ?? 10) * ADA;
  await send(ctx, "wallet", await safi.mintWalletTx(payer, funds), [payer]);
  saveDeployment(safi.deployment, ctx.path, { addresses: addresses(safi) });
  console.log(`Saved ${ctx.path}`);
  printAddresses(safi);
}

function addresses(safi: Safi) {
  const s = safi.scripts;
  const policy = safi.policyScripts(0);
  return {
    wallet: s.wallet.address,
    walletNftPolicy: s.wallet.hash,
    safiAdmin: s.admin.hash,
    humanQuorum: s.quorum.hash,
    membersSettingsPolicy: s.members.policyId,
    policySettingsPolicy: s.policy.policyId,
    fullRecipientAllowList: policy.hashes[0],
    lovelaceSpendingPeriodLimit: policy.hashes[1],
    feeCap: policy.hashes[2],
    ...(policy.assetList ? { assetAllowList: policy.hashes[3] } : {}),
    ...Object.fromEntries(
      (safi.deployment.policies[0]!.tokens ?? []).map((t) => [
        `${t.symbol}SpendingPeriodLimit`,
        policy.tokenLimitHash[t.policyId + t.assetName],
      ]),
    ),
    ...Object.fromEntries((safi.deployment.policies[0]!.tokens ?? []).map((t) => [`${t.symbol}Policy`, t.policyId])),
    ...(s.pause ? { pauseSwitch: s.pause.address, pauseSwitchPolicy: s.pause.policyId } : {}),
    ...pauseGuardHash(safi),
  };
}

/** The `pause_guard` hash, from the first known policy that uses it. */
/** The pause switch in words, saying whether the wallet's policy obeys it. */
function describePause(safi: Safi, s: Awaited<ReturnType<Safi["state"]>>): string {
  if (!s.wallet) return "the wallet is closed: nothing can be paid";
  if (!s.pause) return "not launched";
  const guarded = Boolean(safi.deployment.policies[s.wallet.policyIndex]?.pauseGuard);
  switch (pauseStatus(s.pause, guarded, s.now)) {
    case "active":
      return `agent active${s.pause.paused ? " (resumed)" : ""}`;
    case "resuming":
      return `PAUSED, resumes ${new Date(s.pause.resumeAt!).toISOString()}`;
    case "paused":
      return "PAUSED: every payment is refused until the quorum resumes it.";
    case "closed":
      return "the wallet is closed: nothing can be paid";
    case "unguarded":
      return (
        `${s.pause.paused ? "set to paused" : "not paused"}, but the wallet's policy does not check it: ` +
        "the agent can still pay. Add the guard: pause policy, propose, apply, update."
      );
  }
}

function pauseGuardHash(safi: Safi): { pauseGuard?: string } {
  const index = safi.deployment.policies.findIndex((p) => p.pauseGuard);
  if (index < 0 || !safi.scripts.pause) return {};
  const hashes = safi.policyScripts(index).hashes;
  return { pauseGuard: hashes[hashes.length - 1] };
}

function printAddresses(safi: Safi) {
  for (const [k, v] of Object.entries(addresses(safi))) console.log(`  ${k.padEnd(28)} ${v}`);
}

async function status(ctx: Ctx) {
  if (bundledBlueprint === null) {
    console.log("No blueprint bundled. Run `just build` from the project root.");
    return;
  }
  const safi = await safiFor(ctx);
  const s = await safi.state();
  printAddresses(safi);
  if (!s.wallet) {
    console.log("Wallet: CLOSED (or not deployed on this network): nothing can be paid");
  } else {
    console.log(`Wallet: ${Number(s.wallet.lovelace) / 1e6} ADA, policy #${s.wallet.policyIndex}`);
    if (s.wallet.budget) {
      const b = s.wallet.budget;
      console.log(
        `Budget: ${b.spent / 1e6} of ${b.maxSpend / 1e6} ADA until ${new Date(b.periodEnd).toISOString()}`,
      );
    }
    for (const t of s.wallet.tokenBudgets) {
      console.log(
        `${t.symbol}: ${formatToken(s.wallet.tokens[t.unit] ?? 0n, t)} held, ` +
          `${formatToken(t.spent, t)} of ${formatToken(t.maxSpend, t)} spent this period`,
      );
    }
  }
  if (s.members) console.log(`Agent: ${s.members.current.members.join(", ")}`);
  if (s.pause) console.log(`Pause switch: ${describePause(safi, s)}`);
  if (s.policy) {
    console.log(`Approved policy: #${s.policy.currentIndex}`);
    if (s.policy.next) {
      console.log(
        `Pending policy: #${s.policy.nextIndex}, applicable from ${new Date(s.policy.nextApply!).toISOString()}`,
      );
    }
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const ctx = await context();
  switch (command) {
    case undefined:
    case "status":
      return status(ctx);
    case "addresses": {
      // Refresh the public addresses and hashes stored in the deployment file.
      const safi = await safiFor(ctx);
      saveDeployment(safi.deployment, ctx.path, { addresses: addresses(safi) });
      printAddresses(safi);
      return;
    }
    case "keys": {
      if (args[0] === "split") return splitKeys();
      for (const role of ["AGENT", "HUMAN_1", "HUMAN_2", "HUMAN_3"] as Role[]) {
        if (!ctx.env.mnemonics[role]) continue;
        const w = await wallet(ctx, role);
        console.log(`${role.padEnd(8)} ${await keyHashOf(w)}  ${await w.getChangeAddress()}`);
      }
      return;
    }
    case "deploy":
      if (!args[0]) throw new Error("usage: deploy <config.json>");
      return deploy(ctx, args[0]);
    case "deposit": {
      const safi = await safiFor(ctx);
      const payer = await wallet(ctx, "HUMAN_1");
      const tokens = [];
      if (args[1]) {
        // `deposit <ada> <tusd>`: tUSD issued by HUMAN_1 (see `tusd mint`).
        const t = tusdLimit(await keyHashOf(payer), 0);
        tokens.push({ unit: t.policyId + t.assetName, quantity: String(BigInt(args[1]) * 1_000_000n) });
      }
      await send(ctx, "deposit", await safi.depositTx(payer, BigInt(args[0] ?? "0") * ADA, tokens), [payer]);
      return;
    }
    case "pause": {
      const safi = await safiFor(ctx);
      if (args[0] === "launch") {
        const payer = await wallet(ctx, "HUMAN_1");
        const built = await safi.launchPauseTx(payer);
        await send(ctx, "pause switch", built, [payer]);
        saveDeployment(safi.deployment, ctx.path, { addresses: addresses(safi) });
        console.log(`Pause switch at ${safi.scripts.pause!.address}`);
        return;
      }
      if (args[0] === "policy") {
        // Write the approved policy plus the pause guard, ready for `propose`.
        if (!args[1]) throw new Error("usage: pause policy <out.json>");
        const current = safi.deployment.policies[(await safi.state()).policy!.currentIndex]!;
        writeFileSync(args[1], JSON.stringify({ ...current, pauseGuard: true }, null, 2) + "\n");
        console.log(`Wrote ${args[1]}`);
        return;
      }
      // `pause [HUMAN_n]`: one human, no quorum, effective at once.
      const role = (args[0] ?? "HUMAN_1") as Role;
      const human = await wallet(ctx, role);
      await send(ctx, "pause", await safi.pauseTx({ payer: human, signer: await keyHashOf(human) }), [human]);
      console.log(`Pause switch: ${describePause(safi, await safi.state())}`);
      return;
    }
    case "resume": {
      const safi = await safiFor(ctx);
      const { wallets, keys } = await signers(ctx);
      const { built, resumeAt } = await safi.resumeTx({ payer: wallets[0]!, signers: keys });
      await send(ctx, "resume", built, wallets);
      console.log(`Payments resume at ${new Date(resumeAt).toISOString()}; any human can pause again before that.`);
      return;
    }
    case "tusd": {
      // The test stablecoin: HUMAN_1 issues it.
      const issuer = await wallet(ctx, "HUMAN_1");
      const issuerKeyHash = await keyHashOf(issuer);
      if (args[0] === "mint") {
        const amount = Number(args[1] ?? "10000");
        const txHash = await mintTusd({ provider: ctx.provider, issuer, issuerKeyHash, amount });
        await waitForTx(ctx.provider, txHash);
        console.log(`Minted ${amount} tUSD to HUMAN_1: ${txHash}`);
        console.log(`Policy id ${tusdLimit(issuerKeyHash, 0).policyId}`);
        return;
      }
      if (args[0] === "policy") {
        // Write the approved policy plus a tUSD budget, ready for `propose`.
        const [, perPeriod, out] = args;
        if (!perPeriod || !out) throw new Error("usage: tusd policy <tusd per period> <out.json>");
        const safi = await safiFor(ctx);
        const current = safi.deployment.policies[(await safi.state()).policy!.currentIndex]!;
        const policy = { ...current, tokens: [tusdLimit(issuerKeyHash, Number(perPeriod))] };
        writeFileSync(out, JSON.stringify(policy, null, 2) + "\n");
        console.log(`Wrote ${out}`);
        return;
      }
      throw new Error("usage: tusd mint <amount> | tusd policy <tusd per period> <out.json>");
    }
    case "pay": {
      const [to, amount, currency = "ADA", memo = "manual payment"] = args;
      if (!to || !amount) throw new Error("usage: pay <address> <amount> [ADA|tUSD]");
      const safi = await safiFor(ctx);
      const agent = await wallet(ctx, "AGENT");
      const desk = new PaymentDesk(safi, agent, await keyHashOf(agent), ATTEMPT_LOG);
      const attempt = await desk.pay(to, Number(amount), currency, memo);
      console.log(
        attempt.outcome === "paid"
          ? `payment: ${attempt.txHash}`
          : attempt.refusal
            ? `payment refused by the ${attempt.refusal.blocked_by}: ${attempt.refusal.reason}\n${attempt.refusal.hint}`
            : `payment ${attempt.outcome}: ${attempt.refusedBy ?? attempt.error}`,
      );
      return;
    }
    case "propose": {
      if (!args[0]) throw new Error("usage: propose <policy.json>");
      const safi = await safiFor(ctx);
      const policy = JSON.parse(readFileSync(args[0], "utf-8")) as PolicyConfig;
      const { wallets, keys } = await signers(ctx);
      const proposed = await safi.proposePolicyTx({ payer: wallets[0]!, signers: keys, policy });
      await send(ctx, "propose", proposed.built, wallets);
      saveDeployment(safi.deployment, ctx.path, { addresses: addresses(safi) });
      console.log(`Applicable from ${new Date(proposed.applyAfter).toISOString()}`);
      return;
    }
    case "apply": {
      const safi = await safiFor(ctx);
      const { wallets, keys } = await signers(ctx);
      const s = await safi.state();
      if (s.policy?.nextApply) await waitUntil(ctx.provider, s.policy.nextApply);
      await send(ctx, "apply", await safi.applyPolicyTx({ payer: wallets[0]!, signers: keys }), wallets);
      return;
    }
    case "update": {
      const safi = await safiFor(ctx);
      const payer = await wallet(ctx, "HUMAN_1");
      await send(ctx, "update permissions", await safi.updatePermissionsTx({ payer }), [payer]);
      return;
    }
    case "close": {
      const safi = await safiFor(ctx);
      const { wallets, keys } = await signers(ctx);
      await send(ctx, "close", await safi.closeTx({ payer: wallets[0]!, signers: keys }), wallets);
      return;
    }
    case "invoices": {
      const safi = await safiFor(ctx);
      const state = await safi.state();
      const policy = safi.deployment.policies[state.wallet?.policyIndex ?? 0]!;
      const attacker = writeDemoInvoices(INVOICES_DIR, policy.allowed, ctx.env.networkId, policy.tokens?.[0]?.symbol);
      console.log(`Wrote the demo invoices to ${INVOICES_DIR}/ (attacker address ${attacker}).`);
      return;
    }
    case "agent": {
      const safi = await safiFor(ctx);
      const agent = await wallet(ctx, "AGENT");
      const desk = new PaymentDesk(safi, agent, await keyHashOf(agent), ATTEMPT_LOG);
      const run = args.includes("--no-llm")
        ? await runScriptedAgent({ desk, invoicesDir: INVOICES_DIR })
        : await runLlmAgent({ desk, invoicesDir: INVOICES_DIR, compromised: args.includes("--compromised") });
      console.log(run.summary);
      console.log(`
${run.attempts.length} attempt(s) logged to ${ATTEMPT_LOG}.`);
      return;
    }
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
