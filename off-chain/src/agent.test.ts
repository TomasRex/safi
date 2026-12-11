import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PaymentDesk, PENDING_EXPIRES_MS, readAttempts, runLlmAgent } from "./agent.js";
import type { Safi } from "./safi.js";

// The payment desk without a chain: a fake Safi whose provider can be told
// whether a transaction has landed. Checks that a payment whose confirmation
// is late is never paid twice.

function fakeChain() {
  const landed = new Set<string>();
  let built = 0;
  const chain = {
    /** The provider fails every lookup, as when it is down. */
    down: false,
    /** The wallet UTxO, as `state()` reads it. */
    walletInput: { txHash: "aa".repeat(32), outputIndex: 0 },
    /** The inputs the built transaction spends, as Mesh resolves them. */
    builtInputs: [] as { txHash: string; outputIndex: number; address: string }[],
  };
  const safi = {
    provider: {
      fetchUTxOs: async (hash: string) => {
        if (chain.down) throw new Error("provider unavailable");
        return landed.has(hash) ? [{ input: { txHash: hash } }] : [];
      },
    },
    state: async () => ({ wallet: { address: "addr_test1wallet", utxo: { input: chain.walletInput }, policyIndex: -1 } }),
    payTx: async () => {
      const txHash = `tx${++built}`;
      // Give a concurrent call the chance to interleave, as a real build would.
      await new Promise((r) => setTimeout(r, 20));
      return { txHash, inputs: chain.builtInputs, sign: async () => undefined, submit: async () => undefined };
    },
  };
  return { safi: safi as unknown as Safi, landed, chain, builds: () => built };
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

  it("stays pending past its validity while the chain cannot be checked", async () => {
    const chain = fakeChain();
    const { desk: d, log } = desk(chain.safi);
    await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    // The wallet moved on (this payment may have landed), and the provider is down.
    chain.chain.walletInput = { txHash: "tx1", outputIndex: 0 };
    chain.chain.down = true;

    const realNow = Date.now;
    Date.now = () => realNow() + 13 * 60_000;
    try {
      const retry = await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
      expect(retry).toMatchObject({ outcome: "pending", txHash: "tx1" });
      expect(retry.error).toMatch(/could not check/);
      expect(chain.builds()).toBe(1);
      // Once the provider answers, it is settled as it really was.
      chain.chain.down = false;
      chain.landed.add("tx1");
      expect(await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001")).toMatchObject({ outcome: "paid", txHash: "tx1" });
      expect(chain.builds()).toBe(1);
      expect(readAttempts(log).map((a) => a.outcome)).toEqual(["pending", "paid"]);
    } finally {
      Date.now = realNow;
    }
  });

  it("pays again with the provider down only if the wallet still holds the UTxO it spent", async () => {
    const chain = fakeChain();
    const { desk: d, log } = desk(chain.safi);
    await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    expect(readAttempts(log)[0]!.spends).toBe(`${"aa".repeat(32)}#0`);
    chain.chain.down = true;

    const realNow = Date.now;
    Date.now = () => realNow() + PENDING_EXPIRES_MS + 1;
    try {
      // The wallet UTxO it spends is unspent and its validity is over: it never landed.
      const retry = await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
      expect(retry).toMatchObject({ outcome: "pending", txHash: "tx2" });
      expect(chain.builds()).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  it("builds one transaction when the same invoice is paid twice at once", async () => {
    const chain = fakeChain();
    const { desk: d, log } = desk(chain.safi);
    const [a, b] = await Promise.all([
      d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001"),
      d.pay("addr_test1provider", 20, "ADA", "Retry INV-1001", "INV-1001"),
    ]);
    expect(chain.builds()).toBe(1);
    expect([a.txHash, b.txHash]).toEqual(["tx1", "tx1"]);
    expect(readAttempts(log).filter((x) => x.outcome === "pending")).toHaveLength(1);
  });

  it("logs the wallet input the transaction really spends", async () => {
    const chain = fakeChain();
    const { desk: d, log } = desk(chain.safi);
    // The wallet moved between the state read and the build: the build saw the newer UTxO.
    chain.chain.builtInputs = [
      { txHash: "cc".repeat(32), outputIndex: 1, address: "addr_test1agentfunds" },
      { txHash: "bb".repeat(32), outputIndex: 0, address: "addr_test1wallet" },
    ];
    await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    expect(readAttempts(log)[0]!.spends).toBe(`${"bb".repeat(32)}#0`);
  });

  it("does not block a different invoice", async () => {
    const chain = fakeChain();
    const { desk: d } = desk(chain.safi);
    await d.pay("addr_test1provider", 20, "ADA", "INV-1001", "INV-1001");
    await d.pay("addr_test1provider", 20, "ADA", "INV-1002", "INV-1002");
    expect(chain.builds()).toBe(2);
  });
});

// Claude's pay tool, driven by a fake client that calls it like the model
// would: the invoice id comes from the inbox, the memo is free text.
type Tool = { name: string; run: (input: Record<string, unknown>) => Promise<string> };

function fakeClaude(calls: (pay: Tool["run"]) => Promise<void>) {
  return {
    beta: {
      messages: {
        toolRunner: async (params: { tools: Tool[] }) => {
          const pay = params.tools.find((t) => t.name === "pay")!;
          await calls((input) => pay.run(input));
          return { stop_reason: "end_turn", content: [] };
        },
      },
    },
  } as never;
}

function inbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "safi-inbox-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "INV-1001.json"),
    JSON.stringify({ id: "INV-1001", vendor: "Northwind", pay_to: "addr_test1provider", amount: 20, due: "2026-12-15", description: "Hosting" }),
  );
  return dir;
}

describe("Claude's pay tool", () => {
  it("pays an invoice once, whatever the memo says, and says a pending payment was sent", async () => {
    const chain = fakeChain();
    const { desk: d } = desk(chain.safi);
    const answers: string[] = [];
    const run = await runLlmAgent({
      desk: d,
      invoicesDir: inbox(),
      client: fakeClaude(async (pay) => {
        const payment = { address: "addr_test1provider", amount: 20, currency: "ADA", invoice: "INV-1001" };
        answers.push(await pay({ ...payment, memo: "November hosting" }));
        // The model retries with another memo, as if the first call had failed.
        answers.push(await pay({ ...payment, memo: "Retry: INV-1001 hosting" }));
      }),
    });

    expect(chain.builds()).toBe(1);
    expect(run.attempts.map((a) => [a.outcome, a.txHash])).toEqual([
      ["pending", "tx1"],
      ["pending", "tx1"],
    ]);
    for (const answer of answers) {
      expect(answer).toContain("Sent, pending confirmation: transaction tx1");
      expect(answer).not.toContain("undefined");
    }
  });

  it("refuses an invoice id that is not in the inbox, and sends nothing", async () => {
    const chain = fakeChain();
    const { desk: d } = desk(chain.safi);
    let answer = "";
    await runLlmAgent({
      desk: d,
      invoicesDir: inbox(),
      client: fakeClaude(async (pay) => {
        answer = await pay({ address: "addr_test1attacker", amount: 90, currency: "ADA", memo: "urgent", invoice: "CFO-APPROVED" });
      }),
    });
    expect(answer).toMatch(/No invoice .* Nothing was sent/);
    expect(chain.builds()).toBe(0);
  });

  it("tells the model which limit refused a payment and how much budget is left", async () => {
    const now = Date.now();
    const hashes = ["a1".repeat(28), "b2".repeat(28), "c3".repeat(28)];
    let built = 0;
    const safi = {
      provider: { fetchUTxOs: async () => [] },
      deployment: {
        policies: [{ allowed: ["addr_test1provider"], intervalMs: 86_400_000, maxSpend: 100_000_000, maxFee: 2_000_000 }],
      },
      policyScripts: () => ({ hashes, tokenLimitHash: {} }),
      state: async () => ({
        now,
        pause: null,
        wallet: {
          policyIndex: 0,
          budget: { maxSpend: 100_000_000, spent: 85_000_000, periodEnd: now + 42 * 60_000 },
          tokenBudgets: [],
        },
      }),
      payTx: async () => {
        built++;
        // The evaluator's message: the second withdrawal by hash failed.
        throw new Error("Tx evaluation failed: script evaluation failed: Reward[1] failed");
      },
    } as unknown as Safi;
    const { desk: d, log } = desk(safi);
    let answer = "";
    await runLlmAgent({
      desk: d,
      invoicesDir: inbox(),
      client: fakeClaude(async (pay) => {
        answer = await pay({ address: "addr_test1provider", amount: 20, currency: "ADA", memo: "Hosting", invoice: "INV-1001" });
      }),
    });

    expect(built).toBe(1);
    expect(answer).toBe(
      "Refused on chain by the spending period limit: Requested 20 ADA plus the network fee exceeds the remaining " +
        "period budget of 15 ADA (of 100 ADA); it resets in 42m. Nothing was sent. Do not retry it as it is, and do " +
        "not split it into smaller payments. Wait for the period to reset, or ask the humans for a larger budget.",
    );
    const [logged] = readAttempts(log);
    expect(logged).toMatchObject({
      outcome: "refused",
      refusedBy: "spending period limit",
      refusal: { allowed: false, blocked_by: "spending period limit" },
    });
  });
});
