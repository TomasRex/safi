/**
 * Which script refused a transaction, from the error the builder raises when
 * the scripts fail during evaluation. Anything else (no funds, a network
 * error) is not a refusal and gives `null`.
 */
export type Refusal = { script: string; message: string };

/** The names SAFI gives the scripts a payment runs. */
export const SPENDER_NAMES = [
  "recipient allow list",
  "spending period limit",
  "fee cap",
  "asset allow list",
] as const;

/**
 * `withdrawals` maps each withdraw-0 script hash in the transaction to a name.
 * The chain orders script withdrawals by hash, which is how `Reward[i]` in the
 * evaluator's message points at one of them.
 */
export function explainRejection(error: unknown, withdrawals: Record<string, string>): Refusal | null {
  const message = String((error as Error)?.message ?? error);
  if (!/script evaluation failed/i.test(message)) return null;
  const reward = /Reward\[(\d+)\] failed/.exec(message);
  if (reward) {
    const hash = Object.keys(withdrawals).sort()[Number(reward[1])];
    return { script: (hash && withdrawals[hash]) ?? "a withdraw-0 script", message };
  }
  if (/Spend\[\d+\] failed/.test(message)) return { script: "smart wallet", message };
  if (/Mint\[\d+\] failed/.test(message)) return { script: "smart wallet mint", message };
  return { script: "a script", message };
}
