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
});
