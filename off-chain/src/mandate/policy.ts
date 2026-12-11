// Mandate policy — pure, chain-free spending rules.
//
// Everything here is integer lovelace (bigint). ADA display/parsing is exact
// decimal arithmetic on strings, never floating point. These checks are the
// *preflight* layer only: the on-chain delegated scripts (spending limit,
// period limit, recipient allow-list, fee cap) remain the final authority and
// reject any transaction that slips past preflight. See service.ts.

import { deserializeAddress } from "@meshsdk/core";

/** The spending mandate an owner configures for one agent wallet. */
export interface MandatePolicy {
  /** Inclusive per-transaction maximum, lovelace. On-chain bound is this + 1. */
  maxPerTxLovelace: bigint;
  /** Fixed period length in POSIX ms (periods are multiples of this). */
  periodIntervalMs: number;
  /** Cumulative lovelace cap per fixed period. */
  maxPerPeriodLovelace: bigint;
  /**
   * Merchant payout destinations (full bech32 addresses). The on-chain
   * allow-list additionally contains the agent's operational addresses
   * (its change address and MeshJS's fee-estimation placeholder), because
   * the recipient script checks every output in the transaction. See
   * `effectiveAllowlist` in service.ts — merchants are the human policy.
   */
  merchantRecipients: string[];
  /** Maximum transaction fee, lovelace. Enforced on-chain by `fee_cap`. */
  feeCapLovelace: bigint;
}

/** Mutable state of the `lovelace_spending_period_limit` delegated script. */
export interface PeriodState {
  /** End (POSIX ms) of the charged period; 0 = never spent. */
  period: number;
  /** Lovelace spent so far in that period. */
  accSpend: bigint;
}

export type PreflightErrorCode =
  | "REVOKED"
  | "NONPOSITIVE_AMOUNT"
  | "INVALID_ADDRESS"
  | "RECIPIENT_NOT_ALLOWLISTED"
  | "OVER_PER_TX"
  | "OVER_PERIOD"
  | "INSUFFICIENT_BALANCE"
  | "OVER_FEE_CAP"
  | "PERIOD_BOUNDARY"
  | "INVALID_POLICY";

/** A preflight rejection. `code` lets callers distinguish it from an
 *  on-chain (Phase-2) rejection, which is reported separately. */
export class PreflightError extends Error {
  readonly code: PreflightErrorCode;
  constructor(code: PreflightErrorCode, message: string) {
    super(message);
    this.name = "PreflightError";
    this.code = code;
  }
}

/**
 * The on-chain `lovelace_spending_limit` checks net outflow *strictly below*
 * its bound, so an inclusive user maximum M is encoded as bound M + 1.
 */
export function strictBound(maxPerTxLovelace: bigint): bigint {
  return maxPerTxLovelace + 1n;
}

/** End (exclusive) of the fixed period containing `nowMs`. */
export function periodEndFor(nowMs: number, intervalMs: number): number {
  return (Math.floor(nowMs / intervalMs) + 1) * intervalMs;
}

/**
 * The period state after a spend of `outflowLovelace` valid in the period
 * containing `nowMs`: same period accumulates, a later period restarts.
 */
export function nextPeriodState(
  current: PeriodState,
  nowMs: number,
  intervalMs: number,
  outflowLovelace: bigint,
): PeriodState {
  const period = periodEndFor(nowMs, intervalMs);
  const accSpend = current.period === period ? current.accSpend + outflowLovelace : outflowLovelace;
  return { period, accSpend };
}

