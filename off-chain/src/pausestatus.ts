import type { PauseState } from "./datums.js";

/**
 * What the pause switch means for payments right now. The switch only stops
 * payments once the wallet's policy runs `pause_guard`: until then a paused
 * switch is a flag the chain ignores, and the panel and the CLI must not say
 * that payments are refused.
 *
 * - `active`: the guard runs and the agent may pay.
 * - `paused`: the guard runs and refuses every payment.
 * - `resuming`: paused; the quorum resumed it, effective at `resumeAt`.
 * - `unguarded`: the wallet's policy does not run the guard, so the switch,
 *   paused or not, stops nothing.
 * - `closed`: the humans closed the wallet; nothing can be paid, whatever
 *   the switch says.
 */
export type PauseStatus = "active" | "paused" | "resuming" | "unguarded" | "closed";

export function pauseStatus(pause: PauseState | null, guarded: boolean, now: number, closed = false): PauseStatus {
  if (closed) return "closed";
  if (!pause || !guarded) return "unguarded";
  if (!pause.paused || (pause.resumeAt !== null && now >= pause.resumeAt)) return "active";
  return pause.resumeAt !== null ? "resuming" : "paused";
}
