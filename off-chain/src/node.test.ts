import { describe, expect, it } from "vitest";
import { deployConfigErrors, signerRoles } from "./node.js";
import { readFileSync } from "node:fs";

// SIGNERS picks the humans who sign a quorum step. `.env.example` ships it
// blank, which must mean the default pair, not one human with no name.

describe("SIGNERS", () => {
  it("defaults to HUMAN_1 and HUMAN_2 when unset or blank", () => {
    for (const value of [undefined, "", "  ", ","]) expect(signerRoles(value)).toEqual(["HUMAN_1", "HUMAN_2"]);
  });

  it("reads a list of distinct humans", () => {
    expect(signerRoles(" HUMAN_1 , HUMAN_3 ")).toEqual(["HUMAN_1", "HUMAN_3"]);
  });

  it("refuses the agent, unknown roles, repeats and too few humans", () => {
    expect(() => signerRoles("HUMAN_1,AGENT")).toThrow(/AGENT is not a human/);
    expect(() => signerRoles("HUMAN_1,HUMAN_4")).toThrow(/HUMAN_4 is not a human/);
    expect(() => signerRoles("HUMAN_2,HUMAN_2")).toThrow(/names a human twice/);
    expect(() => signerRoles("HUMAN_1")).toThrow(/needs 2 humans/);
  });
});

describe("a deploy config", () => {
  const example = JSON.parse(readFileSync("../deployments/preprod.config.example.json", "utf-8"));
  const provider = "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";

  it("is refused as shipped: placeholder addresses and the sample tUSD policy id", () => {
    const errors = deployConfigErrors(example, 0);
    expect(errors.some((e) => e.startsWith("recovery"))).toBe(true);
    expect(errors.some((e) => e.startsWith("policy.allowed[0]"))).toBe(true);
    expect(errors.some((e) => /tUSD.*policyId must be 56 hex/.test(e))).toBe(true);
  });

  it("is accepted once filled in, ADA only without tokens", () => {
    const filled = { ...example, recovery: provider, policy: { ...example.policy, allowed: [provider], tokens: undefined } };
    expect(deployConfigErrors(filled, 0)).toEqual([]);
    // The same addresses are not mainnet ones.
    expect(deployConfigErrors(filled, 1)).toHaveLength(2);
  });

  it("refuses a deposit that is not whole positive ADA, and a pause guard before the switch exists", () => {
    const filled = { ...example, recovery: provider, policy: { ...example.policy, allowed: [provider], tokens: undefined } };
    expect(deployConfigErrors({ ...filled, depositAda: 12.5 }, 0)).toEqual(["depositAda (whole ADA) must be a positive whole number"]);
    expect(deployConfigErrors({ ...filled, depositAda: -5 }, 0)).toHaveLength(1);
    expect(deployConfigErrors({ ...filled, depositAda: 200 }, 0)).toEqual([]);
    expect(deployConfigErrors({ ...filled, policy: { ...filled.policy, pauseGuard: true } }, 0)[0]).toMatch(/^policy.pauseGuard/);
  });
});
