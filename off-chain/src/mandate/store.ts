// Payment-intent store (MVP: in-memory).
//
// This is a convenience projection for request handling, idempotency and
// display — never the source of permission. Balances, budgets and authority
// always come from the chain (Settings + wallet UTxO datums). A production
// deployment would persist this in a database keyed the same way.

export type IntentStatus =
  | "Draft"
  | "Awaiting Agent Signature"
  | "Submitted"
  | "Confirmed"
  | "Rejected Preflight"
  | "Rejected On-chain"
  | "Failed";

export interface PaymentIntentRecord {
  intentId: string;
  mandateId: string;
  recipientAddress: string;
  /** Lovelace as a decimal string (JSON-safe bigint). */
  amountLovelace: string;
  memo?: string;
  idempotencyKey: string;
  status: IntentStatus;
  txHash?: string;
  feeLovelace?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export class IntentStore {
  private byId = new Map<string, PaymentIntentRecord>();
  private byIdempotencyKey = new Map<string, string>();

  getByIdempotencyKey(key: string): PaymentIntentRecord | undefined {
    const id = this.byIdempotencyKey.get(key);
    return id ? this.byId.get(id) : undefined;
  }

  get(intentId: string): PaymentIntentRecord | undefined {
    return this.byId.get(intentId);
  }

  listByMandate(mandateId: string): PaymentIntentRecord[] {
    return [...this.byId.values()]
      .filter((r) => r.mandateId === mandateId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Insert a new intent. Returns the existing record if the idempotency key
   * was already used (the duplicate must not execute twice).
   */
  insert(record: PaymentIntentRecord): { record: PaymentIntentRecord; duplicate: boolean } {
    const existing = this.getByIdempotencyKey(record.idempotencyKey);
    if (existing) return { record: existing, duplicate: true };
    this.byId.set(record.intentId, record);
    this.byIdempotencyKey.set(record.idempotencyKey, record.intentId);
    return { record, duplicate: false };
  }

  update(intentId: string, patch: Partial<PaymentIntentRecord>): PaymentIntentRecord {
    const current = this.byId.get(intentId);
    if (!current) throw new Error(`Unknown intent ${intentId}`);
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.byId.set(intentId, next);
    return next;
  }
}
