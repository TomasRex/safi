import { describe, expect, it } from "vitest";
import { explainRefusal, inTime, refusalText } from "./refusal.js";
import type { PolicyConfig } from "./scripts.js";

// What the agent is told when the chain refuses a payment: the limit it hit,
// with the numbers from the wallet state, not only the script's name.

const ADA = 1_000_000;
const now = 1_765_000_000_000;
const tusd = { symbol: "tUSD", policyId: "aa".repeat(28), assetName: "74555344", decimals: 6, maxSpend: 50 * ADA };
const policy: PolicyConfig = {
  allowed: ["addr_test1provider", "addr_test1cloud"],
  intervalMs: 86_400_000,
  maxSpend: 100 * ADA,
  maxFee: 2 * ADA,
  tokens: [tusd],
  pauseGuard: true,
};
const state = {
  now,
  pause: { paused: false, resumeAt: null, active: false },
  wallet: {
    budget: { maxSpend: 100 * ADA, spent: 85 * ADA, periodEnd: now + 42 * 60_000 },
    tokenBudgets: [{ ...tusd, unit: tusd.policyId + tusd.assetName, spent: 45 * ADA, periodEnd: now + 3 * 3_600_000 }],
  },
} as never;
const ada = (amount: number) => ({ to: "addr_test1provider", amount, currency: "ADA", lovelace: BigInt(amount * ADA) });

describe("a refusal, explained", () => {
  it("says how much ADA budget is left and when it resets", () => {
    const detail = explainRefusal("spending period limit", ada(90), state, policy);
    expect(detail).toMatchObject({ allowed: false, blocked_by: "spending period limit" });
    expect(detail.reason).toBe(
      "Requested 90 ADA plus the network fee exceeds the remaining period budget of 15 ADA (of 100 ADA); it resets in 42m.",
    );
    expect(detail.hint).toMatch(/do not split it/);
  });

  it("counts the fee, and the min-ADA a token payment carries, against the ADA budget", () => {
    const withFee = explainRefusal("spending period limit", { ...ada(14.5), fee: BigInt(0.8 * ADA) }, state, policy);
    expect(withFee.reason).toMatch(/^Requested 14.5 ADA plus a 0.8 ADA fee exceeds the remaining period budget of 15 ADA/);
    const token = explainRefusal("spending period limit", { ...ada(1), currency: "tUSD", lovelace: BigInt(2 * ADA) }, {
      ...(state as object),
      wallet: { ...(state as { wallet: object }).wallet, budget: { maxSpend: 100 * ADA, spent: 99 * ADA, periodEnd: now + 60_000 } },
    } as never, policy);
    expect(token.reason).toMatch(/^This tUSD payment takes 2 ADA out of the wallet with its tokens, which plus the network fee exceeds the remaining period budget of 1 ADA/);
  });

  it("does not claim the amount is over budget when it fits", () => {
    const detail = explainRefusal("spending period limit", ada(5), state, policy);
    expect(detail.reason).toMatch(/budget left this period is 15 ADA of 100 ADA/);
    expect(detail.reason).not.toMatch(/exceeds/);
  });

  it("says how much of a token budget is left", () => {
    const detail = explainRefusal("tUSD period limit", { ...ada(1), amount: 8, currency: "tUSD", lovelace: BigInt(2 * ADA) }, state, policy);
    expect(detail.reason).toBe(
      "Requested 8 tUSD exceeds the remaining period budget of 5 tUSD (of 50 tUSD); it resets in 3h.",
    );
  });

  it("names the recipient that is not approved and tells the agent not to pay it", () => {
    const detail = explainRefusal("recipient allow list", { ...ada(1), to: "addr_test1qattacker0000000000000000000000xyz" }, state, policy);
    expect(detail.reason).toBe("Recipient addr_test1qattacker0000000000000000000000xyz is not on the wallet's approved recipient list (2 approved).");
    expect(detail.hint).toMatch(/^Do not pay this address/);
  });

  it("gives the fee cap, the token list and the pause", () => {
    expect(explainRefusal("fee cap", { ...ada(1), fee: BigInt(5 * ADA) }, state, policy).reason).toBe(
      "The network fee of 5 ADA is above the wallet's fee cap of 2 ADA.",
    );
    expect(explainRefusal("asset allow list", { ...ada(1), currency: "SCAM" }, state, policy).reason).toBe(
      "SCAM is not a token this wallet may pay; it pays ADA and tUSD.",
    );
    const paused = { ...(state as object), pause: { paused: true, resumeAt: null, active: true } } as never;
    expect(explainRefusal("pause switch", ada(1), paused, policy).reason).toBe(
      "The wallet is paused by its humans; it stays paused until the human quorum resumes it.",
    );
    const resuming = { ...(state as object), pause: { paused: true, resumeAt: now + 90 * 60_000, active: true } } as never;
    expect(explainRefusal("pause switch", ada(1), resuming, policy).reason).toMatch(/effective in 1h 30m\.$/);
  });

  it("falls back to the script's name when the state says nothing more", () => {
    const detail = explainRefusal("smart wallet", ada(1), { now, pause: null, wallet: null } as never, undefined);
    expect(detail.reason).toBe("The wallet's smart wallet script refused this payment.");
    expect(refusalText(detail)).toMatch(/^Refused on chain by the smart wallet: .* Nothing was sent\./);
  });

  it("writes durations the way people read them", () => {
    expect([inTime(1), inTime(59 * 60_000), inTime(60 * 60_000), inTime(26 * 3_600_000)]).toEqual(["1m", "59m", "1h", "1d 2h"]);
  });
});
