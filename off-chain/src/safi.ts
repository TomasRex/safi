import {
  type Asset,
  type BuiltTx,
  certificate,
  guard,
  mConStr0,
  mConStr1,
  type Data,
  mint,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  serializeRewardAddress,
  spend,
  validity,
  withdrawal,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  output,
  type PartEntry,
  referenceInput,
  TxBuilder,
  type TxWallet,
  YaciProvider,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  authorizationParts,
  launchParts,
  proposalTiming,
  proposeParts,
  registerWithdrawalScript,
  slotStart,
  spendingPeriodStateToData,
  walletConfigToData,
  walletDepositParts,
  type WalletDatum,
  walletDatumToData,
  walletMintRedeemer,
  walletBurnRedeemer,
  walletCloseRedeemer,
  walletSpendRedeemer,
  walletUpdatePermissionsRedeemer,
} from "@contracts-library/meshjs";

import { chainTime } from "./chain.js";
import {
  type Approval,
  decodeApproval,
  decodeMembers,
  decodePauseState,
  decodePeriodState,
  pauseActive,
  type PauseState,
  decodeSettingsDatum,
  type DecodedSettings,
  decodeWalletDatum,
  type MembersConfig,
} from "./datums.js";
import {
  PAUSE_TOKEN_NAME,
  type TokenLimit,
  type PolicyConfig,
  policyApprovalData,
  policyScripts,
  type PolicyScripts,
  type SafiDeployment,
  type SafiScripts,
  safiScripts,
  type SettingsInstance,
  type TxIn,
} from "./scripts.js";

// The SAFI SDK: builds every SAFI transaction from the contracts-library
// MeshJS parts plus the parts SAFI's own validators need, and reads the
// deployment's state from the chain. It holds no keys: each method returns an
// UNSIGNED `BuiltTx`, and the caller signs with the right wallets (the agent
// for payments, two humans for governance). No Node-only dependencies, so the
// frontend uses it as is.

/** Reads chain state and submits. Give wallets the same object. */
export type SafiProvider = IFetcher & ISubmitter;

/** How long a payment stays valid, at most (capped by the period's end). */
export const PAY_TTL_MS = 180_000;

/** How long a propose transaction stays valid; apply waits for it to end. */
export const PROPOSE_TTL_MS = 180_000;

/**
 * Fee a wallet spend pays from the wallet itself. Paying it from the wallet
 * means the agent adds no input and gets no change output, which the
 * recipient allow list would reject (the agent's own address is not on it).
 * Keep it below the policy's `maxFee`.
 */
export const DEFAULT_SPEND_FEE = 600_000n;

/** Added to the fee per delegated script beyond the three lovelace ones. */
export const EXTRA_SCRIPT_FEE = 100_000n;

/** Lovelace locked with each Settings NFT (its datum needs more than the default). */
export const SETTINGS_MIN_LOVELACE = 3_000_000n;

export type ApplyInput = {
  payer: TxWallet;
  signers: string[];
  now?: number;
  /** Tests only: let an early apply reach the validator instead of failing here. */
  skipTimeCheck?: boolean;
};

/** End of the `[start, end)` budget period containing `time`. */
export const periodEnd = (time: number, intervalMs: number) =>
  (Math.floor(time / intervalMs) + 1) * intervalMs;

/** What the panel and the agent need to know about the wallet. */
export type SafiState = {
  wallet: {
    utxo: UTxO;
    address: string;
    lovelace: bigint;
    /** Index into `deployment.policies` of the policy the wallet enforces, or -1. */
    policyIndex: number;
    budget: {
      maxSpend: number;
      /** Spent in the period containing `now`, fee included. */
      spent: number;
      /** End of that period (POSIX ms). */
      periodEnd: number;
    } | null;
    /** Native tokens held, by unit (policy id + hex name), wallet NFT excluded. */
    tokens: Record<string, bigint>;
    /** One budget per token of the enforced policy, in units. */
    tokenBudgets: (TokenLimit & { unit: string; spent: number; periodEnd: number })[];
  } | null;
  members: DecodedSettings<MembersConfig> | null;
  /** The pause switch, when launched; `active` says whether the agent may pay now. */
  pause: (PauseState & { active: boolean }) | null;
  policy: (DecodedSettings<Approval> & {
    currentIndex: number;
    nextIndex: number;
  }) | null;
  now: number;
};

const lovelaceOf = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

const hasUnit = (utxo: UTxO, unit: string) =>
  utxo.output.amount.some((a) => a.unit === unit && BigInt(a.quantity) > 0n);

/**
 * Drop the datum hash of an inline-datum UTxO. Some indexers (Yaci Store)
 * serve the inline datum re-encoded, so its hash no longer matches and Mesh
 * refuses the UTxO; an inline datum needs no hash to be spent.
 */
