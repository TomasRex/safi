import {
  applyParamsToScript,
  type Data,
  mConStr0,
  mOutputReference,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  stringToHex,
} from "@meshsdk/core";
import {
  addressToData,
  credentialToData,
  type Credential,
  assetAllowListScript,
  feeCapScript,
  fullRecipientAllowListScript,
  lovelaceSpendingPeriodLimitScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
} from "@contracts-library/meshjs";

import { findValidator, requireBlueprint } from "./blueprint.js";

// Every script of a SAFI deployment, derived from public deployment data. No
// function here reads the chain or a key; a frontend can show addresses and
// hashes from a deployment file alone.
//
//   human_quorum (new)          M of N humans, withdraw-0
//   members Settings (reused)   current = { members: [agent], threshold: 1 }
//   policy Settings  (reused)   current = PolicyApproval { spenders, depositors }
//   safi_admin (new)            the wallet's admin, withdraw-0
//   smart_wallet (reused)       holds the funds; admin = safi_admin
//   spenders (reused)           full_recipient_allow_list,
//                               lovelace_spending_period_limit, fee_cap,
//                               and, with tokens, asset_allow_list
//   token budgets (new)         token_spending_period_limit, one per token
//   pause switch (new)          pause (one human pauses, the quorum resumes)
//                               and its spender, pause_guard

/** An output reference, as JSON. */
export type TxIn = { txHash: string; outputIndex: number };

/**
 * The spending policy the humans approve: what the three delegated scripts
 * enforce. Each value changes the scripts' hashes.
 */
export type PolicyConfig = {
  /** Bech32 addresses the agent may pay (full address: payment + stake). */
  allowed: string[];
  /** Budget period length in ms (e.g. 86_400_000 = one day). */
  intervalMs: number;
  /** Lovelace the agent may spend per period, fee included. */
  maxSpend: number;
  /** Highest fee a wallet spend may pay, in lovelace. */
  maxFee: number;
  /**
   * Native tokens the agent may pay (e.g. a stablecoin), each with its own
   * budget per period. With any, only these tokens may leave the wallet.
   * Without, the policy is the three lovelace scripts alone.
   */
  tokens?: TokenLimit[];
  /**
   * Add `pause_guard`: every payment must show the pause switch (see
   * `SafiDeployment.pause`) and is refused while it is paused.
   */
  pauseGuard?: boolean;
};

/** A token the agent may pay, and how much of it per period. */
export type TokenLimit = {
  /** Display symbol, e.g. "tUSD". */
  symbol: string;
  policyId: string;
  /** Hex asset name. */
  assetName: string;
  /** Decimal places for display (6 for most stablecoins). */
  decimals: number;
  /** Units (smallest denomination) the agent may send per period. */
  maxSpend: number;
};

/** Everything needed to re-derive a SAFI deployment. Public data only. */
export type SafiDeployment = {
  network: string;
  /** Payment key hashes of the humans in the quorum. */
  humans: string[];
  /** Signatures needed to propose, apply or close (2 for 2 of 3). */
  threshold: number;
  /** Payment key hash of the agent, the wallet's only member. */
  agent: string;
  /** Bech32 address a closed wallet's funds must go to. */
  recovery: string;
  /** Delay between a proposal's validity window and its apply, in ms. */
  applyDelayMs: number;
  /** One-shot seeds of the two Settings instances and the wallet. */
  seeds: { members: TxIn; policy: TxIn; wallet: TxIn };
  /** The pause switch, once launched: the seed its one-shot NFT consumed. */
  pause?: { seed: TxIn };
  /**
   * Every policy proposed so far, oldest first. The chain stores only script
   * hashes; this list lets tools tell which policy is current or pending and
   * rebuild its scripts.
   */
  policies: PolicyConfig[];
  /** Reference scripts published on chain, by script hash. */
  refScripts?: Record<string, TxIn>;
};

/** Asset name of the wallet NFT: "safi" in hex. */
export const WALLET_TOKEN_NAME = stringToHex("safi");

export const networkIdOf = (network: string): 0 | 1 => (network === "mainnet" ? 1 : 0);

const scriptHash = (s: PlutusScript) => resolveScriptHash(s.code, s.version);

const plutusV3 = (code: string): PlutusScript => ({ code, version: "V3" });

