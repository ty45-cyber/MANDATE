// MandateService — the on-chain lifecycle of a bounded agent wallet.
//
// Composition (all from @contracts-library/meshjs, nothing re-implemented):
//   Settings instance    holds WalletConfig { members: [agentKeyHash], threshold: 1 }
//   Smart Wallet         NFT-bearing UTxO; owner (admin) administers/closes,
//                        agent (sole member) spends
//   Delegated spenders   lovelace_spending_limit (bound = maxPerTx + 1)
//                        lovelace_spending_period_limit (fixed-period budget)
//                        full_recipient_allow_list (merchants + operational)
//                        fee_cap
//
// Authority separation is the product: the owner wallet signs launch/mint/
// fund/update/revoke/close; the agent wallet signs ordinary spends and can
// do nothing else. The service is untrusted for policy — validators decide.

import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  type PlutusScript,
  resolveScriptHash,
  TxBuilder,
  toMeshUtxo,
  type TxWallet,
  type UTxO,
  networkConfig,
} from "@meshsdk/core";
import {
  applyParts,
  feeCapScript,
  fullRecipientAllowListScript,
  launchParts,
  lovelaceSpendingLimitScript,
  lovelaceSpendingPeriodLimitScript,
  proposeParts,
  proposalTiming,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  spendingPeriodStateToData,
  type WalletConfig,
  type WalletDatum,
  type WalletParams,
  walletCloseParts,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  walletUpdatePermissionsParts,
  slotStart,
} from "@contracts-library/meshjs";

import { randomUUID } from "node:crypto";

import { chainTime } from "../settings.js";
import {
  effectiveAccSpend,
  formatAda,
  isValidAddress,
  nextPeriodState,
  periodEndFor,
  PreflightError,
  preflightSpend,
  strictBound,
  toScriptNumber,
  validatePolicy,
  type MandatePolicy,
  type PeriodState,
} from "./policy.js";
import { WalletSpendQueue } from "./queue.js";
import { assertSignableByAgent, IsolatedAgentSigner } from "./signer.js";
import { IntentStore, type PaymentIntentRecord } from "./store.js";

export const MANDATE_TOKEN_NAME = "4d414e44415445"; // hex "MANDATE"

/**
 * MeshJS input selection evaluates scripts against a provisional change
 * output at this placeholder address (see `@cardano-sdk/input-selection`
 * RoundRobinRandomImprove) before rewriting it to the real change address.
 * The recipient allow-list checks every output, so a strict list must
 * authorise this placeholder or every evaluation fails. It controls no key
 * and receives nothing in the final transaction; it is included here and
 * documented, not hidden.
 */
export const FEE_ESTIMATION_CHANGE_ADDRESS =
  "addr_test1qqydn46r6mhge0kfpqmt36m6q43knzsd9ga32n96m89px3nuzcjqw982pcftgx53fu5527z2cj2tkx2h8ux2vxsg475qypp3m9";

export interface MandateDeployment {
  mandateId: string;
  /** Label of the network this deployment lives on ("preprod" / "devnet"). */
  networkLabel: string;
  settings: {
    seedUtxo: { txHash: string; outputIndex: number };
    proposerKeyHash: string;
    applierKeyHash: string;
    applyDelayMs: number;
    scriptAddress: string;
    policyId: string;
  };
  wallet: {
    seedUtxo: { txHash: string; outputIndex: number };
    adminKeyHash: string;
    scriptAddress: string;
    /** Wallet NFT policy id (= wallet script hash). */
    policyId: string;
    nftUnit: string;
  };
  agentKeyHash: string;
  ownerAddress: string;
  agentAddress: string;
  policy: {
    maxPerTxLovelace: string;
    periodIntervalMs: number;
    maxPerPeriodLovelace: string;
    merchantRecipients: string[];
    feeCapLovelace: string;
  };
  /** Non-merchant addresses the on-chain allow-list must also authorise. */
  operationalRecipients: string[];
}

export type MandateProvider = IFetcher & ISubmitter;

export interface MandateServiceInput {
  provider: MandateProvider;
  network: NetworkInput;
  /** Owner/admin wallet: launch, mint, fund, update, revoke, close. */
  ownerWallet: TxWallet;
  /** Agent wallet: signs ordinary spends (fee payer) and nothing else. */
  agentWallet: TxWallet;
  deployment?: MandateDeployment;
}