const inlineOnly = (utxo: UTxO | undefined): UTxO | undefined =>
  utxo && utxo.output.plutusData
    ? { ...utxo, output: { ...utxo.output, dataHash: undefined } }
    : utxo;

const sameIn = (a: TxIn, b: { txHash: string; outputIndex: number }) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;

const signerGuards = (keyHashes: string[]) =>
  keyHashes.map((keyHash) => guard.pubKey({ keyHash }));

/** `PauseState { paused, resume_at }` as Plutus data. */
const pauseStateData = (paused: boolean, resumeAt: number | null): Data =>
  mConStr0([paused ? mConStr1([]) : mConStr0([]), resumeAt === null ? mConStr1([]) : mConStr0([resumeAt])]);

export class Safi {
  readonly deployment: SafiDeployment;
  scripts: SafiScripts;
  readonly provider: SafiProvider;
  readonly builder: TxBuilder;

  constructor(input: { provider: SafiProvider; network: NetworkInput; deployment: SafiDeployment }) {
    this.deployment = input.deployment;
    this.scripts = safiScripts(input.deployment);
    this.provider = input.provider;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  // ------------------------------------------------------- reference scripts

  /**
   * Where reference scripts live: the enterprise address of `safi_admin`.
   * That validator has no spend handler, so nothing there can ever be spent
   * and the scripts stay available for good.
   */
  get refScriptAddress(): string {
    return serializePlutusScript(this.scripts.admin.script, undefined, this.scripts.networkId).address;
  }

  /** A script as a witness: its reference output when published, else inline. */
  witness(script: PlutusScript) {
    const hash = resolveScriptHash(script.code, script.version);
    const ref = this.deployment.refScripts?.[hash];
    return ref ? { reference: ref, scriptHash: hash, version: script.version } : script;
  }

  /** Withdraw-0 invocation of a script, with the unit redeemer. */
  private invoke(script: PlutusScript): PartEntry {
    return withdrawal.plutus({
      script: this.witness(script),
      redeemer: { data: mConStr0([]) },
      amount: 0n,
    });
  }

  private stake(script: PlutusScript) {
    return { type: "SCRIPT" as const, value: resolveScriptHash(script.code, script.version) };
  }

  private register(script: PlutusScript): PartEntry {
    return certificate.stakeRegistration({
      stake: this.stake(script),
      witness: { plutus: this.witness(script), redeemer: { data: mConStr0([]) } },
    });
  }

  private deregister(script: PlutusScript): PartEntry {
    return certificate.stakeDeregistration({
      stake: this.stake(script),
      witness: { plutus: this.witness(script), redeemer: { data: mConStr0([]) } },
    });
  }

  /**
   * Publish reference scripts for the wallet, `safi_admin`, `human_quorum`
   * and the delegated scripts of policy #`index`. Returns one transaction per
   * batch (they would not fit in one) and records the out refs in the
   * deployment once `recordRefScripts` is called with the submitted hashes.
   */
  async publishRefScriptsTxs(payer: TxWallet, index = 0): Promise<{ built: BuiltTx; scripts: PlutusScript[] }[]> {
    const policy = this.policyScripts(index);
    const batches = [
      [this.scripts.wallet.script],
      [this.scripts.admin.script, this.scripts.quorum.script],
      policy.all,
    ].map((batch) =>
      batch.filter((sc) => !this.deployment.refScripts?.[resolveScriptHash(sc.code, sc.version)]),
    ).filter((batch) => batch.length > 0);
    const out: { built: BuiltTx; scripts: PlutusScript[] }[] = [];
    let after: BuiltTx[] = [];
    for (const batch of batches) {
      const parts = batch.map((scriptRef) =>
        output({ address: this.refScriptAddress, value: {}, scriptRef }),
      );
      const built = await this.builder.build(parts, { payer, ...this.keepSeeds(), after });
      out.push({ built, scripts: batch });
      after = [...after, built];
    }
    return out;
  }

  /** Remember where `scripts` were published: outputs 0.. of `txHash`. */
  recordRefScripts(txHash: string, scripts: PlutusScript[]): void {
    this.deployment.refScripts ??= {};
    scripts.forEach((sc, outputIndex) => {
      this.deployment.refScripts![resolveScriptHash(sc.code, sc.version)] = { txHash, outputIndex };
    });
  }

  // ------------------------------------------------------------------ reads

  /** The scripts of the policy at `index` in `deployment.policies`. */
  policyScripts(index: number): PolicyScripts {
    const policy = this.deployment.policies[index];
    if (!policy) throw new Error(`No policy #${index} in the deployment`);
    return policyScripts(this.scripts.wallet.hash, policy, this.scripts.pause?.policyId);
  }

  /** Index of the known policy whose script hashes are `hashes`, or -1. */
  policyIndexOf(hashes: string[]): number {
    return this.deployment.policies.findIndex((_, i) => {
      const known = this.policyScripts(i).hashes;
      return known.length === hashes.length && known.every((h, j) => h === hashes[j]);
    });
  }

  async walletUtxo(): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scripts.wallet.address);
    return inlineOnly(utxos.find((u) => hasUnit(u, this.scripts.wallet.unit)));
  }

  async pauseUtxo(): Promise<UTxO | undefined> {
    const pause = this.scripts.pause;
    if (!pause) return undefined;
    const utxos = await this.provider.fetchAddressUTxOs(pause.address);
    return inlineOnly(utxos.find((u) => hasUnit(u, pause.unit)));
  }

  async settingsUtxo(instance: SettingsInstance): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchAddressUTxOs(instance.address);
    return inlineOnly(utxos.find((u) => hasUnit(u, instance.policyId + instance.tokenName)));
  }

  private async requireUtxo<T>(utxo: Promise<T | undefined>, what: string): Promise<T> {
    const found = await utxo;
    if (found === undefined) throw new Error(`${what} not found on chain`);
    return found;
  }

  async state(now?: number): Promise<SafiState> {
    const time = now ?? (await chainTime(this.provider));
    const [walletUtxo, membersUtxo, policyUtxo, pauseUtxo] = await Promise.all([
      this.walletUtxo(),
      this.settingsUtxo(this.scripts.members),
      this.settingsUtxo(this.scripts.policy),
      this.pauseUtxo(),
    ]);
    let pause: SafiState["pause"] = null;
    if (pauseUtxo) {
      const decoded = decodePauseState(pauseUtxo.output.plutusData!);
      pause = { ...decoded, active: pauseActive(decoded, time) };
    }
    let wallet: SafiState["wallet"] = null;
    if (walletUtxo) {
      const datum = decodeWalletDatum(walletUtxo.output.plutusData!);
      const policyIndex = this.policyIndexOf(datum.spenders.map((s) => s.scriptHash));
      let budget = null;
      const tokenBudgets: NonNullable<SafiState["wallet"]>["tokenBudgets"] = [];
      if (policyIndex >= 0) {
        const config = this.deployment.policies[policyIndex]!;
        const scripts = this.policyScripts(policyIndex);
        const end = periodEnd(time, config.intervalMs);
        const spentIn = (hash: string) => {
          const entry = datum.spenders.find((s) => s.scriptHash === hash);
          const state = entry ? decodePeriodState(entry.data) : { period: 0, accSpend: 0 };
          return state.period === end ? state.accSpend : 0;
        };
        budget = { maxSpend: config.maxSpend, spent: spentIn(scripts.hashes[1]!), periodEnd: end };
        for (const token of config.tokens ?? []) {
          const unit = token.policyId + token.assetName;
          tokenBudgets.push({ ...token, unit, spent: spentIn(scripts.tokenLimitHash[unit]!), periodEnd: end });
        }
      }
      const tokens: Record<string, bigint> = {};
      for (const a of walletUtxo.output.amount) {
        if (a.unit !== "lovelace" && a.unit !== this.scripts.wallet.unit) tokens[a.unit] = BigInt(a.quantity);
      }
      wallet = {
        utxo: walletUtxo,
        address: this.scripts.wallet.address,
        lovelace: lovelaceOf(walletUtxo),
        policyIndex,
        budget,
        tokens,
        tokenBudgets,
      };
    }
    const members = membersUtxo
      ? decodeSettingsDatum(membersUtxo.output.plutusData!, decodeMembers)
      : null;
    let policy: SafiState["policy"] = null;
    if (policyUtxo) {
      const decoded = decodeSettingsDatum(policyUtxo.output.plutusData!, decodeApproval);
      policy = {
        ...decoded,
        currentIndex: this.policyIndexOf(decoded.current.spenders),
        nextIndex: decoded.next ? this.policyIndexOf(decoded.next.spenders) : -1,
      };
    }
    return { wallet, members, pause, policy, now: time };
  }

  // ------------------------------------------------------------- deployment

  /**
   * Seeds for a new deployment: three outputs to the payer, so the two
   * Settings launches and the wallet mint each spend their own one-shot UTxO.
   */
  static async seedTx(builder: TxBuilder, payer: TxWallet): Promise<BuiltTx> {
    const { changeAddress } = await builder.readPayer(payer);
    const seed = () => output({ address: changeAddress, value: { lovelace: 5_000_000n } });
    return builder.build([seed(), seed(), seed()], { payer });
  }

  /** Keep the seeds out of coin selection until each one's own step. */
  private keepSeeds(except?: TxIn) {
    const seeds = Object.values(this.deployment.seeds);
    return {
      canSelect: (utxo: { txHash: string; outputIndex: number }) =>
        !seeds.some((s) => s !== except && sameIn(s, utxo)),
    };
  }

  private async seedUtxo(seed: TxIn): Promise<UTxO> {
    const [utxo] = (await this.provider.fetchUTxOs(seed.txHash, seed.outputIndex)) as UTxO[];
    if (!utxo) throw new Error(`Seed ${seed.txHash}#${seed.outputIndex} not found`);
    return utxo;
  }

  /** Register the stake credentials of `human_quorum` and `safi_admin`. */
  async registerAuthTx(payer: TxWallet): Promise<BuiltTx | null> {
    // An earlier deployment with the same humans already registered the quorum.
    const pending = [];
    for (const sc of [this.scripts.quorum.script, this.scripts.admin.script]) {
      if (!(await this.isRegistered(sc))) pending.push(registerWithdrawalScript(sc));
    }
    if (!pending.length) return null;
    return this.builder.build(pending, { payer, ...this.keepSeeds() });
  }

  /** Whether a withdraw-0 script's stake credential is registered, when the provider can tell. */
  private async isRegistered(script: PlutusScript): Promise<boolean> {
    // Yaci Store reports accounts it has never seen as active: always register there.
    if (this.provider instanceof YaciProvider) return false;
    const fetcher = this.provider as Partial<Pick<IFetcher, "fetchAccountInfo">>;
    if (!fetcher.fetchAccountInfo) return false;
    const reward = serializeRewardAddress(resolveScriptHash(script.code, script.version), true, this.scripts.networkId);
    try {
      return (await fetcher.fetchAccountInfo(reward)).active;
    } catch {
      return false;
    }
  }

  /** Quorum authorization: the withdraw-0 plus the signing humans. */
  private quorumParts(signers: string[]): PartEntry[] {
    return [this.invoke(this.scripts.quorum.script), signerGuards(signers)];
  }

  /** Launch the members Settings: the agent alone, 1 of 1. Two humans sign. */
  async launchMembersTx(payer: TxWallet, signers: string[]): Promise<BuiltTx> {
    const seed = this.deployment.seeds.members;
    const parts = launchParts({
      script: this.scripts.members.script,
      seedUtxo: await this.seedUtxo(seed),
      datum: {
        current: walletConfigToData({ members: [this.deployment.agent], threshold: 1 }),
        next: null,
        nextApply: null,
      },
      applyAuth: this.scripts.quorum.credential,
      authorizer: { scriptCbor: this.scripts.quorum.script.code },
      networkId: this.scripts.networkId,
      minUtxoLovelace: SETTINGS_MIN_LOVELACE,
    });
    return this.builder.build([parts, signerGuards(signers)], { payer, ...this.keepSeeds(seed) });
  }

  /** Launch the policy Settings with policy #`index` approved. Two humans sign. */
  async launchPolicyTx(payer: TxWallet, signers: string[], index = 0): Promise<BuiltTx> {
    const seed = this.deployment.seeds.policy;
    const parts = launchParts({
      script: this.scripts.policy.script,
      seedUtxo: await this.seedUtxo(seed),
      datum: {
        current: policyApprovalData(this.policyScripts(index).hashes),
        next: null,
        nextApply: null,
      },
      applyAuth: this.scripts.quorum.credential,
      authorizer: { scriptCbor: this.scripts.quorum.script.code },
      networkId: this.scripts.networkId,
      minUtxoLovelace: SETTINGS_MIN_LOVELACE,
    });
    return this.builder.build([parts, signerGuards(signers)], { payer, ...this.keepSeeds(seed) });
  }

  /** The `safi_admin` withdraw-0 plus the policy Settings it reads. */
  private async adminParts(): Promise<PartEntry[]> {
    const policyUtxo = await this.requireUtxo(this.settingsUtxo(this.scripts.policy), "Policy Settings");
    return [referenceInput({ utxo: policyUtxo })];
  }

  private adminAuthorizer() {
    return { scriptCbor: this.scripts.admin.script.code };
  }

  /** The `safi_admin` withdraw-0, by reference when published. */
  private adminInvocation(): PartEntry {
    return this.invoke(this.scripts.admin.script);
  }

  /**
   * Mint the wallet NFT with the approved policy's scripts, holding `lovelace`
   * from the start. These are the library's `walletMintParts` with the
   * wallet output's value as a parameter (the library fixes it at 1.5 ADA,
   * below the minimum for a datum with three scripts).
   */
  async mintWalletTx(payer: TxWallet, lovelace: bigint, index = 0): Promise<BuiltTx> {
    const seed = this.deployment.seeds.wallet;
    const scripts = this.policyScripts(index);
    const wallet = this.scripts.wallet;
    const parts: PartEntry[] = [
      this.adminInvocation(),
      scripts.all.map((sc) => this.register(sc)),
      mint.plutus({
        script: this.witness(wallet.script),
        redeemer: { data: (tx: { output: (label: string) => number }) => walletMintRedeemer(tx.output("wallet")) },
        assets: { [wallet.tokenName]: 1n },
      }),
      spend.pubKey({ utxo: await this.seedUtxo(seed) }),
      output({
        label: "wallet",
        address: wallet.address,
        value: { lovelace, [wallet.unit]: 1n },
        datum: { type: "inline", data: walletDatumToData(this.initialDatum(scripts)) },
      }),
      await this.adminParts(),
    ];
    return this.builder.build(parts, { payer, ...this.keepSeeds(seed) });
  }

  private initialDatum(scripts: PolicyScripts): WalletDatum {
    return {
      spenders: scripts.hashes.map((scriptHash) => ({
        scriptHash,
        data: scripts.stateful.includes(scriptHash)
          ? spendingPeriodStateToData({ period: 0, accSpend: 0 })
          : 0,
      })),
      depositors: [],
    };
  }

  /** Add funds to the wallet (it has no depositor scripts: anyone may). */
  async depositTx(payer: TxWallet, lovelace: bigint, tokens: Asset[] = []): Promise<BuiltTx> {
    const walletUtxo = await this.requireUtxo(this.walletUtxo(), "Wallet");
    const datum = decodeWalletDatum(walletUtxo.output.plutusData!);
    const parts = walletDepositParts({
      script: this.scripts.wallet.script,
      walletUtxo,
      datum: this.reencode(datum.spenders, []),
      deposit: [{ unit: "lovelace", quantity: lovelace.toString() }, ...tokens],
    });
    return this.builder.build(parts, { payer, ...this.keepSeeds() });
  }

  /**
   * Re-encode the wallet's spender entries, replacing the period state when
   * `period` is given. Stateless scripts keep their canonical `0`.
   */
  private reencode(
    entries: { scriptHash: string; data: unknown }[],
    updates: { hash: string; period: number; accSpend: number }[],
  ): WalletDatum {
    return {
      spenders: entries.map((e) => {
        const period = updates.find((u) => u.hash === e.scriptHash);
        if (period) {
          return {
            scriptHash: e.scriptHash,
            data: spendingPeriodStateToData({ period: period.period, accSpend: period.accSpend }),
          };
        }
        const raw = e.data as { constructor?: number; fields?: { int?: number }[]; int?: number };
        if (raw.int !== undefined) return { scriptHash: e.scriptHash, data: Number(raw.int) };
        const fields = raw.fields ?? [];
        return {
          scriptHash: e.scriptHash,
          data: spendingPeriodStateToData({
            period: Number(fields[0]?.int ?? 0),
            accSpend: Number(fields[1]?.int ?? 0),
          }),
        };
      }),
      depositors: [],
    };
  }

  // ---------------------------------------------------------------- the agent

  /**
   * The agent pays `lovelace` to `to`. The fee comes out of the wallet and
   * counts against the period budget. The SDK checks nothing about `to` or
   * the amount: the chain decides.
   */
  async payTx(p: {
    agent: TxWallet;
    agentKeyHash: string;
    to: string;
    lovelace: bigint;
    /** Native tokens to send along, e.g. a stablecoin. */
    tokens?: Asset[];
    fee?: bigint;
    now?: number;
  }): Promise<BuiltTx> {
    const walletUtxo = await this.requireUtxo(this.walletUtxo(), "Wallet");
    const membersUtxo = await this.requireUtxo(this.settingsUtxo(this.scripts.members), "Members Settings");
    const datum = decodeWalletDatum(walletUtxo.output.plutusData!);
    const index = this.policyIndexOf(datum.spenders.map((s) => s.scriptHash));
    if (index < 0) throw new Error("The wallet enforces a policy this deployment file does not know");
    const config = this.deployment.policies[index]!;
    const scripts = this.policyScripts(index);
    // Each delegated script past the first three adds to the size and budget.
    // Never above the policy's own fee cap, which would refuse it.
    const estimate = DEFAULT_SPEND_FEE + EXTRA_SCRIPT_FEE * BigInt(scripts.all.length - 3);
    const fee = p.fee ?? (estimate < BigInt(config.maxFee) ? estimate : BigInt(config.maxFee));

    const from = slotStart(this.builder, p.now ?? (await chainTime(this.provider)));
    const end = periodEnd(from, config.intervalMs);
    const until = Math.min(from + PAY_TTL_MS, end);
    // Every stateful script moves to this period: the lovelace budget by the
    // ADA and fee leaving, each token budget by its token leaving (often 0).
    const sending = new Map((p.tokens ?? []).map((t) => [t.unit, BigInt(t.quantity)]));
    const outflow = (hash: string): number => {
      if (hash === scripts.hashes[1]) return Number(p.lovelace + fee);
      const unit = Object.keys(scripts.tokenLimitHash).find((u) => scripts.tokenLimitHash[u] === hash);
      return Number(sending.get(unit ?? "") ?? 0n);
    };
    const updates = scripts.stateful.map((hash) => {
      const entry = datum.spenders.find((s) => s.scriptHash === hash);
      const state = entry ? decodePeriodState(entry.data) : { period: 0, accSpend: 0 };
      const spent = outflow(hash);
      return { hash, period: end, accSpend: state.period === end ? state.accSpend + spent : spent };
    });

    const held = lovelaceOf(walletUtxo);
    const change: Asset[] = [
      { unit: "lovelace", quantity: (held - p.lovelace - fee).toString() },
      { unit: this.scripts.wallet.unit, quantity: "1" },
    ];
    for (const a of walletUtxo.output.amount) {
      if (a.unit === "lovelace" || a.unit === this.scripts.wallet.unit) continue;
      const left = BigInt(a.quantity) - (sending.get(a.unit) ?? 0n);
      if (left < 0n) throw new Error(`The wallet holds only ${a.quantity} of ${a.unit}`);
      if (left > 0n) change.push({ unit: a.unit, quantity: left.toString() });
    }
    const paid: Record<string, bigint> = { lovelace: p.lovelace };
    for (const [unit, quantity] of sending) paid[unit] = quantity;
    // The library's walletSpendParts, with scripts by reference.
    const parts: PartEntry[] = [
      guard.pubKey({ keyHash: p.agentKeyHash }),
      scripts.all.map((sc) => this.invoke(sc)),
      validity({ from, until }),
      spend.plutus({
        utxo: walletUtxo,
        script: this.witness(this.scripts.wallet.script),
        redeemer: { data: walletSpendRedeemer() },
      }),
      referenceInput({ utxo: membersUtxo }),
      scripts.pauseGuard ? referenceInput({ utxo: await this.requireUtxo(this.pauseUtxo(), "Pause switch") }) : [],
      output({ address: p.to, value: paid }),
      output({
        label: "wallet",
        address: walletUtxo.output.address,
        value: change,
        datum: {
          type: "inline",
          data: walletDatumToData(
            this.reencode(datum.spenders, updates),
          ),
        },
      }),
    ];
    return this.builder.build(parts, { payer: p.agent, fee });
  }

  // ------------------------------------------------------------ pause switch

  /**
   * Launch the pause switch: mint its one-shot NFT from one of the payer's
   * UTxOs, unpaused. Records `deployment.pause` (persist the deployment after
   * submitting); policies with `pauseGuard` can then be proposed.
   */
  async launchPauseTx(payer: TxWallet): Promise<BuiltTx> {
    if (this.deployment.pause) throw new Error("The pause switch is already launched");
    const { changeAddress } = await this.builder.readPayer(payer);
    const seeds = Object.values(this.deployment.seeds);
    const candidates = (await this.provider.fetchAddressUTxOs(changeAddress)).filter(
      (u) => lovelaceOf(u) >= 5_000_000n && !seeds.some((s) => sameIn(s, u.input)),
    );
    const seed = candidates.sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)))[0];
    if (!seed) throw new Error("The payer needs a UTxO of at least 5 ADA");
    this.deployment.pause = { seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex } };
    this.scripts = safiScripts(this.deployment);
    const pause = this.scripts.pause!;
    return this.builder.build(
      [
        spend.pubKey({ utxo: seed }),
        mint.plutus({ script: pause.script, redeemer: { data: mConStr0([]) }, assets: { [PAUSE_TOKEN_NAME]: 1n } }),
        output({
          address: pause.address,
          value: { lovelace: 2_000_000n, [pause.unit]: 1n },
          datum: { type: "inline", data: pauseStateData(false, null) },
        }),
      ],
      { payer, ...this.keepSeeds() },
    );
  }

  /** One human pauses the agent, effective as soon as the transaction lands. */
  async pauseTx(p: { payer: TxWallet; signer: string }): Promise<BuiltTx> {
    const pause = this.scripts.pause;
    if (!pause) throw new Error("No pause switch in this deployment");
    const utxo = await this.requireUtxo(this.pauseUtxo(), "Pause switch");
    return this.builder.build(
      [
        guard.pubKey({ keyHash: p.signer }),
        spend.plutus({ utxo, script: pause.script, redeemer: { data: mConStr0([]) } }),
        output({
          address: pause.address,
          value: { lovelace: lovelaceOf(utxo), [pause.unit]: 1n },
          datum: { type: "inline", data: pauseStateData(true, null) },
        }),
      ],
      { payer: p.payer, ...this.keepSeeds() },
    );
  }

  /**
   * The quorum schedules the end of a pause, `applyDelayMs` after this
   * transaction's validity window. Returns when payments resume.
   */
  async resumeTx(p: { payer: TxWallet; signers: string[]; now?: number }): Promise<{ built: BuiltTx; resumeAt: number }> {
    const pause = this.scripts.pause;
    if (!pause) throw new Error("No pause switch in this deployment");
    const utxo = await this.requireUtxo(this.pauseUtxo(), "Pause switch");
    const from = slotStart(this.builder, p.now ?? (await chainTime(this.provider)));
    const until = from + PAY_TTL_MS;
    const resumeAt = until + this.deployment.applyDelayMs;
    const built = await this.builder.build(
      [
        validity({ from, until }),
        this.quorumParts(p.signers),
        spend.plutus({ utxo, script: pause.script, redeemer: { data: mConStr1([]) } }),
        output({
          address: pause.address,
          value: { lovelace: lovelaceOf(utxo), [pause.unit]: 1n },
          datum: { type: "inline", data: pauseStateData(true, resumeAt) },
        }),
      ],
      { payer: p.payer, ...this.keepSeeds() },
    );
    return { built, resumeAt };
  }

  // ------------------------------------------------------------- governance

  /**
   * Two humans propose a new policy. `policy` is appended to the deployment's
   * `policies` (persist the deployment after submitting). Returns the built
   * transaction and when it can be applied.
   */
  async proposePolicyTx(p: {
    payer: TxWallet;
    signers: string[];
    policy: PolicyConfig;
    now?: number;
  }): Promise<{ built: BuiltTx; applyAfter: number; index: number }> {
    let index = this.deployment.policies.findIndex(
      (q) => JSON.stringify(q) === JSON.stringify(p.policy),
    );
    if (index < 0) {
      this.deployment.policies.push(p.policy);
      index = this.deployment.policies.length - 1;
    }
    const value = policyApprovalData(this.policyScripts(index).hashes);
    const { built, applyAfter } = await this.propose(this.scripts.policy, value, encodeApproval, p);
    return { built, applyAfter, index };
  }

  /** Two humans propose a new agent key (rotation). */
  async proposeAgentTx(p: {
    payer: TxWallet;
    signers: string[];
    agent: string;
    now?: number;
  }): Promise<{ built: BuiltTx; applyAfter: number }> {
    const value = walletConfigToData({ members: [p.agent], threshold: 1 });
    return this.propose(this.scripts.members, value, encodeMembers, p);
  }

  private async currentSettingsDatum(
    instance: SettingsInstance,
    encode: (utxo: UTxO) => { current: unknown; next: unknown; nextApply: number | null },
  ) {
    const utxo = await this.requireUtxo(this.settingsUtxo(instance), "Settings");
    return { utxo, datum: encode(utxo) };
  }

  private async propose(
    instance: SettingsInstance,
    newValue: unknown,
    encode: (utxo: UTxO) => { current: unknown; next: unknown; nextApply: number | null },
    p: { payer: TxWallet; signers: string[]; now?: number },
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const { utxo, datum } = await this.currentSettingsDatum(instance, encode);
    const validFrom = slotStart(this.builder, p.now ?? (await chainTime(this.provider)));
    const timing = { validFrom, applyDelay: this.deployment.applyDelayMs, ttlMs: PROPOSE_TTL_MS };
    const parts = proposeParts({
      ...timing,
      script: instance.script,
      settingsUtxo: utxo,
      datum: datum as never,
      newValue: newValue as never,
      proposeAuth: this.scripts.quorum.credential,
      authorizer: { scriptCbor: this.scripts.quorum.script.code },
    });
    const built = await this.builder.build([parts, signerGuards(p.signers)], { payer: p.payer });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /** Two humans apply the pending policy change once its delay has passed. */
  async applyPolicyTx(p: ApplyInput): Promise<BuiltTx> {
    return this.apply(this.scripts.policy, encodeApproval, p);
  }

  /** Two humans apply the pending agent rotation once its delay has passed. */
  async applyAgentTx(p: ApplyInput): Promise<BuiltTx> {
    return this.apply(this.scripts.members, encodeMembers, p);
  }

  private async apply(
    instance: SettingsInstance,
    encode: (utxo: UTxO) => { current: unknown; next: unknown; nextApply: number | null },
    p: ApplyInput,
  ): Promise<BuiltTx> {
    const { utxo, datum } = await this.currentSettingsDatum(instance, encode);
    const validFrom = slotStart(this.builder, p.now ?? (await chainTime(this.provider)));
    const parts = applyParts({
      script: instance.script,
      settingsUtxo: utxo,
      // `skipTimeCheck` hides the real next_apply from the library's own
      // pre-check, so the transaction reaches the validator, which reads the
      // real one from the UTxO. Only tests use it, to show the chain refuses.
      datum: (p.skipTimeCheck ? { ...datum, nextApply: validFrom } : datum) as never,
      validFrom,
      applyAuth: this.scripts.quorum.credential,
      authorizer: { scriptCbor: this.scripts.quorum.script.code },
    });
    return this.builder.build([parts, signerGuards(p.signers)], { payer: p.payer });
  }

  /**
   * Rewrite the wallet to the policy currently approved in the policy
   * Settings. Anyone may send it: `safi_admin` checks it against the approval.
   * `policyIndex` overrides which policy to write (to test that the admin
   * refuses anything else).
   */
  async updatePermissionsTx(p: { payer: TxWallet; policyIndex?: number }): Promise<BuiltTx> {
    const state = await this.state();
    if (!state.wallet) throw new Error("Wallet not found on chain");
    const target = p.policyIndex ?? state.policy?.currentIndex ?? -1;
    if (target < 0) throw new Error("The approved policy is not in this deployment file");
    const oldIndex = state.wallet.policyIndex;
    if (oldIndex < 0) throw new Error("The wallet enforces a policy this deployment file does not know");
    const oldScripts = this.policyScripts(oldIndex);
    const newScripts = this.policyScripts(target);
    const oldDatum = decodeWalletDatum(state.wallet.utxo.output.plutusData!);

    const kept = (hash: string) => oldScripts.hashes.includes(hash);
    const newDatum: WalletDatum = {
      spenders: newScripts.hashes.map((scriptHash) => {
        if (kept(scriptHash)) {
          const old = oldDatum.spenders.find((s) => s.scriptHash === scriptHash)!;
          return this.reencode([old], []).spenders[0]!;
        }
        return {
          scriptHash,
          data: newScripts.stateful.includes(scriptHash)
            ? spendingPeriodStateToData({ period: 0, accSpend: 0 })
            : 0,
        };
      }),
      depositors: [],
    };
    const added = newScripts.all.filter((_, i) => !kept(newScripts.hashes[i]!));
    const removed = oldScripts.all.filter((_, i) => !newScripts.hashes.includes(oldScripts.hashes[i]!));
    // The library's walletUpdatePermissionsParts, with scripts by reference.
    const walletUtxo = state.wallet.utxo;
    const parts: PartEntry[] = [
      this.adminInvocation(),
      removed.map((sc) => this.deregister(sc)),
      added.map((sc) => this.register(sc)),
      spend.plutus({
        utxo: walletUtxo,
        script: this.witness(this.scripts.wallet.script),
        redeemer: {
          data: (tx: { output: (label: string) => number }) =>
            walletUpdatePermissionsRedeemer(tx.output("wallet")),
        },
      }),
      output({
        label: "wallet",
        address: walletUtxo.output.address,
        value: walletUtxo.output.amount,
        datum: { type: "inline", data: walletDatumToData(newDatum) },
      }),
    ];
    return this.builder.build([parts, await this.adminParts()], { payer: p.payer });
  }

  /**
   * Kill switch: two humans close the wallet and its funds go to the recovery
   * address. `to` overrides the destination (to test that the admin refuses).
   */
  async closeTx(p: { payer: TxWallet; signers: string[]; to?: string }): Promise<BuiltTx> {
    const state = await this.state();
    if (!state.wallet) throw new Error("Wallet not found on chain");
    const scripts = this.policyScripts(state.wallet.policyIndex);
    // The library's walletCloseParts, with scripts by reference.
    const parts: PartEntry[] = [
      this.adminInvocation(),
      scripts.all.map((sc) => this.deregister(sc)),
      spend.plutus({
        utxo: state.wallet.utxo,
        script: this.witness(this.scripts.wallet.script),
        redeemer: { data: walletCloseRedeemer() },
      }),
      mint.plutus({
        script: this.witness(this.scripts.wallet.script),
        redeemer: { data: walletBurnRedeemer() },
        assets: { [this.scripts.wallet.tokenName]: -1n },
      }),
    ];
    return this.builder.build(
      [
        parts,
        this.quorumParts(p.signers),
        output({
          address: p.to ?? this.deployment.recovery,
          value: { lovelace: state.wallet.lovelace, ...state.wallet.tokens },
        }),
      ],
      { payer: p.payer },
    );
  }
}

// Settings datums re-encoded from their decoded values, for the library's
// propose/apply parts (they take the input datum as Mesh `Data`).

function encodeApproval(utxo: UTxO) {
  const d = decodeSettingsDatum(utxo.output.plutusData!, decodeApproval);
  return {
    current: policyApprovalData(d.current.spenders, d.current.depositors),
    next: d.next ? policyApprovalData(d.next.spenders, d.next.depositors) : null,
    nextApply: d.nextApply,
  };
}

function encodeMembers(utxo: UTxO) {
  const d = decodeSettingsDatum(utxo.output.plutusData!, decodeMembers);
  return {
    current: walletConfigToData(d.current),
    next: d.next ? walletConfigToData(d.next) : null,
    nextApply: d.nextApply,
  };
}