/** `human_quorum(humans, threshold)`. */
export function humanQuorumScript(humans: string[], threshold: number): PlutusScript {
  const code = findValidator(requireBlueprint(), "human_quorum.withdraw");
  return plutusV3(
    applyParamsToScript(code, [humans, BigInt(threshold)] as Data[], "Mesh"),
  );
}

/**
 * `safi_admin(policy_settings_policy, policy_settings_token_name,
 * wallet_token_name, quorum, recovery)`.
 */
export function safiAdminScript(p: {
  policySettingsPolicy: string;
  quorum: Credential;
  recovery: string;
}): PlutusScript {
  const code = findValidator(requireBlueprint(), "safi_admin.withdraw");
  return plutusV3(
    applyParamsToScript(
      code,
      [
        p.policySettingsPolicy,
        SETTINGS_TOKEN_NAME,
        WALLET_TOKEN_NAME,
        credentialToData(p.quorum),
        addressToData(p.recovery),
      ],
      "Mesh",
    ),
  );
}

/** `PolicyApproval { spenders, depositors }` as Plutus data. */
export function policyApprovalData(spenders: string[], depositors: string[] = []): Data {
  return mConStr0([spenders, depositors]);
}

/** The delegated scripts of a policy, in the order the wallet lists them. */
export type PolicyScripts = {
  allowList: PlutusScript;
  periodLimit: PlutusScript;
  feeCap: PlutusScript;
  /** Only with tokens: which tokens may leave the wallet. */
  assetList: PlutusScript | null;
  /** Only with `pauseGuard`: the pause switch check. */
  pauseGuard: PlutusScript | null;
  /** One budget per token, in `PolicyConfig.tokens` order. */
  tokenLimits: PlutusScript[];
  /** [allowList, periodLimit, feeCap, assetList?, ...tokenLimits, pauseGuard?] */
  all: PlutusScript[];
  /** Their hashes, in the same order: the `PolicyApproval.spenders`. */
  hashes: string[];
  /** Hashes of the scripts that keep a `SpendingPeriodState`. */
  stateful: string[];
  /** Hash of each token's budget script, by token unit (policy + name). */
  tokenLimitHash: Record<string, string>;
};

/**
 * `token_spending_period_limit(wallet, wallet_token_name, policy, asset_name,
 * interval, max_spend)`, SAFI's per-period budget for one token.
 */
export function tokenSpendingPeriodLimitScript(p: {
  wallet: Credential;
  token: TokenLimit;
  intervalMs: number;
}): PlutusScript {
  const code = findValidator(requireBlueprint(), "token_spending_period_limit.withdraw");
  return plutusV3(
    applyParamsToScript(
      code,
      [
        credentialToData(p.wallet),
        WALLET_TOKEN_NAME,
        p.token.policyId,
        p.token.assetName,
        p.intervalMs,
        p.token.maxSpend,
      ] as Data[],
      "Mesh",
    ),
  );
}

export function policyScripts(walletHash: string, policy: PolicyConfig, pausePolicy?: string): PolicyScripts {
  const wallet: Credential = { kind: "script", hash: walletHash };
  const base = { wallet, walletTokenName: WALLET_TOKEN_NAME };
  const allowList = fullRecipientAllowListScript({ ...base, allowed: policy.allowed });
  const periodLimit = lovelaceSpendingPeriodLimitScript({
    ...base,
    interval: policy.intervalMs,
    maxSpend: policy.maxSpend,
  });
  const feeCap = feeCapScript({ ...base, maxFee: policy.maxFee });
  const tokens = policy.tokens ?? [];
  const assetList = tokens.length
    ? assetAllowListScript({ ...base, allowed: tokens.map((t) => [t.policyId, [t.assetName]]) })
    : null;
  const tokenLimits = tokens.map((token) =>
    tokenSpendingPeriodLimitScript({ wallet, token, intervalMs: policy.intervalMs }),
  );
  if (policy.pauseGuard && !pausePolicy) throw new Error("This policy needs the pause switch: launch it first");
  const pauseGuard = policy.pauseGuard ? pauseGuardScript({ wallet, pausePolicy: pausePolicy! }) : null;
  const all = [
    allowList,
    periodLimit,
    feeCap,
    ...(assetList ? [assetList] : []),
    ...tokenLimits,
    ...(pauseGuard ? [pauseGuard] : []),
  ];
  const hashes = all.map(scriptHash);
  const limitHashes = tokenLimits.map(scriptHash);
  return {
    allowList,
    periodLimit,
    feeCap,
    assetList,
    tokenLimits,
    pauseGuard,
    all,
    hashes,
    stateful: [hashes[1]!, ...limitHashes],
    tokenLimitHash: Object.fromEntries(tokens.map((t, i) => [t.policyId + t.assetName, limitHashes[i]!])),
  };
}

