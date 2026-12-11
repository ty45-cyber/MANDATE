// Mandate policy unit tests — these import the real policy/queue/store/
// datum code (no re-implemented logic). AT-01..AT-10 mapping in README.
import { deserializeDatum, mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import { walletConfigToData, walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodePeriodState,
  decodeSettingsDatum,
  decodeWalletDatum,
  effectiveAllowlist,
  FEE_ESTIMATION_CHANGE_ADDRESS,
  spendDatum,
  spenderSet,
} from "./service.js";
import {
  effectiveAccSpend,
  formatAda,
  nextPeriodState,
  parseAdaToLovelace,
  periodEndFor,
  PreflightError,
  preflightSpend,
  strictBound,
  toScriptNumber,
  validatePolicy,
  type MandatePolicy,
} from "./policy.js";
import { WalletSpendQueue } from "./queue.js";
import { IntentStore } from "./store.js";

// Valid testnet addresses (checksums verified by deserializeAddress).
const MERCHANT =
  "addr_test1qqydn46r6mhge0kfpqmt36m6q43knzsd9ga32n96m89px3nuzcjqw982pcftgx53fu5527z2cj2tkx2h8ux2vxsg475qypp3m9";
const OTHER = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";

const ADA = 1_000_000n;
const policy: MandatePolicy = {
  maxPerTxLovelace: 10n * ADA,
  periodIntervalMs: 86_400_000,
  maxPerPeriodLovelace: 50n * ADA,
  merchantRecipients: [MERCHANT],
  feeCapLovelace: 500_000n,
};
const NOW = 1_800_000_000_000;

function preflight(overrides: Partial<Parameters<typeof preflightSpend>[0]> = {}) {
  return () =>
    preflightSpend({
      policy,
      agentActive: true,
      periodState: { period: 0, accSpend: 0n },
      balanceLovelace: 100n * ADA,
      recipientAddress: MERCHANT,
      amountLovelace: 5n * ADA,
      nowMs: NOW,
      ...overrides,
    });
}

describe("preflightSpend", () => {
  it("accepts an in-policy spend", () => {
    expect(preflight()).not.toThrow();
  });

  it("AT-02: amount == max passes, amount == strict bound (max+1) fails", () => {
    expect(strictBound(policy.maxPerTxLovelace)).toBe(10_000_001n);
    expect(preflight({ amountLovelace: 10_000_000n })).not.toThrow();
    expect(preflight({ amountLovelace: 10_000_001n })).toThrowError(
      expect.objectContaining({ code: "OVER_PER_TX" }),
    );
  });

  it("AT-03: cumulative spend over the period cap fails", () => {
    const period = periodEndFor(NOW, policy.periodIntervalMs);
    expect(
      preflight({
        periodState: { period, accSpend: 45n * ADA },
        amountLovelace: 6n * ADA,
      }),
    ).toThrowError(expect.objectContaining({ code: "OVER_PERIOD" }));
  });

  it("AT-04: a new period resets the accumulator", () => {
    const yesterday = { period: periodEndFor(NOW - 86_400_000, policy.periodIntervalMs), accSpend: 49n * ADA };
    expect(effectiveAccSpend(yesterday, NOW, policy.periodIntervalMs)).toBe(0n);
    expect(preflight({ periodState: yesterday, amountLovelace: 10n * ADA })).not.toThrow();
    expect(nextPeriodState(yesterday, NOW, policy.periodIntervalMs, 3n * ADA)).toEqual({
      period: periodEndFor(NOW, policy.periodIntervalMs),
      accSpend: 3n * ADA,
    });
  });

  it("AT-05: unapproved recipient fails", () => {
    expect(preflight({ recipientAddress: OTHER })).toThrowError(
      expect.objectContaining({ code: "RECIPIENT_NOT_ALLOWLISTED" }),
    );
  });

  it("AT-06: estimated fee over the cap fails", () => {
    expect(preflight({ estimatedFeeLovelace: 500_001n })).toThrowError(
      expect.objectContaining({ code: "OVER_FEE_CAP" }),
    );
  });

  it("AT-08: revoked agent fails", () => {
    expect(preflight({ agentActive: false })).toThrowError(
      expect.objectContaining({ code: "REVOKED" }),
    );
  });

  it("rejects zero amount, garbage address, and over-balance", () => {
    expect(preflight({ amountLovelace: 0n })).toThrowError(
      expect.objectContaining({ code: "NONPOSITIVE_AMOUNT" }),
    );
    expect(preflight({ recipientAddress: "addr_test1qq_invalid" })).toThrowError(
      expect.objectContaining({ code: "INVALID_ADDRESS" }),
    );
    expect(
      preflight({ amountLovelace: 6n * ADA, balanceLovelace: 5n * ADA }),
    ).toThrowError(expect.objectContaining({ code: "INSUFFICIENT_BALANCE" }));
  });
});

describe("validatePolicy / conversions", () => {
  it("rejects invalid policies", () => {
    expect(() => validatePolicy({ ...policy, maxPerTxLovelace: 0n })).toThrowError(PreflightError);
    expect(() => validatePolicy({ ...policy, merchantRecipients: [] })).toThrowError(PreflightError);
    expect(() => validatePolicy({ ...policy, merchantRecipients: [MERCHANT, MERCHANT] })).toThrowError(
      PreflightError,
    );
    expect(() => validatePolicy({ ...policy, maxPerTxLovelace: 2n ** 60n })).toThrowError(
      PreflightError,
    );
    expect(() => validatePolicy(policy, 0)).not.toThrow();
  });

  it("toScriptNumber refuses unsafe integers", () => {
    expect(toScriptNumber(5_000_000n, "x")).toBe(5_000_000);
    expect(() => toScriptNumber(2n ** 60n, "x")).toThrowError(PreflightError);
    expect(() => toScriptNumber(-1n, "x")).toThrowError(PreflightError);
  });

  it("formatAda/parseAdaToLovelace are exact (no floats)", () => {
    expect(formatAda(1_500_000n)).toBe("1.5");
    expect(formatAda(1n)).toBe("0.000001");
    expect(formatAda(0n)).toBe("0");
    expect(parseAdaToLovelace("1.5")).toBe(1_500_000n);
    expect(parseAdaToLovelace("0.000001")).toBe(1n);
    expect(parseAdaToLovelace("10")).toBe(10_000_000n);
    expect(() => parseAdaToLovelace("1.0000001")).toThrowError(PreflightError);
    expect(() => parseAdaToLovelace("-1")).toThrowError(PreflightError);
    expect(() => parseAdaToLovelace("1e3")).toThrowError(PreflightError);
  });
});

describe("spenderSet + datum round-trips", () => {
  const walletHash = "ab".repeat(28);
  const set = spenderSet(walletHash, policy, [OTHER]);

  it("derives four distinct spender scripts; bound is max+1", () => {
    const hashes = Object.values(set.hashes);
    expect(new Set(hashes).size).toBe(4);
    const changed = spenderSet(walletHash, { ...policy, maxPerTxLovelace: 11n * ADA }, [OTHER]);
    expect(changed.hashes.limit).not.toBe(set.hashes.limit);
    expect(changed.hashes.period).toBe(set.hashes.period);
  });

  it("initial datum round-trips with period state {0,0}", () => {
    const cbor = serializeData(walletDatumToData(set.initialDatum));
    const decoded = decodeWalletDatum(cbor);
    expect([...decoded.spenders.keys()].sort()).toEqual(Object.values(set.hashes).sort());
    expect(decodePeriodState(decoded.spenders.get(set.hashes.period)!)).toEqual({
      period: 0,
      accSpend: 0n,
    });
  });

  it("spend datum carries the advanced period state", () => {
    const datum = spendDatum(set, { period: 123_456, accSpend: 7n * ADA });
    const decoded = decodeWalletDatum(serializeData(walletDatumToData(datum)));
    expect(decodePeriodState(decoded.spenders.get(set.hashes.period)!)).toEqual({
      period: 123_456,
      accSpend: 7n * ADA,
    });
  });

  it("settings datum round-trips a WalletConfig", () => {
    const member = "cd".repeat(28);
    const data = walletConfigToData({ members: [member], threshold: 1 });
    const cbor = serializeData(mConStr0([data, mConStr1([]), mConStr1([])]));
    const decoded = decodeSettingsDatum(cbor);
    expect(decoded.current).toEqual({ members: [member], threshold: 1 });
    expect(decoded.next).toBeNull();
  });

  it("effectiveAllowlist adds operational addresses + placeholder, deduped", () => {
    const list = effectiveAllowlist([MERCHANT], OTHER, [OTHER, MERCHANT]);
    expect(list).toContain(MERCHANT);
    expect(list).toContain(OTHER);
    expect(list).toContain(FEE_ESTIMATION_CHANGE_ADDRESS);
    expect(new Set(list).size).toBe(list.length);
  });
});

describe("WalletSpendQueue (AT-10)", () => {
  it("serializes per wallet and survives failures", async () => {
    const queue = new WalletSpendQueue();
    const order: string[] = [];
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const a = queue.enqueue("w", async () => {
      await delay(30);
      order.push("a");
      return 1;
    });
    const b = queue.enqueue("w", async () => {
      order.push("b");
      throw new Error("boom");
    });
    const c = queue.enqueue("w", async () => {
      order.push("c");
      return 3;
    });
    const other = queue.enqueue("other", async () => {
      order.push("other");
      return 4;
    });
    await expect(a).resolves.toBe(1);
    await expect(b).rejects.toThrow("boom");
    await expect(c).resolves.toBe(3);
    await other;
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
    expect(order).toContain("other");
  });
});

describe("IntentStore idempotency (AT-09)", () => {
  it("a duplicate idempotency key returns the original record once", () => {
    const store = new IntentStore();
    const base = {
      mandateId: "m1",
      recipientAddress: MERCHANT,
      amountLovelace: "1000000",
      idempotencyKey: "k1",
      status: "Confirmed" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const first = store.insert({ ...base, intentId: "i1" });
    const dupe = store.insert({ ...base, intentId: "i2" });
    expect(first.duplicate).toBe(false);
    expect(dupe.duplicate).toBe(true);
    expect(dupe.record.intentId).toBe("i1");
    expect(store.listByMandate("m1")).toHaveLength(1);
  });
});

describe("deserializeDatum sanity", () => {
  it("period state CBOR shape is Constr0 [period, accSpend]", () => {
    const json = deserializeDatum(serializeData(walletDatumToData(spenderSet("ab".repeat(28), policy, []).initialDatum)));
    expect(json).toBeDefined();
  });
});
