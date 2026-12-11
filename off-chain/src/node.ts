import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { config as loadDotenv, parse as parseDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import type { PolicyConfig, SafiDeployment } from "./scripts.js";

// Node-only helpers: environment, providers, test wallets from mnemonics and
// the deployment file. The browser frontend has its own equivalents.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url?: string; projectId?: string }
  | { kind: "koios"; url: string; apiKey?: string };

/** The test wallets SAFI uses, by role. All are throwaway test keys. */
export const ROLES = ["AGENT", "HUMAN_1", "HUMAN_2", "HUMAN_3"] as const;
export type Role = (typeof ROLES)[number];

/**
 * The humans who sign a quorum step, from `SIGNERS` (e.g. "HUMAN_1,HUMAN_3").
 * Blank or unset means HUMAN_1 and HUMAN_2: `.env.example` ships `SIGNERS=`,
 * which must not read as a list with one empty role. Refuses anything but
 * distinct human roles, and fewer than `threshold`.
 */
export function signerRoles(value: string | undefined, threshold = 2): Role[] {
  const listed = (value ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  const roles = listed.length ? listed : ["HUMAN_1", "HUMAN_2"];
  const humans = ROLES.filter((r) => r !== "AGENT") as string[];
  for (const role of roles) {
    if (!humans.includes(role)) throw new Error(`SIGNERS: ${role} is not a human; use ${humans.join(", ")}`);
  }
  if (new Set(roles).size !== roles.length) throw new Error(`SIGNERS: ${roles.join(",")} names a human twice`);
  if (roles.length < threshold) throw new Error(`SIGNERS: the quorum needs ${threshold} humans, got ${roles.join(",")}`);
  return roles as Role[];
}

export type SafiEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  /**
   * `<ROLE>_MNEMONIC`, when set. Read on first use, so a process only ever
   * reads the keys of the roles it signs for (see `readMnemonic`).
   */
  mnemonics: Partial<Record<Role, string[]>>;
};

/**
 * Load the environment: the shared ../.env (network and devnet connection,
 * written by `just -f devnet/Justfile dev`) and the gitignored .env.local
 * (secrets: provider keys and test mnemonics). Never overrides process.env.
 *
 * Keys: one file per role, keys/<ROLE>.env (gitignored), holding that role's
 * `<ROLE>_MNEMONIC`. Each process opens only the files of the roles it signs
 * for: the agent reads keys/AGENT.env and never a human's key, the panel only
 * its pauser's, and the public panel none. A `<ROLE>_MNEMONIC` in .env.local
 * or the environment still works, for a single-machine demo.
 *
 * Provider, in order: INDEXER_URL (a local devnet) → PROVIDER=koios (KOIOS_URL,
 * optional KOIOS_API_KEY) → BLOCKFROST_PROJECT_ID → DEMETER_API_KEY → Koios
 * with no key, when none of these is set.
 */
export function loadEnv(envFiles = ["../.env", ".env.local", ".env"]): SafiEnv {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  const e = (key: string) => (process.env[key] ?? "").trim();
  const network = (e("CARDANO_NETWORK") || "preprod") as Network;
  if (!(network in NETWORK_IDS)) {
    throw new Error("CARDANO_NETWORK must be one of preview | preprod | mainnet");
  }

  let provider: ProviderConfig;
  if (e("INDEXER_URL")) {
    provider = { kind: "yaci", url: e("INDEXER_URL"), adminUrl: e("YACI_ADMIN_URL") || undefined };
  } else if (e("PROVIDER") === "koios") {
    provider = {
      kind: "koios",
      url: e("KOIOS_URL") || `https://${network}.koios.rest/api/v1`,
      apiKey: e("KOIOS_API_KEY") || undefined,
    };
  } else if (e("BLOCKFROST_PROJECT_ID")) {
    provider = { kind: "blockfrost", projectId: e("BLOCKFROST_PROJECT_ID") };
  } else if (e("DEMETER_API_KEY")) {
    provider = {
      kind: "blockfrost",
      // The port URL as cardano-init builds it; DEMETER_URL overrides it
      // with the one Demeter's console shows, if they differ.
      url:
        e("DEMETER_URL") ||
        `https://${e("DEMETER_API_KEY")}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`,
    };
  } else {
    // Nothing configured: Koios, which needs no key, so a fresh clone reads
    // the chain with no setup.
    provider = { kind: "koios", url: `https://${network}.koios.rest/api/v1` };
  }

  const mnemonics: SafiEnv["mnemonics"] = {};
  for (const role of ROLES) {
    Object.defineProperty(mnemonics, role, {
      enumerable: true,
      get: () => readMnemonic(role),
    });
  }
  return { network, networkId: NETWORK_IDS[network], provider, mnemonics };
}

/** Where each role's key file lives. */
export const KEYS_DIR = process.env.SAFI_KEYS_DIR ?? "keys";

/** A role's mnemonic: keys/<ROLE>.env first, then `<ROLE>_MNEMONIC`. */
export function readMnemonic(role: Role): string[] | undefined {
  const file = `${KEYS_DIR}/${role}.env`;
  const fromFile = existsSync(file) ? parseDotenv(readFileSync(file))[`${role}_MNEMONIC`] : undefined;
  const words = (fromFile ?? process.env[`${role}_MNEMONIC`] ?? "").trim();
  return words ? words.split(/\s+/) : undefined;
}

export function createProvider(config: ProviderConfig, network: Network): ChainProvider {
  switch (config.kind) {
    case "yaci":
      return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
    case "koios": {
      const koiosNetwork = network === "mainnet" ? "api" : network;
      return config.apiKey
        ? new KoiosProvider(koiosNetwork as "preprod", config.apiKey)
        : new KoiosProvider(koiosNetwork as "preprod");
    }
    case "blockfrost":
      return new BlockfrostProvider((config.url ?? config.projectId)!);
  }
}

/**
 * The network to build for. A public network by name; a local devnet as a
 * `customNetwork` with the slot clock read from the devnet itself.
 */
export async function resolveNetwork(env: SafiEnv, provider: ChainProvider): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // Yaci Store has no genesis endpoint: keep 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/** A mnemonic-backed test wallet sharing `provider` (see the Justfile note). */
export async function walletFromMnemonic(
  words: string[],
  provider: ChainProvider,
  networkId: 0 | 1,
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

export function requireMnemonic(env: SafiEnv, role: Role): string[] {
  const words = env.mnemonics[role];
  if (!words) throw new Error(`Put ${role}_MNEMONIC (a test wallet) in off-chain/${KEYS_DIR}/${role}.env`);
  return words;
}

/** Payment key hash of a wallet's change address. */
export async function keyHashOf(wallet: MeshWallet): Promise<string> {
  const { pubKeyHash } = deserializeAddress(await wallet.getChangeAddress());
  return pubKeyHash;
}

/** Where a network's deployment is stored (public data, committed). */
export const deploymentPath = (network: string) => `../deployments/${network}.json`;

export function loadDeployment(path: string): SafiDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as SafiDeployment;
}

export function saveDeployment(deployment: SafiDeployment, path: string, extra?: object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...deployment, ...extra }, null, 2)}\n`);
}

/** On a local Yaci devnet, fund an address from its faucet (ADA, not lovelace). */
export async function topupOnDevnet(provider: ChainProvider, address: string, ada: number): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, String(ada));
    return true;
  }
  return false;
}

/** What `deploy` reads: the recovery address, the policy and the wait. */
export type DeployConfig = {
  recovery: string;
  applyDelayMs: number;
  policy: PolicyConfig;
  depositAda?: number;
};

/**
 * Every mistake in a deploy config, before anything is sent: placeholder
 * addresses, a token whose policy id was never filled in (the example ships
 * one to replace), amounts that are not positive whole numbers. An empty
 * list means it can be deployed. A policy without `tokens` is ADA only.
 */
export function deployConfigErrors(config: DeployConfig, networkId: 0 | 1): string[] {
  const errors: string[] = [];
  const prefix = networkId === 1 ? "addr1" : "addr_test1";
  const address = (value: unknown, what: string) => {
    if (typeof value !== "string" || !value.startsWith(prefix)) {
      errors.push(`${what}: ${JSON.stringify(value)} is not a ${prefix}… address`);
      return;
    }
    try {
      deserializeAddress(value);
    } catch {
      errors.push(`${what}: ${JSON.stringify(value)} is not a valid address`);
    }
  };
  const whole = (value: unknown, what: string) => {
    if (!Number.isSafeInteger(value) || (value as number) <= 0) errors.push(`${what} must be a positive whole number`);
  };
  address(config.recovery, "recovery");
  whole(config.applyDelayMs, "applyDelayMs");
  if (config.depositAda !== undefined) whole(config.depositAda, "depositAda (whole ADA)");
  const policy = config.policy;
  if (!policy) return [...errors, "policy is missing"];
  if (!policy.allowed?.length) errors.push("policy.allowed must list at least one provider");
  policy.allowed?.forEach((a, i) => address(a, `policy.allowed[${i}]`));
  whole(policy.intervalMs, "policy.intervalMs");
  whole(policy.maxSpend, "policy.maxSpend");
  whole(policy.maxFee, "policy.maxFee");
  if (policy.pauseGuard) {
    // The guard needs the pause switch, which is launched after the wallet.
    errors.push('policy.pauseGuard: deploy without it, then add it: "pause launch", "pause policy", propose, apply, update');
  }
  (policy.tokens ?? []).forEach((t, i) => {
    const what = `policy.tokens[${i}] (${t.symbol})`;
    if (!/^[0-9a-f]{56}$/.test(t.policyId)) {
      errors.push(`${what}: policyId must be 56 hex characters (mint tUSD first, or remove "tokens" for ADA only)`);
    }
    if (!/^([0-9a-f]{2}){0,32}$/.test(t.assetName)) errors.push(`${what}: assetName must be hex, at most 32 bytes`);
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 18) errors.push(`${what}: decimals must be 0 to 18`);
    whole(t.maxSpend, `${what}.maxSpend`);
  });
  return errors;
}
