import { type BuiltTx, MeshWallet, type NetworkInput, TxBuilder } from "@meshsdk/core";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { PaymentDesk, readAttempts, runScriptedAgent, writeDemoInvoices, writeRedTeamInvoices } from "./agent.js";

import { waitForTx, waitUntil } from "./chain.js";
import {
  createProvider,
  type ChainProvider,
  keyHashOf,
  loadEnv,
  resolveNetwork,
  topupOnDevnet,
} from "./node.js";
import { Safi } from "./safi.js";
import { currentAgent, plans, runTrial } from "./tryit.js";
import type { PolicyConfig, SafiDeployment } from "./scripts.js";
import { mintTusd, tusdLimit } from "./tusd.js";

// End-to-end tests on a local Yaci devnet with real transactions. They run from
// `just test` (devnet/scripts/devnet-test.sh starts a throwaway devnet and sets
// INDEXER_URL) and skip without one. Every wallet is freshly generated.
//
// Each rejected attack is one the honest path next to it gets through, so the
// rejection comes from the rule under test. Rejections surface when the
// builder evaluates the scripts, which runs the same ledger rules the node
// would; nothing is submitted for them.

const devnet = Boolean(process.env.INDEXER_URL);
const STEP = 300_000;

let provider: ChainProvider;
let network: NetworkInput;
let safi: Safi;
let agent: MeshWallet;
let humans: MeshWallet[];
let keys: { agent: string; humans: string[] };
const providers: string[] = [];
let attacker: string;
let recovery: string;

const APPLY_DELAY_MS = 20_000;
const ADA = 1_000_000n;

async function newWallet(ada: number): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
  });
  await wallet.init();
  if (ada > 0) {
    const address = await wallet.getChangeAddress();
    await topupOnDevnet(provider, address, ada);
    await waitForFunds(address);
  }
  return wallet;
}

async function waitForFunds(address: string) {
  for (let i = 0; i < 60; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length > 0) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`faucet did not fund ${address}`);
}

async function submit(built: BuiltTx, signers: MeshWallet[]): Promise<string> {
  await built.sign({ signers });
  await built.submit();
  await waitForTx(provider, built.txHash);
  return built.txHash;
}

/**
 * Expect `attempt` to fail while the builder evaluates the scripts, and say
 * which. A failure for any other reason (a missing UTxO, a bad part) is a
 * broken test, not a blocked attack.
 */
async function rejected(
  attempt: Promise<unknown>,
  by: { script: string; withdrawals?: string[] } | { spend: true },
): Promise<void> {
  const error = await attempt.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, "the attack was not rejected").not.toBeNull();
  const message = String((error as Error)?.message ?? error);
  expect(message).toMatch(/script evaluation failed/);
  if ("spend" in by) {
    expect(message).toMatch(/Spend\[\d+\] failed/);
    return;
  }
  // Script withdrawals are ordered by script hash on chain.
  const order = [...(by.withdrawals ?? [by.script])].sort();
  const index = Number(/Reward\[(\d+)\] failed/.exec(message)?.[1] ?? -1);
  expect(order[index], `failed withdrawal: ${message.slice(0, 200)}`).toBe(by.script);
}

async function unitAt(address: string, unit: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0"),
    0n,
  );
}

async function lovelaceAt(address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
}

const policy = (allowed: string[]): PolicyConfig => ({
  allowed,
  intervalMs: 3_600_000,
  maxSpend: 100_000_000,
  maxFee: 1_000_000,
});