export interface MandateState {
  balanceLovelace: bigint;
  periodState: PeriodState;
  periodSpentLovelace: bigint;
  members: string[];
  threshold: number;
  agentActive: boolean;
  walletUtxo: UTxO;
  settingsUtxo: UTxO;
  settingsDatum: SettingsDatum;
}

/** The four delegated spender scripts for a wallet + policy. */
export interface SpenderSet {
  limit: PlutusScript;
  period: PlutusScript;
  allowlist: PlutusScript;
  feeCap: PlutusScript;
  scripts: PlutusScript[];
  hashes: { limit: string; period: string; allowlist: string; feeCap: string };
  initialDatum: WalletDatum;
}

export function policyOf(deployment: MandateDeployment): MandatePolicy {
  return {
    maxPerTxLovelace: BigInt(deployment.policy.maxPerTxLovelace),
    periodIntervalMs: deployment.policy.periodIntervalMs,
    maxPerPeriodLovelace: BigInt(deployment.policy.maxPerPeriodLovelace),
    merchantRecipients: [...deployment.policy.merchantRecipients],
    feeCapLovelace: BigInt(deployment.policy.feeCapLovelace),
  };
}

/**
 * The full on-chain allow-list: merchants plus the agent's operational
 * addresses (its change address, the addresses its funding UTxOs sit on,
 * and MeshJS's fee-estimation placeholder). The agent address can receive
 * only payer change; amounts remain capped on-chain by the other scripts.
 */
export function effectiveAllowlist(
  merchantRecipients: string[],
  agentAddress: string,
  agentUtxoAddresses: string[],
): string[] {
  return [
    ...new Set([
      ...merchantRecipients,
      agentAddress,
      ...agentUtxoAddresses,
      FEE_ESTIMATION_CHANGE_ADDRESS,
    ]),
  ];
}

/** Build the four spender scripts pinned to one wallet. Pure. */
export function spenderSet(
  walletHash: string,
  policy: MandatePolicy,
  operationalRecipients: string[],
): SpenderSet {
  const wallet = { kind: "script", hash: walletHash } as const;
  const limit = lovelaceSpendingLimitScript({
    wallet,
    walletTokenName: MANDATE_TOKEN_NAME,
    bound: toScriptNumber(strictBound(policy.maxPerTxLovelace), "per-transaction bound"),
  });
  const period = lovelaceSpendingPeriodLimitScript({
    wallet,
    walletTokenName: MANDATE_TOKEN_NAME,
    interval: policy.periodIntervalMs,
    maxSpend: toScriptNumber(policy.maxPerPeriodLovelace, "period maximum"),
  });
  const allowlist = fullRecipientAllowListScript({
    wallet,
    walletTokenName: MANDATE_TOKEN_NAME,
    allowed: [...policy.merchantRecipients, ...operationalRecipients],
  });
  const feeCap = feeCapScript({
    wallet,
    walletTokenName: MANDATE_TOKEN_NAME,
    maxFee: toScriptNumber(policy.feeCapLovelace, "fee cap"),
  });
  const scripts = [limit, period, allowlist, feeCap];
  const hashes = {
    limit: resolveScriptHash(limit.code, limit.version),
    period: resolveScriptHash(period.code, period.version),
    allowlist: resolveScriptHash(allowlist.code, allowlist.version),
    feeCap: resolveScriptHash(feeCap.code, feeCap.version),
  };
  const initialDatum: WalletDatum = {
    spenders: [
      { scriptHash: hashes.limit, data: 0 },
      {
        scriptHash: hashes.period,
        data: spendingPeriodStateToData({ period: 0, accSpend: 0 }),
      },
      { scriptHash: hashes.allowlist, data: 0 },
      { scriptHash: hashes.feeCap, data: 0 },
    ],
    depositors: [],
  };
  return { limit, period, allowlist, feeCap, scripts, hashes, initialDatum };
}

/** Continuation datum for a spend: period state advanced, the rest kept. */
export function spendDatum(set: SpenderSet, next: PeriodState): WalletDatum {
  return {
    spenders: [
      { scriptHash: set.hashes.limit, data: 0 },
      {
        scriptHash: set.hashes.period,
        data: spendingPeriodStateToData({ period: next.period, accSpend: Number(next.accSpend) }),
      },
      { scriptHash: set.hashes.allowlist, data: 0 },
      { scriptHash: set.hashes.feeCap, data: 0 },
    ],
    depositors: [],
  };
}

