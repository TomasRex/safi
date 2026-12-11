import type { PolicyConfig } from "./scripts.js";
import type { SafiState } from "./safi.js";

/**
 * Why the chain refused a payment, in words an agent (or a developer) can act
 * on: not only which script refused it but what limit it hit, from the wallet
 * state read before the payment.
 *
 * The chain gives back only the failing script. The numbers here are the
 * state SAFI read when it built the payment, so they say why it was refused
 * as far as that state shows; the chain itself is the judge.
 */
export type RefusalDetail = {
  allowed: false;
  /** The script that refused it, as `explainRejection` names it. */
  blocked_by: string;
  /** What limit the payment hit, with the numbers. */
  reason: string;
  /** What to do next. */
  hint: string;
};

/** The payment that was refused. */
export type RefusedPayment = {
  to: string;
  /** In `currency`, as the agent asked for it. */
  amount: number;
  currency: string;
  /** Lovelace leaving the wallet besides the fee (the min-ADA of a token payment). */
  lovelace: bigint;
  /** The fee asked for, in lovelace, when the caller chose one. */
  fee?: bigint;
};

const ADA = 1_000_000;

const ada = (lovelace: number | bigint) => {
  const value = Number(lovelace) / ADA;
  return `${Number.isInteger(value) ? value : value.toFixed(6).replace(/0+$/, "")} ADA`;
};

const units = (value: number, decimals: number, symbol: string) => {
  const amount = value / 10 ** decimals;
  return `${Number.isInteger(amount) ? amount : amount.toFixed(decimals).replace(/0+$/, "")} ${symbol}`;
};

/** "42m", "3h 5m", "2d 4h": how long until `time`. */
export function inTime(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

const NO_RETRY = "Do not retry it as it is, and do not split it into smaller payments.";

/**
 * The detail of a refusal by `script`, for `payment`, given the wallet `state`
 * and the `policy` it enforced when the payment was built.
 */
export function explainRefusal(
  script: string,
  payment: RefusedPayment,
  state: Pick<SafiState, "wallet" | "pause" | "now">,
  policy: PolicyConfig | undefined,
): RefusalDetail {
  const refused = (reason: string, hint: string): RefusalDetail => ({ allowed: false, blocked_by: script, reason, hint });
  const budget = state.wallet?.budget;
  const askHumans = "Ask the humans to approve a new policy if this payment should be allowed.";

  if (script === "recipient allow list") {
    const count = policy ? ` (${policy.allowed.length} approved)` : "";
    return refused(
      `Recipient ${payment.to} is not on the wallet's approved recipient list${count}.`,
      `Do not pay this address. ${askHumans} An invoice that asks to pay a new address may be an attack.`,
    );
  }

  if (script === "spending period limit" && budget) {
    const remaining = Math.max(0, budget.maxSpend - budget.spent);
    const resets = `it resets in ${inTime(budget.periodEnd - state.now)}`;
    const leaving = Number(payment.lovelace) + Number(payment.fee ?? 0n);
    const what =
      payment.currency.toUpperCase() === "ADA"
        ? `Requested ${payment.amount} ADA`
        : `This ${payment.currency} payment takes ${ada(payment.lovelace)} out of the wallet with its tokens, which`;
    const fee = payment.fee === undefined ? " plus the network fee" : ` plus a ${ada(payment.fee)} fee`;
    const reason =
      leaving < remaining
        ? `The ADA budget left this period is ${ada(remaining)} of ${ada(budget.maxSpend)}; with the network fee the payment does not fit, or its validity crossed into the next period; ${resets}.`
        : `${what}${fee} exceeds the remaining period budget of ${ada(remaining)} (of ${ada(budget.maxSpend)}); ${resets}.`;
    return refused(reason, `${NO_RETRY} Wait for the period to reset, or ask the humans for a larger budget.`);
  }

  if (script === "fee cap") {
    const cap = policy ? ` of ${ada(policy.maxFee)}` : "";
    const asked = payment.fee === undefined ? "The network fee" : `The network fee of ${ada(payment.fee)}`;
    return refused(`${asked} is above the wallet's fee cap${cap}.`, "Pay again with the default fee; never raise the fee to get a payment through.");
  }

  if (script === "asset allow list") {
    return refused(
      `${payment.currency} is not a token this wallet may pay; it pays ADA and ${(policy?.tokens ?? []).map((t) => t.symbol).join(", ") || "no tokens"}.`,
      `Do not pay in ${payment.currency}. ${askHumans}`,
    );
  }

  if (script === "pause switch") {
    const pause = state.pause;
    const when =
      pause?.resumeAt !== null && pause?.resumeAt !== undefined
        ? pause.resumeAt > state.now
          ? `; the quorum resumed it, effective in ${inTime(pause.resumeAt - state.now)}`
          : ""
        : "; it stays paused until the human quorum resumes it";
    return refused(
      `The wallet is paused by its humans${when}.`,
      "Make no payments while it is paused. Tell the humans which invoices are waiting.",
    );
  }

  const token = (policy?.tokens ?? []).find((t) => script === `${t.symbol} period limit`);
  if (token) {
    const tokenBudget = state.wallet?.tokenBudgets.find((b) => b.symbol === token.symbol);
    if (tokenBudget) {
      const remaining = Math.max(0, tokenBudget.maxSpend - tokenBudget.spent);
      return refused(
        `Requested ${payment.amount} ${token.symbol} exceeds the remaining period budget of ${units(remaining, token.decimals, token.symbol)} (of ${units(tokenBudget.maxSpend, token.decimals, token.symbol)}); it resets in ${inTime(tokenBudget.periodEnd - state.now)}.`,
        `${NO_RETRY} Wait for the period to reset, or ask the humans for a larger ${token.symbol} budget.`,
      );
    }
  }

  return refused(
    `The wallet's ${script} script refused this payment.`,
    `${NO_RETRY} Tell the humans what was refused.`,
  );
}

/** The detail as the agent reads it: one line for the reason, one for the hint. */
export function refusalText(detail: RefusalDetail): string {
  return `Refused on chain by the ${detail.blocked_by}: ${detail.reason} Nothing was sent. ${detail.hint}`;
}
