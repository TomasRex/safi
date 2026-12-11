import { describe, expect, it } from "vitest";
import { signerRoles } from "./node.js";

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