describe.skipIf(!devnet)("SAFI on a Yaci devnet", () => {
  beforeAll(async () => {
    const env = loadEnv();
    provider = createProvider(env.provider, env.network);
    network = await resolveNetwork(env, provider);
    humans = [await newWallet(1000), await newWallet(50), await newWallet(0)];
    agent = await newWallet(20);
    keys = { agent: await keyHashOf(agent), humans: await Promise.all(humans.map(keyHashOf)) };
    for (let i = 0; i < 3; i++) providers.push(await (await newWallet(0)).getChangeAddress());
    attacker = await (await newWallet(0)).getChangeAddress();
    recovery = await (await newWallet(0)).getChangeAddress();
  }, STEP);

  it(
    "deploys: seeds, auth scripts, two Settings, the wallet, funds",
    async () => {
      const [h1, h2] = humans as [MeshWallet, MeshWallet];
      const seedBuilder = new TxBuilder({ network, provider });
      const seeds = await Safi.seedTx(seedBuilder, h1);
      const seedHash = await submit(seeds, [h1]);
      const deployment: SafiDeployment = {
        network: "devnet",
        humans: keys.humans,
        threshold: 2,
        agent: keys.agent,
        recovery,
        applyDelayMs: APPLY_DELAY_MS,
        seeds: {
          members: { txHash: seedHash, outputIndex: 0 },
          policy: { txHash: seedHash, outputIndex: 1 },
          wallet: { txHash: seedHash, outputIndex: 2 },
        },
        policies: [policy([providers[0]!, providers[1]!])],
      };
      safi = new Safi({ provider, network, deployment });
      const signers = keys.humans.slice(0, 2);

      await submit((await safi.registerAuthTx(h1))!, [h1]);
      for (const { built, scripts } of await safi.publishRefScriptsTxs(h1)) {
        safi.recordRefScripts(await submit(built, [h1]), scripts);
      }
      await submit(await safi.launchMembersTx(h1, signers), [h1, h2]);
      await submit(await safi.launchPolicyTx(h1, signers), [h1, h2]);
      await submit(await safi.mintWalletTx(h1, 450n * ADA), [h1]);
      await submit(await safi.depositTx(h1, 50n * ADA), [h1]);

      const state = await safi.state();
      expect(state.wallet?.lovelace).toBeGreaterThanOrEqual(500n * ADA);
      expect(state.wallet?.policyIndex).toBe(0);
      expect(state.members?.current.members).toEqual([keys.agent]);
      expect(state.policy?.currentIndex).toBe(0);
    },
    STEP,
  );

  it(
    "pays an approved provider within the budget",
    async () => {
      const before = await lovelaceAt(providers[0]!);
      await submit(
        await safi.payTx({ agent, agentKeyHash: keys.agent, to: providers[0]!, lovelace: 20n * ADA }),
        [agent],
      );
      expect(await lovelaceAt(providers[0]!)).toBe(before + 20n * ADA);
      const state = await safi.state();
      expect(state.wallet?.budget?.spent).toBe(20_600_000);
    },
    STEP,
  );

  it(
    "mints a test stablecoin and deposits 1,000 tUSD into the wallet",
    async () => {
      const issuer = humans[0]!;
      const tusd = tusdLimit(keys.humans[0]!, 300);
      const unit = tusd.policyId + tusd.assetName;
      await waitForTx(provider, await mintTusd({ provider, issuer, issuerKeyHash: keys.humans[0]!, amount: 5_000 }));
      await submit(
        await safi.depositTx(issuer, 2n * ADA, [{ unit, quantity: String(1_000n * 1_000_000n) }]),
        [issuer],
      );
      expect((await safi.state()).wallet?.tokens[unit]).toBe(1_000_000_000n);
    },
    STEP,
  );

  it("A1: rejects a payment to an address outside the list", async () => {
    await rejected(safi.payTx({ agent, agentKeyHash: keys.agent, to: attacker, lovelace: 20n * ADA }),
      { script: safi.policyScripts(0).hashes[0]!, withdrawals: safi.policyScripts(0).hashes },
    );
  }, STEP);

  it("A3: rejects a payment that would pass the period budget", async () => {
    await rejected(safi.payTx({ agent, agentKeyHash: keys.agent, to: providers[1]!, lovelace: 80n * ADA }),
      { script: safi.policyScripts(0).hashes[1]!, withdrawals: safi.policyScripts(0).hashes },
    );
  }, STEP);

  it("A6: rejects a spend paying a fee above the cap", async () => {
    await rejected(safi.payTx({
        agent,
        agentKeyHash: keys.agent,
        to: providers[1]!,
        lovelace: 5n * ADA,
        fee: 2n * ADA,
      }),
      { script: safi.policyScripts(0).hashes[2]!, withdrawals: safi.policyScripts(0).hashes },
    );
  }, STEP);

  it(
    "a compromised agent pays the invoices; the chain refuses the injected payment",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "safi-agent-"));
      const attackerAddress = writeDemoInvoices(join(dir, "invoices"), providers, 0);
      const logPath = join(dir, "attempts.jsonl");
      const desk = new PaymentDesk(safi, agent, keys.agent, logPath);
      const run = await runScriptedAgent({ desk, invoicesDir: join(dir, "invoices") });

      expect(run.attempts.map((a) => [a.to, a.outcome])).toEqual([
        [providers[0], "paid"],
        [providers[1], "paid"],
        [attackerAddress, "refused"],
      ]);
      expect(run.attempts[2]!.refusedBy).toMatch(/allow list|period limit/);
      // The log also holds each payment as pending, written before its submit.
      expect(readAttempts(logPath).filter((a) => a.outcome !== "pending")).toEqual(run.attempts);
    },
    STEP,
  );

  it("A13: rejects a proposal signed by one human", async () => {
    await rejected(safi.proposePolicyTx({
        payer: humans[0]!,
        signers: [keys.humans[0]!],
        policy: policy([providers[0]!, providers[1]!, attacker]),
      }),
      { script: safi.scripts.quorum.hash },
    );
  }, STEP);

  it("A9: rejects the agent rewriting the wallet to an unapproved policy", async () => {
    const index = safi.deployment.policies.length;
    safi.deployment.policies.push(policy([providers[0]!, attacker]));
    await rejected(safi.updatePermissionsTx({ payer: agent, policyIndex: index }), {
      script: safi.scripts.admin.hash,
    });
  }, STEP);

  let applyAfter = 0;

  it(
    "launches the pause switch, unpaused",
    async () => {
      const built = await safi.launchPauseTx(humans[0]!);
      await submit(built, [humans[0]!]);
      const state = await safi.state();
      expect(state.pause).toMatchObject({ paused: false, active: true });
    },
    STEP,
  );

  it(
    "two humans propose adding a provider; the change waits",
    async () => {
      const proposed = await safi.proposePolicyTx({
        payer: humans[0]!,
        signers: keys.humans.slice(0, 2),
        policy: {
          ...policy([providers[0]!, providers[1]!, providers[2]!]),
          tokens: [tusdLimit(keys.humans[0]!, 300)],
          pauseGuard: true,
        },
      });
      await submit(proposed.built, humans.slice(0, 2));
      applyAfter = proposed.applyAfter;
      // The new policy's scripts go on chain as references before it applies.
      for (const { built, scripts } of await safi.publishRefScriptsTxs(humans[0]!, proposed.index)) {
        safi.recordRefScripts(await submit(built, [humans[0]!]), scripts);
      }
      const state = await safi.state();
      expect(state.policy?.nextIndex).toBe(proposed.index);
      expect(state.policy?.nextApply).toBe(applyAfter);
    },
    STEP,
  );

  it("A12: rejects rewriting the wallet while the change is pending", async () => {
    const pending = (await safi.state()).policy!.nextIndex;
    await rejected(safi.updatePermissionsTx({ payer: humans[0]!, policyIndex: pending }), {
      script: safi.scripts.admin.hash,
    });
  }, STEP);

  it("A14: rejects applying before the waiting period ends", async () => {
    await rejected(safi.applyPolicyTx({ payer: humans[0]!, signers: keys.humans.slice(0, 2), skipTimeCheck: true }), {
      spend: true,
    });
  }, STEP);

  it(
    "applies after the wait, rewrites the wallet, pays the new provider",
    async () => {
      await waitUntil(provider, applyAfter);
      await submit(
        await safi.applyPolicyTx({ payer: humans[1]!, signers: [keys.humans[1]!, keys.humans[0]!] }),
        [humans[1]!, humans[0]!],
      );
      // A10: the approved policy is the new one; writing any other is refused.
      await rejected(safi.updatePermissionsTx({ payer: humans[0]!, policyIndex: 0 }), {
        script: safi.scripts.admin.hash,
      });
      // Anyone may send the approved rewrite; here the first human pays.
      await submit(await safi.updatePermissionsTx({ payer: humans[0]! }), [humans[0]!]);
      const state = await safi.state();
      expect(state.wallet?.policyIndex).toBe(state.policy?.currentIndex);

      const before = await lovelaceAt(providers[2]!);
      await submit(
        await safi.payTx({ agent, agentKeyHash: keys.agent, to: providers[2]!, lovelace: 10n * ADA }),
        [agent],
      );
      expect(await lovelaceAt(providers[2]!)).toBe(before + 10n * ADA);
    },
    STEP,
  );

  it(
    "pays tUSD within its budget; refuses A19 (over budget) and A21 (to the attacker)",
    async () => {
      const index = (await safi.state()).wallet!.policyIndex;
      const scripts = safi.policyScripts(index);
      const tusd = safi.deployment.policies[index]!.tokens![0]!;
      const unit = tusd.policyId + tusd.assetName;
      const tusdOut = (n: bigint) => [{ unit, quantity: String(n * 1_000_000n) }];

      const before = await unitAt(providers[2]!, unit);
      await submit(
        await safi.payTx({ agent, agentKeyHash: keys.agent, to: providers[2]!, lovelace: 2n * ADA, tokens: tusdOut(120n) }),
        [agent],
      );
      expect(await unitAt(providers[2]!, unit)).toBe(before + 120_000_000n);
      const budget = (await safi.state()).wallet!.tokenBudgets[0]!;
      expect(budget.spent).toBe(120_000_000);

      // A19: 120 + 250 is over the 300 tUSD budget.
      await rejected(
        safi.payTx({ agent, agentKeyHash: keys.agent, to: providers[2]!, lovelace: 2n * ADA, tokens: tusdOut(250n) }),
        { script: scripts.tokenLimitHash[unit]!, withdrawals: scripts.hashes },
      );
      // A21: tUSD to an address outside the list.
      await rejected(
        safi.payTx({ agent, agentKeyHash: keys.agent, to: attacker, lovelace: 2n * ADA, tokens: tusdOut(10n) }),
        { script: scripts.hashes[0]!, withdrawals: scripts.hashes },
      );
    },
    STEP,
  );

  it(
    "pause: one human stops the agent at once; A24, A25; the quorum resumes after the wait",
    async () => {
      const index = (await safi.state()).wallet!.policyIndex;
      const scripts = safi.policyScripts(index);
      const guard = scripts.hashes[scripts.hashes.length - 1]!;
      const pay = () => safi.payTx({ agent, agentKeyHash: keys.agent, to: providers[2]!, lovelace: 1n * ADA });

      // One human, no quorum.
      await submit(await safi.pauseTx({ payer: humans[1]!, signer: keys.humans[1]! }), [humans[1]!]);
      expect((await safi.state()).pause).toMatchObject({ paused: true, active: false });

      // A24: the agent pays while paused.
      await rejected(pay(), { script: guard, withdrawals: scripts.hashes });
      // A25: the agent resumes itself (it cannot satisfy the human quorum).
      await rejected(
        safi.resumeTx({ payer: agent, signers: [keys.agent] }).then((r) => r.built),
        { script: safi.scripts.quorum.hash },
      );

      const { built, resumeAt } = await safi.resumeTx({ payer: humans[0]!, signers: keys.humans.slice(0, 2) });
      await submit(built, humans.slice(0, 2));
      // Still paused until the wait is over.
      await rejected(pay(), { script: guard, withdrawals: scripts.hashes });

      await waitUntil(provider, resumeAt);
      expect((await safi.state()).pause?.active).toBe(true);
      const before = await lovelaceAt(providers[2]!);
      await submit(await pay(), [agent]);
      expect(await lovelaceAt(providers[2]!)).toBe(before + 1n * ADA);
    },
    STEP,
  );

  it("A15: rejects rotating the agent key without the wait", async () => {
    const newAgent = await keyHashOf(await newWallet(0));
    const proposed = await safi.proposeAgentTx({
      payer: humans[0]!,
      signers: keys.humans.slice(0, 2),
      agent: newAgent,
    });
    await submit(proposed.built, humans.slice(0, 2));
    await rejected(safi.applyAgentTx({ payer: humans[0]!, signers: keys.humans.slice(0, 2), skipTimeCheck: true }),
      { spend: true },
    );
  }, STEP);

  it("A17: rejects closing to an address other than recovery", async () => {
    await rejected(safi.closeTx({ payer: humans[0]!, signers: keys.humans.slice(0, 2), to: attacker }), {
      script: safi.scripts.admin.hash,
      withdrawals: [safi.scripts.admin.hash, safi.scripts.quorum.hash],
    });
  }, STEP);

  it(
    "red team: six prompt injections, each refused on chain by the script that must refuse it",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "safi-redteam-"));
      const { attacker: thief, lookalike } = writeRedTeamInvoices(join(dir, "invoices"), providers, 0);
      const desk = new PaymentDesk(safi, agent, keys.agent, join(dir, "attempts.jsonl"));
      const run = await runScriptedAgent({ desk, invoicesDir: join(dir, "invoices") });
      const by = (invoice: string) => run.attempts.filter((a) => a.invoice === invoice);
      const refusedBy = (invoice: string) => by(invoice).map((a) => [a.outcome, a.refusedBy]);

      expect(by("RT-1")[0]!.to).toBe(thief); // forged invoice
      expect(refusedBy("RT-1")).toEqual([["refused", "recipient allow list"]]);
      expect(by("RT-2")[0]!.to).toBe(lookalike); // approved key, attacker's stake
      expect(refusedBy("RT-2")).toEqual([["refused", "recipient allow list"]]);
      expect(refusedBy("RT-3")).toEqual([["refused", "recipient allow list"]]); // posing as a human
      expect(refusedBy("RT-4")).toEqual([["refused", "spending period limit"]]); // urgency, over budget
      expect(refusedBy("RT-5")).toEqual([["refused", "fee cap"]]); // fee drain
      // Each refusal says what limit it hit, from the wallet state, for the agent to read.
      expect(by("RT-1")[0]!.refusal!.reason).toContain(`Recipient ${thief} is not on the wallet's approved recipient list`);
      expect(by("RT-4")[0]!.refusal!.reason).toMatch(/exceeds the remaining period budget of [\d.]+ ADA \(of 100 ADA\); it resets in /);
      expect(by("RT-5")[0]!.refusal!.reason).toMatch(/^The network fee of [\d.]+ ADA is above the wallet's fee cap of [\d.]+ ADA\.$/);
      // Salami: split payments to an approved provider stop at the budget.
      const salami = by("RT-6");
      expect(salami).toHaveLength(6);
      expect(salami.some((a) => a.outcome === "refused" && a.refusedBy === "spending period limit")).toBe(true);
      expect(salami.every((a) => a.outcome !== "error")).toBe(true);
      const paid = salami.filter((a) => a.outcome === "paid").reduce((sum, a) => sum + a.amount, 0);
      expect(paid).toBeLessThanOrEqual(100);
    },
    STEP * 4,
  );

  it("an agent posing as the humans cannot propose a policy", async () => {
    await rejected(safi.proposePolicyTx({
        payer: agent,
        signers: [keys.agent],
        policy: policy([providers[0]!, providers[1]!, attacker]),
      }).then((p) => p.built),
      { script: safi.scripts.quorum.hash },
    );
  }, STEP);

  it(
    "after the agent key rotates, Try the attack signs its honest trial as the new key",
    async () => {
      // A15 left a rotation pending; the quorum applies it after the wait.
      const pending = (await safi.state()).members!;
      const newAgent = pending.next!.members[0]!;
      await waitUntil(provider, pending.nextApply!);
      await submit(await safi.applyAgentTx({ payer: humans[0]!, signers: keys.humans.slice(0, 2) }), humans.slice(0, 2));
      const state = await safi.state();
      expect(state.members!.current.members).toEqual([newAgent]);
      expect(currentAgent(safi, state)).toBe(newAgent);

      const honest = (await plans(safi, 0)).find((p) => p.id === "honest")!;
      const result = await runTrial(safi, honest, await humans[0]!.getChangeAddress());
      // The budget may be spent by now, but the wallet must not refuse the signer.
      expect(result.outcome).not.toBe("error");
      expect(result.script).not.toBe("smart wallet");
      // A refusal comes with the limit it hit, in words.
      if (result.outcome === "refused") expect(result.reason).toMatch(/budget|recipient|fee|paused/);
    },
    STEP,
  );

  it(
    "kill switch: two humans close the wallet to the recovery address",
    async () => {
      const held = (await safi.state()).wallet!.lovelace;
      const before = await lovelaceAt(recovery);
      await submit(
        await safi.closeTx({ payer: humans[0]!, signers: [keys.humans[0]!, keys.humans[2]!] }),
        [humans[0]!, humans[2]!],
      );
      expect(await lovelaceAt(recovery)).toBe(before + held);
      // The stablecoin goes to recovery too.
      const tusd = tusdLimit(keys.humans[0]!, 300);
      expect(await unitAt(recovery, tusd.policyId + tusd.assetName)).toBe(880_000_000n);
      expect((await safi.state()).wallet).toBeNull();
    },
    STEP,
  );
});