/** A Settings instance: its script, NFT policy and address. */
export type SettingsInstance = {
  script: PlutusScript;
  policyId: string;
  tokenName: string;
  address: string;
};

function settingsInstance(
  seed: TxIn,
  quorum: Credential,
  applyDelay: number,
  networkId: 0 | 1,
): SettingsInstance {
  const script = settingsScript({
    seedUtxo: seed,
    proposeAuth: quorum,
    applyAuth: quorum,
    applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  return {
    script,
    policyId: scriptHash(script),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/** Every script and identifier of a deployment. */
export type SafiScripts = {
  networkId: 0 | 1;
  quorum: { script: PlutusScript; hash: string; credential: Credential };
  admin: { script: PlutusScript; hash: string; credential: Credential };
  members: SettingsInstance;
  policy: SettingsInstance;
  wallet: { script: PlutusScript; hash: string; address: string; tokenName: string; unit: string };
  /** The pause switch, when the deployment has one. */
  pause: { script: PlutusScript; policyId: string; address: string; unit: string } | null;
};

export const PAUSE_TOKEN_NAME = stringToHex("pause");

/** `pause(seed, humans, quorum, delay)`: the pause switch (mint + spend). */
export function pauseScript(p: { seed: TxIn; humans: string[]; quorum: Credential; delayMs: number }): PlutusScript {
  const code = findValidator(requireBlueprint(), "pause.pause.spend");
  return plutusV3(
    applyParamsToScript(
      code,
      [mOutputReference(p.seed.txHash, p.seed.outputIndex), p.humans, credentialToData(p.quorum), p.delayMs] as Data[],
      "Mesh",
    ),
  );
}

/** `pause_guard(wallet, wallet_token_name, pause_policy)`: a delegated spender. */
export function pauseGuardScript(p: { wallet: Credential; pausePolicy: string }): PlutusScript {
  const code = findValidator(requireBlueprint(), "pause_guard.pause_guard.withdraw");
  return plutusV3(
    applyParamsToScript(code, [credentialToData(p.wallet), WALLET_TOKEN_NAME, p.pausePolicy] as Data[], "Mesh"),
  );
}

export function safiScripts(d: SafiDeployment): SafiScripts {
  if (d.applyDelayMs <= 0) {
    // Settings does not validate apply_delay: zero or less would let a quorum
    // apply a change in the same breath as proposing it.
    throw new Error("applyDelayMs must be positive");
  }
  const networkId = networkIdOf(d.network);
  const quorumScript = humanQuorumScript(d.humans, d.threshold);
  const quorumHash = scriptHash(quorumScript);
  const quorum: Credential = { kind: "script", hash: quorumHash };

  const members = settingsInstance(d.seeds.members, quorum, d.applyDelayMs, networkId);
  const policy = settingsInstance(d.seeds.policy, quorum, d.applyDelayMs, networkId);

  const adminScript = safiAdminScript({
    policySettingsPolicy: policy.policyId,
    quorum,
    recovery: d.recovery,
  });
  const adminHash = scriptHash(adminScript);
  const admin: Credential = { kind: "script", hash: adminHash };

  const walletScript = smartWalletScript({
    seedUtxo: d.seeds.wallet,
    settingsPolicy: members.policyId,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin,
  });
  const walletHash = scriptHash(walletScript);

  let pause: SafiScripts["pause"] = null;
  if (d.pause) {
    const script = pauseScript({ seed: d.pause.seed, humans: d.humans, quorum, delayMs: d.applyDelayMs });
    const policyId = scriptHash(script);
    pause = {
      script,
      policyId,
      address: serializePlutusScript(script, undefined, networkId).address,
      unit: policyId + PAUSE_TOKEN_NAME,
    };
  }

  return {
    networkId,
    quorum: { script: quorumScript, hash: quorumHash, credential: quorum },
    admin: { script: adminScript, hash: adminHash, credential: admin },
    members,
    policy,
    wallet: {
      script: walletScript,
      hash: walletHash,
      address: smartWalletScriptAddress(walletScript, networkId),
      tokenName: WALLET_TOKEN_NAME,
      unit: walletHash + WALLET_TOKEN_NAME,
    },
    pause,
  };
}
