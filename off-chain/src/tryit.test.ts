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
