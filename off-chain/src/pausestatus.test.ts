import { describe, expect, it } from "vitest";
import { pauseStatus } from "./pausestatus.js";

// The panel and the CLI say "paused" only when the chain would refuse a
// payment: a switch the wallet's policy does not check stops nothing.

const now = 1_765_000_000_000;

describe("the pause status", () => {
  it("is never paused while the wallet's policy does not run the guard", () => {
    expect(pauseStatus({ paused: true, resumeAt: null }, false, now)).toBe("unguarded");
    expect(pauseStatus({ paused: false, resumeAt: null }, false, now)).toBe("unguarded");
  });

  it("follows the switch once the guard runs", () => {
    expect(pauseStatus({ paused: false, resumeAt: null }, true, now)).toBe("active");
    expect(pauseStatus({ paused: true, resumeAt: null }, true, now)).toBe("paused");
    expect(pauseStatus({ paused: true, resumeAt: now + 60_000 }, true, now)).toBe("resuming");
    expect(pauseStatus({ paused: true, resumeAt: now }, true, now)).toBe("active");
  });

  it("says closed before anything else once the wallet is gone", () => {
    expect(pauseStatus({ paused: false, resumeAt: null }, false, now, true)).toBe("closed");
    expect(pauseStatus({ paused: true, resumeAt: null }, true, now, true)).toBe("closed");
    expect(pauseStatus(null, false, now, true)).toBe("closed");
  });
});
