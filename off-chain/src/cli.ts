import { readFileSync } from "node:fs";

import type { BuiltTx, MeshWallet } from "@meshsdk/core";

import { PaymentDesk, runLlmAgent, runScriptedAgent, writeDemoInvoices } from "./agent.js";
import { bundledBlueprint } from "./blueprint.js";
import { waitForTx, waitUntil } from "./chain.js";
import {
  createProvider,
  deploymentPath,
  keyHashOf,
  loadDeployment,
  loadEnv,
  requireMnemonic,
  resolveNetwork,
  type Role,
  saveDeployment,
  type SafiEnv,
  walletFromMnemonic,
} from "./node.js";
import { Safi } from "./safi.js";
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

function signerRoles(): Role[] {
  const roles = (process.env.SIGNERS ?? "HUMAN_1,HUMAN_2").split(",").map((r) => r.trim());
  return roles as Role[];
}

async function signers(ctx: Ctx): Promise<{ wallets: MeshWallet[]; keys: string[] }> {
  const wallets = await Promise.all(signerRoles().map((r) => wallet(ctx, r)));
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
type DeployConfig = {
  recovery: string;
  applyDelayMs: number;
  policy: PolicyConfig;
  depositAda?: number;
};

async function deploy(ctx: Ctx, configPath: string) {
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as DeployConfig;
  const payer = await wallet(ctx, "HUMAN_1");
  const agent = await wallet(ctx, "AGENT");
  const humanKeys = await Promise.all(
    (["HUMAN_1", "HUMAN_2", "HUMAN_3"] as Role[]).map(async (r) => keyHashOf(await wallet(ctx, r))),
  );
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
  await send(ctx, "register auth scripts", await safi.registerAuthTx(payer), [payer]);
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
  };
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
    console.log("Wallet: not found (closed, or not deployed on this network)");
  } else {
    console.log(`Wallet: ${Number(s.wallet.lovelace) / 1e6} ADA, policy #${s.wallet.policyIndex}`);
    if (s.wallet.budget) {
      const b = s.wallet.budget;
      console.log(
        `Budget: ${b.spent / 1e6} of ${b.maxSpend / 1e6} ADA until ${new Date(b.periodEnd).toISOString()}`,
      );
    }
  }
  if (s.members) console.log(`Agent: ${s.members.current.members.join(", ")}`);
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
    case "keys": {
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
      await send(ctx, "deposit", await safi.depositTx(payer, BigInt(args[0] ?? "0") * ADA), [payer]);
      return;
    }
    case "pay": {
      const [to, ada] = args;
      if (!to || !ada) throw new Error("usage: pay <address> <ada>");
      const safi = await safiFor(ctx);
      const agent = await wallet(ctx, "AGENT");
      const built = await safi.payTx({
        agent,
        agentKeyHash: await keyHashOf(agent),
        to,
        lovelace: BigInt(Math.round(Number(ada) * 1e6)),
      });
      await send(ctx, "payment", built, [agent]);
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
      const attacker = writeDemoInvoices(INVOICES_DIR, policy.allowed, ctx.env.networkId);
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