// --- Datum decoding (deserializeDatum tree shapes) ---------------------------

interface PJson {
  constructor?: bigint;
  fields?: PJson[];
  int?: bigint;
  bytes?: string;
  list?: PJson[];
  map?: { k: PJson; v: PJson }[];
}

function asBigInt(value: bigint | number | undefined, what: string): bigint {
  if (value === undefined) throw new Error(`Malformed datum: missing ${what}`);
  return BigInt(value);
}

/** Decode a WalletDatum: spender script hash → its raw Data node. */
export function decodeWalletDatum(
  datumCbor: string,
): { spenders: Map<string, PJson>; depositors: Map<string, PJson> } {
  const json = deserializeDatum<PJson>(datumCbor);
  const [spendersNode, depositorsNode] = json.fields ?? [];
  const toMap = (node: PJson | undefined): Map<string, PJson> => {
    const out = new Map<string, PJson>();
    for (const entry of node?.map ?? []) {
      if (entry.k.bytes) out.set(entry.k.bytes, entry.v);
    }
    return out;
  };
  return { spenders: toMap(spendersNode), depositors: toMap(depositorsNode) };
}

/** Decode the period-limit state for one spender entry. */
export function decodePeriodState(node: PJson): PeriodState {
  const fields = node.fields ?? [];
  return {
    period: Number(asBigInt(fields[0]?.int, "period")),
    accSpend: asBigInt(fields[1]?.int, "accSpend"),
  };
}

function decodeWalletConfig(node: PJson | undefined): WalletConfig {
  const membersNode = node?.fields?.[0]?.list ?? [];
  const members = membersNode
    .map((m) => m.bytes)
    .filter((b): b is string => typeof b === "string");
  return { members, threshold: Number(asBigInt(node?.fields?.[1]?.int, "threshold")) };
}

/** Decode a Settings datum whose value is a WalletConfig. */
export function decodeSettingsDatum(datumCbor: string): {
  current: WalletConfig;
  next: WalletConfig | null;
  nextApply: number | null;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PJson>(datumCbor);
  const [currentNode, nextNode, nextApplyNode] = json.fields ?? [];
  const current = decodeWalletConfig(currentNode);
  const next =
    nextNode?.constructor === 0n ? decodeWalletConfig(nextNode.fields?.[0]) : null;
  const nextApply =
    nextApplyNode?.constructor === 0n
      ? Number(asBigInt(nextApplyNode.fields?.[0]?.int, "nextApply"))
      : null;
  return {
    current,
    next,
    nextApply,
    datum: {
      current: walletConfigToData(current),
      next: next ? walletConfigToData(next) : null,
      nextApply,
    },
  };
}

// --- Small helpers -----------------------------------------------------------

async function keyHashOf(wallet: TxWallet): Promise<string> {
  const { pubKeyHash } = deserializeAddress(await wallet.getChangeAddress());
  if (!pubKeyHash) throw new Error("Wallet change address has no payment key hash");
  return pubKeyHash;
}

function lovelaceOf(utxo: UTxO): bigint {
  const lovelace = utxo.output.amount.find((a) => a.unit === "lovelace");
  return lovelace ? BigInt(lovelace.quantity) : 0n;
}

