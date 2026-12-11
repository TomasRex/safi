import { describe, expect, it } from "vitest";
import type { Safi } from "./safi.js";
import { currentAgent, runTrial, type Plan } from "./tryit.js";

// "Try the attack" after a legitimate key rotation: the trial must be built
// for the agent key the members Settings holds now, not the one in the
// deployment file, or even the honest payment fails on the wrong signer.

function rotatedSafi() {
  const signers: string[] = [];
  const safi = {
    deployment: { agent: "old".padEnd(56, "0"), policies: [{ tokens: [] }] },
    state: async () => ({
      wallet: { policyIndex: 0 },
      members: { current: { members: ["new".padEnd(56, "0")], threshold: 1 }, next: null, nextApply: null },
    }),
    policyScripts: () => ({ hashes: ["a", "b", "c"], tokenLimitHash: {} }),
    payTx: async (p: { agentKeyHash: string }) => {
      signers.push(p.agentKeyHash);
      return {};
    },
  };
  return { safi: safi as unknown as Safi, signers };
}

const honest = { id: "honest", to: "addr_test1provider", lovelace: 5_000_000n } as Plan;

describe("Try the attack after rotating the agent key", () => {
  it("builds the payment for the current agent key", async () => {
    const { safi, signers } = rotatedSafi();
    const result = await runTrial(safi, honest, "addr_test1payer");
    expect(result.outcome).toBe("accepted");
    expect(signers).toEqual(["new".padEnd(56, "0")]);
  });

  it("falls back to the deployment's key when the members Settings is not found", async () => {
    const { safi } = rotatedSafi();
    expect(currentAgent(safi, { members: null } as never)).toBe("old".padEnd(56, "0"));
  });
});

describe("Try the attack, refused", () => {
  it("says what limit the payment hit, not only the evaluator's words", async () => {
    const now = Date.now();
    const tusd = { symbol: "tUSD", policyId: "aa".repeat(28), assetName: "74555344", decimals: 6, maxSpend: 300_000_000 };
    const safi = {
      deployment: {
        agent: "ab".repeat(28),
        policies: [{ allowed: ["addr_test1provider"], intervalMs: 3_600_000, maxSpend: 100_000_000, maxFee: 1_000_000, tokens: [tusd] }],
      },
      state: async () => ({
        now,
        pause: null,
        members: null,
        wallet: {
          policyIndex: 0,
          budget: { maxSpend: 100_000_000, spent: 0, periodEnd: now + 30 * 60_000 },
          tokenBudgets: [{ ...tusd, unit: tusd.policyId + tusd.assetName, spent: 0, periodEnd: now + 30 * 60_000 }],
        },
      }),
      policyScripts: () => ({ hashes: ["a1", "b2", "c3", "d4"], assetList: {}, tokenLimitHash: { [tusd.policyId + tusd.assetName]: "e5" } }),
      payTx: async () => {
        // The evaluator's message: the fifth withdrawal by hash (the tUSD limit) failed.
        throw new Error("script evaluation failed: Reward[4] failed");
      },
    } as unknown as Safi;
    const plan = { id: "tusd-budget", to: "addr_test1provider", lovelace: 2_000_000n, unit: tusd.policyId + tusd.assetName, quantity: 350_000_000n } as Plan;

    const result = await runTrial(safi, plan, "addr_test1payer");
    expect(result).toMatchObject({ outcome: "refused", script: "tUSD period limit" });
    expect(result.reason).toBe(
      "Requested 350 tUSD exceeds the remaining period budget of 300 tUSD (of 300 tUSD); it resets in 30m.",
    );
    expect(result.detail).toMatch(/Reward\[4\] failed/);
  });
});
