// Mandate API client. Base URL: VITE_API_URL when set, else same-origin
// (Vite dev proxy → backend on :3001).

export interface MandateStatus {
  mandateId: string;
  network: string;
  ownerAddress: string;
  agentAddress: string;
  agentKeyHash: string;
  agentActive: boolean;
  members: string[];
  threshold: number;
  walletAddress: string;
  walletNftUnit: string;
  settingsAddress: string;
  balanceLovelace: string;
  balanceAda: string;
  periodSpentLovelace: string;
  periodRemainingLovelace: string;
  policy: {
    maxPerTxLovelace: string;
    maxPerTxAda: string;
    periodIntervalMs: number;
    maxPerPeriodLovelace: string;
    maxPerPeriodAda: string;
    feeCapLovelace: string;
    merchantRecipients: string[];
    operationalRecipients: string[];
  };
}

export interface IntentRecord {
  intentId: string;
  mandateId: string;
  recipientAddress: string;
  amountLovelace: string;
  memo?: string;
  idempotencyKey: string;
  status: string;
  txHash?: string;
  error?: string;
  createdAt: string;
}

const base = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") ?? "";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      headers: { "Content-Type": "application/json" },
      ...init,
    });
  } catch {
    throw new ApiError("Cannot reach the Mandate API. Is the backend running (`just backend`)?", 0);
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      String(body.error ?? `Request failed (${res.status})`),
      res.status,
      typeof body.code === "string" ? body.code : undefined,
    );
  }
  return body as T;
}

export const api = {
  health: () => request<{ ok: boolean; deployed: boolean; network?: string; setupError?: string }>("/health"),
  status: (mandateId: string) => request<MandateStatus>(`/api/mandates/${mandateId}/status`),
  intents: (mandateId: string) =>
    request<{ intents: IntentRecord[] }>(`/api/mandates/${mandateId}/intents`),
  createIntent: (
    mandateId: string,
    input: { recipientAddress: string; amountLovelace: string; idempotencyKey: string; memo?: string },
  ) =>
    request<IntentRecord & { duplicate?: boolean }>(`/api/mandates/${mandateId}/intents`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
};