/** Wallet amount minus a lovelace payout (NFT and other assets kept). */
function minusLovelace(utxo: UTxO, payout: bigint): { unit: string; quantity: string }[] {
  return utxo.output.amount.map((a) =>
    a.unit === "lovelace"
      ? { unit: "lovelace", quantity: (BigInt(a.quantity) - payout).toString() }
      : { unit: a.unit, quantity: a.quantity },
  );
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class MandateService {
  readonly store = new IntentStore();
  private readonly queue = new WalletSpendQueue();
  private readonly signer: IsolatedAgentSigner;
  private deployment?: MandateDeployment;
  private readonly builder: TxBuilder;

  constructor(private readonly input: MandateServiceInput) {
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.signer = new IsolatedAgentSigner(input.agentWallet);
    if (input.deployment) this.deployment = input.deployment;
  }

  getDeployment(): MandateDeployment | undefined {
    return this.deployment;
  }

  setDeployment(deployment: MandateDeployment): void {
    this.deployment = deployment;
  }

  private requireDeployment(): MandateDeployment {
    if (!this.deployment)
      throw new Error("No Mandate deployment. Run `just mandate-init` first.");
    return this.deployment;
  }

  private get networkId(): 0 | 1 {
    return networkConfig(this.input.network).networkId === 1 ? 1 : 0;
  }

  policy(): MandatePolicy {
    return policyOf(this.requireDeployment());
  }

  /** Re-derive the wallet script + spenders from the persisted deployment. */
  private walletScript(deployment: MandateDeployment): { script: PlutusScript; spenders: SpenderSet } {
    const params: WalletParams = {
      seedUtxo: deployment.wallet.seedUtxo,
      settingsPolicy: deployment.settings.policyId,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: MANDATE_TOKEN_NAME,
      admin: { kind: "key", hash: deployment.wallet.adminKeyHash },
    };
    const script = smartWalletScript(params);
    const spenders = spenderSet(
      deployment.wallet.policyId,
      policyOf(deployment),
      deployment.operationalRecipients,
    );
    return { script, spenders };
  }

  private settingsScriptFor(deployment: MandateDeployment): PlutusScript {
    const params: SettingsParams = {
      seedUtxo: deployment.settings.seedUtxo,
      proposeAuth: { kind: "key", hash: deployment.settings.proposerKeyHash },
      applyAuth: { kind: "key", hash: deployment.settings.applierKeyHash },
      applyDelay: deployment.settings.applyDelayMs,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    return settingsScript(params);
  }

  private async waitForTx(txHash: string, address?: string): Promise<void> {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      try {
        if ((await this.input.provider.fetchUTxOs(txHash)).length > 0) {
          if (
            address === undefined ||
            (await this.input.provider.fetchAddressUTxOs(address)).some(
              (u) => u.input.txHash === txHash,
            )
          )
            return;
        }
      } catch {
        // not indexed yet
      }
      await wait(2_000);
    }
    throw new Error(`tx ${txHash} was not confirmed in time`);
  }

  private async waitUntil(timeMs: number): Promise<void> {
    const ms = timeMs - Date.now();
    if (ms > 0) await wait(ms);
    const deadline = Date.now() + 600_000;
    while ((await chainTime(this.input.provider)) < timeMs) {
      if (Date.now() > deadline) throw new Error("the chain did not advance in time");
      await wait(2_000);
    }
  }

  private async findUtxo(address: string, unit: string): Promise<UTxO> {
    const utxos = await this.input.provider.fetchAddressUTxOs(address, unit);
    const utxo = utxos.find((u) => u.output.amount.some((a) => a.unit === unit && a.quantity === "1"));
    if (!utxo) throw new Error(`UTxO for ${unit} not found at ${address}`);
    return utxo;
  }

  /** Current on-chain state, decoded from the Settings + wallet UTxOs. */
  async fetchState(): Promise<MandateState> {
    const deployment = this.requireDeployment();
    const walletUtxo = await this.findUtxo(deployment.wallet.scriptAddress, deployment.wallet.nftUnit);
    const settingsUtxo = await this.findUtxo(
      deployment.settings.scriptAddress,
      deployment.settings.policyId + SETTINGS_TOKEN_NAME,
    );
    if (!walletUtxo.output.plutusData) throw new Error("Wallet UTxO has no inline datum");
    if (!settingsUtxo.output.plutusData) throw new Error("Settings UTxO has no inline datum");

    const { spenders } = decodeWalletDatum(walletUtxo.output.plutusData);
    const set = this.walletScript(deployment).spenders;
    const periodNode = spenders.get(set.hashes.period);
    if (!periodNode) throw new Error("Wallet datum is missing the period-limit spender");
    const periodState = decodePeriodState(periodNode);

    const decoded = decodeSettingsDatum(settingsUtxo.output.plutusData);
    const nowMs = await chainTime(this.input.provider);
    return {
      balanceLovelace: lovelaceOf(walletUtxo),
      periodState,
      periodSpentLovelace: effectiveAccSpend(periodState, nowMs, deployment.policy.periodIntervalMs),
      members: decoded.current.members,
      threshold: decoded.current.threshold,
      agentActive: decoded.current.members.includes(deployment.agentKeyHash),
      walletUtxo,
      settingsUtxo,
      settingsDatum: decoded.datum,
    };
  }

  /**
   * Launch Settings (agent as sole 1-of-1 member), mint the wallet with the
   * four delegated spenders, and optionally fund it. Owner signs all of it.
   */
  async initialize(input: {
    mandateId: string;
    networkLabel: string;
    policy: MandatePolicy;
    applyDelayMs?: number;
    fundLovelace?: bigint;
  }): Promise<{ deployment: MandateDeployment; txHashes: string[] }> {
    const { ownerWallet, agentWallet } = this.input;
    validatePolicy(input.policy, this.networkId);
    const applyDelayMs = input.applyDelayMs ?? 0;

    const ownerKeyHash = await keyHashOf(ownerWallet);
    const ownerAddress = await ownerWallet.getChangeAddress();
    const agentKeyHash = await keyHashOf(agentWallet);
    const agentAddress = await agentWallet.getChangeAddress();
    const agentUtxos = (await agentWallet.getUtxos?.()) as unknown as UTxO[] | undefined;
    const agentUtxoAddresses = (agentUtxos ?? []).map((u) => u.output.address);
    const operationalRecipients = effectiveAllowlist(
      input.policy.merchantRecipients,
      agentAddress,
      agentUtxoAddresses,
    ).filter((a) => !input.policy.merchantRecipients.includes(a));

    const txHashes: string[] = [];

    // 1. Launch the Settings instance holding WalletConfig { [agent], 1 }.
    const settingsSeedRaw = (await this.builder.readPayer(ownerWallet)).utxos[0];
    if (!settingsSeedRaw) throw new Error("Owner wallet has no UTxO to seed the Settings instance");
    const settingsSeed = toMeshUtxo(settingsSeedRaw);
    const settingsParams: SettingsParams = {
      seedUtxo: settingsSeed.input,
      proposeAuth: { kind: "key", hash: ownerKeyHash },
      applyAuth: { kind: "key", hash: ownerKeyHash },
      applyDelay: applyDelayMs,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    const settingsCode = settingsScript(settingsParams);
    const settingsAddress = settingsScriptAddress(settingsCode, this.networkId);
    const settingsPolicyId = resolveScriptHash(settingsCode.code, settingsCode.version);
    const launch = await this.builder.build(
      launchParts({
        script: settingsCode,
        seedUtxo: settingsSeed,
        datum: {
          current: walletConfigToData({ members: [agentKeyHash], threshold: 1 }),
          next: null,
          nextApply: null,
        },
        applyAuth: { kind: "key", hash: ownerKeyHash },
        networkId: this.networkId,
      }),
      { payer: ownerWallet },
    );
    await launch.sign();
    await launch.submit();
    txHashes.push(launch.txHash);
    await this.waitForTx(launch.txHash, ownerAddress);

    // 2. Mint the Smart Wallet (spends a fresh owner UTxO as its seed).
    const walletSeedRaw = (await this.builder.readPayer(ownerWallet)).utxos[0];
    if (!walletSeedRaw) throw new Error("Owner wallet has no UTxO to seed the Smart Wallet");
    const walletSeed = toMeshUtxo(walletSeedRaw);
    const walletParams: WalletParams = {
      seedUtxo: walletSeed.input,
      settingsPolicy: settingsPolicyId,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: MANDATE_TOKEN_NAME,
      admin: { kind: "key", hash: ownerKeyHash },
    };
    const walletCode = smartWalletScript(walletParams);
    const walletAddress = smartWalletScriptAddress(walletCode, this.networkId);
    const walletPolicyId = resolveScriptHash(walletCode.code, walletCode.version);
    const spenders = spenderSet(walletPolicyId, input.policy, operationalRecipients);

    const mint = await this.builder.build(
      walletMintParts({
        script: walletCode,
        walletTokenName: MANDATE_TOKEN_NAME,
        seedUtxo: walletSeed,
        datum: spenders.initialDatum,
        admin: { kind: "key", hash: ownerKeyHash },
        registerScripts: spenders.scripts,
        networkId: this.networkId,
      }),
      { payer: ownerWallet },
    );
    await mint.sign();
    await mint.submit();
    txHashes.push(mint.txHash);
    await this.waitForTx(mint.txHash, walletAddress);

    const deployment: MandateDeployment = {
      mandateId: input.mandateId,
      networkLabel: input.networkLabel,
      settings: {
        seedUtxo: settingsSeed.input,
        proposerKeyHash: ownerKeyHash,
        applierKeyHash: ownerKeyHash,
        applyDelayMs,
        scriptAddress: settingsAddress,
        policyId: settingsPolicyId,
      },
      wallet: {
        seedUtxo: walletSeed.input,
        adminKeyHash: ownerKeyHash,
        scriptAddress: walletAddress,
        policyId: walletPolicyId,
        nftUnit: walletPolicyId + MANDATE_TOKEN_NAME,
      },
      agentKeyHash,
      ownerAddress,
      agentAddress,
      policy: {
        maxPerTxLovelace: input.policy.maxPerTxLovelace.toString(),
        periodIntervalMs: input.policy.periodIntervalMs,
        maxPerPeriodLovelace: input.policy.maxPerPeriodLovelace.toString(),
        merchantRecipients: [...input.policy.merchantRecipients],
        feeCapLovelace: input.policy.feeCapLovelace.toString(),
      },
      operationalRecipients,
    };
    this.setDeployment(deployment);

    // 3. Optionally fund the wallet (owner deposit; depositors map is empty).
    if (input.fundLovelace && input.fundLovelace > 0n) {
      const fundHash = await this.fund(input.fundLovelace);
      txHashes.push(fundHash);
    }
    return { deployment, txHashes };
  }

  /** Owner deposit into the wallet. Returns the tx hash. */
  async fund(amountLovelace: bigint): Promise<string> {
    const deployment = this.requireDeployment();
    if (amountLovelace <= 0n) throw new PreflightError("NONPOSITIVE_AMOUNT", "Deposit must be > 0.");
    const { script, spenders } = this.walletScript(deployment);
    const walletUtxo = await this.findUtxo(deployment.wallet.scriptAddress, deployment.wallet.nftUnit);
    if (!walletUtxo.output.plutusData) throw new Error("Wallet UTxO has no inline datum");
    const current = decodeWalletDatum(walletUtxo.output.plutusData);
    // Depositors stay empty; spenders (incl. period state) must be preserved
    // byte-identically, so reuse the decoded period state as-is.
    const periodNode = current.spenders.get(spenders.hashes.period);
    if (!periodNode) throw new Error("Wallet datum is missing the period-limit spender");
    const datum = spendDatum(spenders, decodePeriodState(periodNode));
    const built = await this.builder.build(
      walletDepositParts({
        script,
        walletUtxo,
        datum,
        deposit: [{ unit: "lovelace", quantity: amountLovelace.toString() }],
      }),
      { payer: this.input.ownerWallet },
    );
    await built.sign();
    await built.submit();
    await this.waitForTx(built.txHash, deployment.wallet.scriptAddress);
    return built.txHash;
  }

  /**
   * Build (but do not sign) an agent spend. Fetches fresh chain state,
   * preflights, advances the period state, and builds with MeshJS — script
   * evaluation during build is what rejects out-of-policy transactions.
   */
  async buildSpend(input: {
    recipientAddress: string;
    amountLovelace: bigint;
  }): Promise<{ built: BuiltTx; state: MandateState }> {
    return this.buildSpendInternal(input, true);
  }

  /**
   * Build a spend WITHOUT Mandate preflight. Exists so tests/demo can prove
   * the validators themselves reject out-of-policy transactions (Mesh
   * evaluates scripts at build time). Never used by executeSpend/server.
   */
  async buildSpendUnchecked(input: {
    recipientAddress: string;
    amountLovelace: bigint;
  }): Promise<{ built: BuiltTx; state: MandateState }> {
    return this.buildSpendInternal(input, false);
  }

  private async buildSpendInternal(
    input: { recipientAddress: string; amountLovelace: bigint },
    preflight: boolean,
  ): Promise<{ built: BuiltTx; state: MandateState }> {
    const deployment = this.requireDeployment();
    const policy = policyOf(deployment);
    const state = await this.fetchState();
    const nowMs = await chainTime(this.input.provider);
    if (preflight) {
      preflightSpend({
        policy,
        agentActive: state.agentActive,
        periodState: state.periodState,
        balanceLovelace: state.balanceLovelace,
        recipientAddress: input.recipientAddress,
        amountLovelace: input.amountLovelace,
        nowMs,
      });
    }

    // ADA-only MVP: refuse to build a spend that would strand native assets.
    const foreign = state.walletUtxo.output.amount.filter(
      (a) => a.unit !== "lovelace" && a.unit !== deployment.wallet.nftUnit,
    );
    if (foreign.length > 0)
      throw new Error(
        `Wallet holds non-ADA assets (${foreign.map((a) => a.unit).join(", ")}); ADA-only spends are supported in this MVP.`,
      );

    const { script, spenders } = this.walletScript(deployment);
    const nextState = nextPeriodState(state.periodState, nowMs, policy.periodIntervalMs, input.amountLovelace);

    // Validity range inside one fixed period (period script requirement).
    const slot = this.builder.slotAt(nowMs);
    const validFrom = slotStart(this.builder, nowMs);
    const slotLengthMs = this.builder.timeAt(slot + 1) - this.builder.timeAt(slot);
    const periodEnd = periodEndFor(validFrom, policy.periodIntervalMs);
    let validUntil = this.builder.timeAt(slot + 120);
    if (validUntil > periodEnd - slotLengthMs) validUntil = periodEnd - slotLengthMs;
    if (validUntil <= validFrom)
      throw new PreflightError(
        "PERIOD_BOUNDARY",
        "Too close to the period boundary to set a valid range; retry after the boundary.",
      );

    const parts = walletSpendParts({
      script,
      walletUtxo: state.walletUtxo,
      settingsUtxo: state.settingsUtxo,
      datum: spendDatum(spenders, nextState),
      payoutAddress: input.recipientAddress,
      payoutAmount: [{ unit: "lovelace", quantity: input.amountLovelace.toString() }],
      changeAmount: minusLovelace(state.walletUtxo, input.amountLovelace),
      signers: [deployment.agentKeyHash],
      spenderScripts: spenders.scripts,
      validFrom,
      validUntil,
    });
    const built = await this.builder.build(parts, { payer: this.input.agentWallet });

    // Fee cap preflight when the builder exposes the fee; the on-chain
    // fee_cap script enforces it regardless during evaluation.
    const fee = (built as unknown as { tx?: { fee?: string } }).tx?.fee;
    if (fee !== undefined && BigInt(fee) > policy.feeCapLovelace)
      throw new PreflightError(
        "OVER_FEE_CAP",
        `Built fee ${fee} lovelace exceeds the fee cap (${policy.feeCapLovelace}).`,
      );
    return { built, state };
  }

  /** Execute an agent payment intent: idempotent, queued, agent-signed. */
  async executeSpend(input: {
    recipientAddress: string;
    amountLovelace: bigint;
    idempotencyKey: string;
    memo?: string;
  }): Promise<{ record: PaymentIntentRecord; duplicate: boolean }> {
    const deployment = this.requireDeployment();
    return this.queue.enqueue(deployment.wallet.scriptAddress, async () => {
      const existing = this.store.getByIdempotencyKey(input.idempotencyKey);
      if (existing) return { record: existing, duplicate: true };

      const record: PaymentIntentRecord = {
        intentId: randomUUID(),
        mandateId: deployment.mandateId,
        recipientAddress: input.recipientAddress,
        amountLovelace: input.amountLovelace.toString(),
        memo: input.memo,
        idempotencyKey: input.idempotencyKey,
        status: "Awaiting Agent Signature",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.store.insert(record);

      try {
        const { built } = await this.buildSpend({
          recipientAddress: input.recipientAddress,
          amountLovelace: input.amountLovelace,
        });
        assertSignableByAgent(
          { recipientAddress: input.recipientAddress, amountLovelace: input.amountLovelace },
          this.policy(),
        );
        await this.signer.signBoundedSpend(
          built,
          { recipientAddress: input.recipientAddress, amountLovelace: input.amountLovelace },
          this.policy(),
        );
        await built.submit();
        const updated = this.store.update(record.intentId, {
          status: "Submitted",
          txHash: built.txHash,
        });
        await this.waitForTx(built.txHash, this.requireDeployment().wallet.scriptAddress);
        const confirmed = this.store.update(record.intentId, { status: "Confirmed" });
        return { record: confirmed, duplicate: false };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status: PaymentIntentRecord["status"] = err instanceof PreflightError
          ? "Rejected Preflight"
          : /script|evaluation|phase-2|plutus|exunits|mem.*cpu/i.test(message)
            ? "Rejected On-chain"
            : "Failed";
        const failed = this.store.update(record.intentId, { status, error: message });
        return { record: failed, duplicate: false };
      }
    });
  }

  /**
   * Owner revocation: propose replacing the agent member with the owner key,
   * wait out the Settings delay, then apply. Returns the marching tx hashes.
   * Until the apply confirms, the old agent can still spend — the caller must
   * surface `applyAfter`. For instant emergency stop use `closeWallet()`.
   */
  async revokeAgent(): Promise<{ proposeTxHash: string; applyTxHash: string; applyAfter: number }> {
    const deployment = this.requireDeployment();
    const state = await this.fetchState();
    const nowMs = await chainTime(this.input.provider);
    const timing = proposalTiming({
      validFrom: nowMs,
      applyDelay: deployment.settings.applyDelayMs,
    });
    const script = this.settingsScriptFor(deployment);
    const propose = await this.builder.build(
      proposeParts({
        script,
        settingsUtxo: state.settingsUtxo,
        datum: state.settingsDatum,
        newValue: walletConfigToData({
          members: [deployment.wallet.adminKeyHash],
          threshold: 1,
        }),
        validFrom: nowMs,
        proposeAuth: { kind: "key", hash: deployment.settings.proposerKeyHash },
        applyDelay: deployment.settings.applyDelayMs,
      }),
      { payer: this.input.ownerWallet },
    );
    await propose.sign();
    await propose.submit();
    await this.waitForTx(propose.txHash, deployment.settings.scriptAddress);

    await this.waitUntil(timing.nextApply);
    const fresh = await this.fetchState();
    const applyNow = await chainTime(this.input.provider);
    const apply = await this.builder.build(
      applyParts({
        script,
        settingsUtxo: fresh.settingsUtxo,
        datum: fresh.settingsDatum,
        validFrom: applyNow,
        applyAuth: { kind: "key", hash: deployment.settings.applierKeyHash },
      }),
      { payer: this.input.ownerWallet },
    );
    await apply.sign();
    await apply.submit();
    await this.waitForTx(apply.txHash, deployment.settings.scriptAddress);
    return { proposeTxHash: propose.txHash, applyTxHash: apply.txHash, applyAfter: timing.nextApply };
  }

  /** Owner emergency close: burns the NFT and releases funds to the owner. */
  async closeWallet(): Promise<string> {
    const deployment = this.requireDeployment();
    const { script, spenders } = this.walletScript(deployment);
    const walletUtxo = await this.findUtxo(deployment.wallet.scriptAddress, deployment.wallet.nftUnit);
    const built = await this.builder.build(
      walletCloseParts({
        script,
        walletTokenName: MANDATE_TOKEN_NAME,
        walletUtxo,
        admin: { kind: "key", hash: deployment.wallet.adminKeyHash },
        deregisterScripts: spenders.scripts,
      }),
      { payer: this.input.ownerWallet },
    );
    await built.sign();
    await built.submit();
    await this.waitForTx(built.txHash, deployment.ownerAddress);
    return built.txHash;
  }

  /**
   * Owner policy update: swap spender script instances in one
   * UpdatePermissions (old deregistered, new registered). A changed period
   * script is a new instance, so its accumulator restarts at zero — the
   * on-chain validator requires a fresh instance to publish initial state.
   */
  async updatePolicy(newPolicy: MandatePolicy): Promise<string> {
    const deployment = this.requireDeployment();
    validatePolicy(newPolicy, this.networkId);
    const state = await this.fetchState();
    const oldSet = this.walletScript(deployment).spenders;
    const newSet = spenderSet(deployment.wallet.policyId, newPolicy, deployment.operationalRecipients);
    const { script } = this.walletScript(deployment);

    const oldHashes = new Set(Object.values(oldSet.hashes));
    const newHashes = new Set(Object.values(newSet.hashes));
    const registerScripts = newSet.scripts.filter((s, i) => {
      const hash = Object.values(newSet.hashes)[i];
      return !oldHashes.has(hash);
    });
    const deregisterScripts = oldSet.scripts.filter((s, i) => {
      const hash = Object.values(oldSet.hashes)[i];
      return !newHashes.has(hash);
    });

    // A kept script must carry byte-identical Data. If the period script
    // instance is unchanged, preserve its live state; a new instance starts
    // from the validated initial state { period: 0, accSpend: 0 }.
    const newDatum =
      newSet.hashes.period === oldSet.hashes.period
        ? spendDatum(newSet, state.periodState)
        : newSet.initialDatum;

    const built = await this.builder.build(
      walletUpdatePermissionsParts({
        script,
        walletUtxo: state.walletUtxo,
        newDatum,
        admin: { kind: "key", hash: deployment.wallet.adminKeyHash },
        registerScripts,
        deregisterScripts,
      }),
      { payer: this.input.ownerWallet },
    );
    await built.sign();
    await built.submit();
    await this.waitForTx(built.txHash, deployment.wallet.scriptAddress);
    return built.txHash;
  }
}

export { formatAda, isValidAddress };
export type { Data };
