import { deserializeDatum } from "@meshsdk/core";

// Decoders for the inline datums SAFI reads: the wallet UTxO, the two Settings
// instances and the period-limit state. They turn Plutus JSON into plain
// values; the encoders that go the other way are the library's (`*ToData`) and
// `policyApprovalData` in ./scripts.ts.

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
  map?: { k: PlutusJson; v: PlutusJson }[];
};

function constr(value: PlutusJson | undefined, what: string): PlutusJson[] {
  const index = value?.constructor;
  if ((typeof index !== "number" && typeof index !== "bigint") || !value?.fields) {
    throw new Error(`${what}: expected a constructor`);
  }
  return value.fields;
}

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function int(value: PlutusJson | undefined, what: string): number {
  if (value?.int === undefined) throw new Error(`${what}: expected an integer`);
  return Number(value.int);
}

function bytes(value: PlutusJson | undefined, what: string): string {
  if (value?.bytes === undefined) throw new Error(`${what}: expected bytes`);
  return value.bytes;
}

function list(value: PlutusJson | undefined, what: string): PlutusJson[] {
  if (!value?.list) throw new Error(`${what}: expected a list`);
  return value.list;
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function option(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** One delegated script entry of the wallet datum, with its raw `Data`. */
export type WalletEntry = { scriptHash: string; data: PlutusJson };

export type DecodedWalletDatum = { spenders: WalletEntry[]; depositors: WalletEntry[] };

function entries(value: PlutusJson | undefined, what: string): WalletEntry[] {
  // Aiken `Pairs` serialise as a Plutus map.
  if (!value?.map) throw new Error(`${what}: expected a map`);
  return value.map.map(({ k, v }) => ({ scriptHash: bytes(k, what), data: v }));
}

export function decodeWalletDatum(cbor: string): DecodedWalletDatum {
  const [spenders, depositors] = constr(deserializeDatum<PlutusJson>(cbor), "WalletDatum");
  return {
    spenders: entries(spenders, "spenders"),
    depositors: entries(depositors, "depositors"),
  };
}

/** `SpendingPeriodState { period, acc_spend }`. */
export type PeriodState = { period: number; accSpend: number };

export function decodePeriodState(data: PlutusJson): PeriodState {
  const [period, acc] = constr(data, "SpendingPeriodState");
  return { period: int(period, "period"), accSpend: int(acc, "acc_spend") };
}

/** `PauseState { paused, resume_at }`, the pause switch's datum. */
export type PauseState = { paused: boolean; resumeAt: number | null };

export function decodePauseState(cbor: string): PauseState {
  const [paused, resumeAt] = constr(deserializeDatum<PlutusJson>(cbor), "PauseState");
  const at = option(resumeAt);
  return { paused: constrIndex(paused) === 1, resumeAt: at ? int(at, "resume_at") : null };
}

/** Whether the agent may pay at `time` under `state`. */
export function pauseActive(state: PauseState, time: number): boolean {
  return !state.paused || (state.resumeAt !== null && time >= state.resumeAt);
}

/** A Settings datum whose values are decoded by `decode`. */
export type DecodedSettings<T> = { current: T; next: T | null; nextApply: number | null };

export function decodeSettingsDatum<T>(
  cbor: string,
  decode: (value: PlutusJson) => T,
): DecodedSettings<T> {
  const [current, next, nextApply] = constr(
    deserializeDatum<PlutusJson>(cbor),
    "SettingsDatum",
  );
  const nextValue = option(next);
  const nextApplyValue = option(nextApply);
  return {
    current: decode(current!),
    next: nextValue ? decode(nextValue) : null,
    nextApply: nextApplyValue ? int(nextApplyValue, "next_apply") : null,
  };
}

/** `WalletConfig { members, threshold }`, the members Settings value. */
export type MembersConfig = { members: string[]; threshold: number };

export function decodeMembers(value: PlutusJson): MembersConfig {
  const [members, threshold] = constr(value, "WalletConfig");
  return {
    members: list(members, "members").map((m) => bytes(m, "member")),
    threshold: int(threshold, "threshold"),
  };
}

/** `PolicyApproval { spenders, depositors }`, the policy Settings value. */
export type Approval = { spenders: string[]; depositors: string[] };

export function decodeApproval(value: PlutusJson): Approval {
  const [spenders, depositors] = constr(value, "PolicyApproval");
  return {
    spenders: list(spenders, "spenders").map((h) => bytes(h, "spender")),
    depositors: list(depositors, "depositors").map((h) => bytes(h, "depositor")),
  };
}