/** Lovelace spent in the period containing `nowMs`, per the stored state. */
export function effectiveAccSpend(current: PeriodState, nowMs: number, intervalMs: number): bigint {
  return current.period === periodEndFor(nowMs, intervalMs) ? current.accSpend : 0n;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Convert a lovelace amount to the `number` the delegated-script parameters
 * take. Script parameters are baked into the script hash, so a lossy
 * conversion would silently change the policy — refuse instead.
 */
export function toScriptNumber(lovelace: bigint, field: string): number {
  if (lovelace < 0n || lovelace > MAX_SAFE) {
    throw new PreflightError(
      "INVALID_POLICY",
      `${field} (${lovelace}) exceeds the safe script-parameter range.`,
    );
  }
  return Number(lovelace);
}

/** True if `address` parses as a Cardano payment address on the expected network. */
export function isValidAddress(address: string, networkId?: 0 | 1): boolean {
  // Network is carried by the bech32 prefix: addr_test1… = testnet (0),
  // addr1… = mainnet (1). deserializeAddress validates the checksum.
  const id: 0 | 1 | undefined = address.startsWith("addr_test1")
    ? 0
    : address.startsWith("addr1")
      ? 1
      : undefined;
  if (id === undefined) return false;
  if (networkId !== undefined && id !== networkId) return false;
  try {
    deserializeAddress(address);
    return true;
  } catch {
    return false;
  }
}

/** Validate a policy before it is baked into deployed script hashes. */
export function validatePolicy(policy: MandatePolicy, networkId?: 0 | 1): void {
  const fail = (m: string) => {
    throw new PreflightError("INVALID_POLICY", m);
  };
  if (policy.maxPerTxLovelace <= 0n) fail("Per-transaction maximum must be > 0 lovelace.");
  if (policy.maxPerPeriodLovelace <= 0n) fail("Period maximum must be > 0 lovelace.");
  if (policy.feeCapLovelace <= 0n) fail("Fee cap must be > 0 lovelace.");
  if (!Number.isSafeInteger(policy.periodIntervalMs) || policy.periodIntervalMs <= 0)
    fail("Period interval must be a positive integer number of milliseconds.");
  if (policy.merchantRecipients.length === 0)
    fail("At least one approved merchant recipient is required.");
  for (const r of policy.merchantRecipients) {
    if (!isValidAddress(r, networkId)) fail(`Recipient is not a valid address: ${r}`);
  }
  if (new Set(policy.merchantRecipients).size !== policy.merchantRecipients.length)
    fail("Duplicate merchant recipients.");
  // These become script parameters (numbers) — must be exactly representable.
  toScriptNumber(strictBound(policy.maxPerTxLovelace), "per-transaction bound");
  toScriptNumber(policy.maxPerPeriodLovelace, "period maximum");
  toScriptNumber(policy.feeCapLovelace, "fee cap");
}

export interface SpendPreflightInput {
  policy: MandatePolicy;
  /** Whether the agent key is still an active member in Settings. */
  agentActive: boolean;
  periodState: PeriodState;
  balanceLovelace: bigint;
  recipientAddress: string;
  amountLovelace: bigint;
  /** "Now" in POSIX ms (chain time), for period accounting. */
  nowMs: number;
  /** Estimated fee, when known (post-build). The on-chain cap is authoritative. */
  estimatedFeeLovelace?: bigint;
}

/**
 * Reject a payment intent that cannot satisfy the mandate. Throws
 * `PreflightError` with a stable code; returns normally when the intent may
 * be built into a transaction.
 */
export function preflightSpend(input: SpendPreflightInput): void {
  const { policy } = input;
  if (!input.agentActive)
    throw new PreflightError("REVOKED", "Agent key is no longer an active mandate member (Settings updated or wallet closed).");
  if (input.amountLovelace <= 0n)
    throw new PreflightError("NONPOSITIVE_AMOUNT", "Amount must be a positive number of lovelace.");
  if (!isValidAddress(input.recipientAddress))
    throw new PreflightError("INVALID_ADDRESS", `Not a valid Cardano address: ${input.recipientAddress}`);
  if (!policy.merchantRecipients.includes(input.recipientAddress))
    throw new PreflightError("RECIPIENT_NOT_ALLOWLISTED", "Recipient is not in the owner's approved merchant list.");
  if (input.amountLovelace >= strictBound(policy.maxPerTxLovelace))
    throw new PreflightError("OVER_PER_TX", `Amount ${input.amountLovelace} lovelace meets/exceeds the per-transaction bound (${policy.maxPerTxLovelace} lovelace max).`);
  const spent = effectiveAccSpend(input.periodState, input.nowMs, policy.periodIntervalMs);
  if (spent + input.amountLovelace > policy.maxPerPeriodLovelace)
    throw new PreflightError("OVER_PERIOD", `Amount would exceed the period budget (${spent} + ${input.amountLovelace} > ${policy.maxPerPeriodLovelace} lovelace).`);
  if (input.amountLovelace > input.balanceLovelace)
    throw new PreflightError("INSUFFICIENT_BALANCE", "Amount exceeds the Smart Wallet balance.");
  if (input.estimatedFeeLovelace !== undefined && input.estimatedFeeLovelace > policy.feeCapLovelace)
    throw new PreflightError("OVER_FEE_CAP", `Estimated fee ${input.estimatedFeeLovelace} lovelace exceeds the fee cap (${policy.feeCapLovelace}).`);
}

/** Exact lovelace → ADA decimal string ("1.5", "0.000001"). No floats. */
export function formatAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toString()}${frac ? `.${frac}` : ""}`;
}

/** Exact ADA decimal string → lovelace. Rejects >6dp and non-numeric input. */
export function parseAdaToLovelace(text: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) throw new PreflightError("INVALID_POLICY", `Not a valid ADA amount (max 6 decimals): ${text}`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}
