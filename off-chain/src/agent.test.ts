import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PaymentDesk, PENDING_EXPIRES_MS, readAttempts } from "./agent.js";
import type { Safi } from "./safi.js";

// The payment desk without a chain: a fake Safi whose provider can be told
// whether a transaction has landed. Checks that a payment whose confirmation
// is late is never paid twice.

function fakeChain() {
  const landed = new Set<string>();
  let built = 0;
  const safi = {
    provider: {
      fetchUTxOs: async (hash: string) => (landed.has(hash) ? [{ input: { txHash: hash } }] : []),
    },
    state: async () => ({ wallet: null }),
    payTx: async () => {
      const txHash = `tx${++built}`;
      return { txHash, sign: async () => undefined, submit: async () => undefined };
    },
  };
  return { safi: safi as unknown as Safi, landed, builds: () => built };
}

function desk(safi: Safi) {
  const log = join(mkdtempSync(join(tmpdir(), "safi-desk-")), "attempts.jsonl");
  // Waits 50 ms for a confirmation instead of minutes.
  return { desk: new PaymentDesk(safi, {} as never, "ab".repeat(28), log, 50), log };
}

describe("a late confirmation", () => {
  it("is logged as pending, and a retry pays nothing until it is settled", async () => {
    const chain = fakeChain();
    const { desk: d, log } = desk(chain.safi);

    const first = await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    expect(first).toMatchObject({ outcome: "pending", txHash: "tx1" });
    expect(readAttempts(log).map((a) => a.outcome)).toEqual(["pending"]);

    // Run again before the chain shows it: no second transaction.
    const retry = await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    expect(retry).toMatchObject({ outcome: "pending", txHash: "tx1" });
    expect(chain.builds()).toBe(1);

    // It lands: the next run records it as paid and still builds nothing.
    chain.landed.add("tx1");
    const later = await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    expect(later).toMatchObject({ outcome: "paid", txHash: "tx1" });
    expect(chain.builds()).toBe(1);
    expect(readAttempts(log).map((a) => a.outcome)).toEqual(["pending", "paid"]);
  });

  it("pays again only once the pending payment can no longer land", async () => {
    const chain = fakeChain();
    const { desk: d } = desk(chain.safi);
    await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");

    const realNow = Date.now;
    Date.now = () => realNow() + PENDING_EXPIRES_MS + 1;
    try {
      const retry = await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
      expect(retry).toMatchObject({ outcome: "pending", txHash: "tx2" });
      expect(chain.builds()).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  it("does not block a different invoice", async () => {
    const chain = fakeChain();
    const { desk: d } = desk(chain.safi);
    await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    await d.pay("addr_test1provider", 20, "ADA", "INV-1002", "INV-1002");
    expect(chain.builds()).toBe(2);
  });
});
