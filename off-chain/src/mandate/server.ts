// Mandate HTTP API (backend service).
//
//   GET  /health
//   GET  /api/mandates/:id/status     chain-derived mandate + policy state
//   GET  /api/mandates/:id/intents    recorded payment intents
//   POST /api/mandates/:id/intents    execute an agent payment (idempotent)
//   GET  /api/intents/:intentId
//
// The agent wallet signs spends server-side (isolated signer). Owner actions
// (create/fund/revoke/close) are CLI-only in this MVP — they require the
// owner's interactive wallet signature and must never be endpoints that a
// prompt-injected agent can reach. See README "Security boundaries".

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { formatAda, parseAdaToLovelace, PreflightError } from "./policy.js";
import { createMandateServiceFromEnv, loadMandateEnv } from "./node.js";
import type { MandateService } from "./service.js";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (!raw.trim()) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export async function startServer(port: number): Promise<void> {
  const envResult = loadMandateEnv();
  let service: MandateService | undefined;
  let setupError: string | undefined;
  if (!envResult.ok) {
    setupError = `Missing configuration: ${envResult.missing.join("; ")}`;
  } else {
    try {
      ({ service } = await createMandateServiceFromEnv(envResult.env));
    } catch (err) {
      setupError = err instanceof Error ? err.message : String(err);
    }
  }
  if (service && !service.getDeployment()) {
    setupError = "No Mandate deployment yet. Run `just mandate-init` (see README).";
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      if (path === "/health") {
        return sendJson(res, 200, {
          ok: service !== undefined && setupError === undefined,
          network: envResult.ok ? envResult.env.network : undefined,
          deployed: service?.getDeployment() !== undefined,
          ...(setupError ? { setupError } : {}),
        });
      }

      const mandateMatch = path.match(/^\/api\/mandates\/([^/]+)\/(status|intents)$/);
      const intentMatch = path.match(/^\/api\/intents\/([^/]+)$/);

      if (!service || !service.getDeployment()) {
        return sendJson(res, 503, {
          error: setupError ?? "Mandate service not configured.",
          code: "NOT_CONFIGURED",
        });
      }
      const deployment = service.getDeployment()!;

      if (mandateMatch && mandateMatch[1] !== deployment.mandateId) {
        return sendJson(res, 404, { error: "Mandate not found.", code: "NOT_FOUND" });
      }

      if (mandateMatch?.[2] === "status" && req.method === "GET") {
        const state = await service.fetchState();
        const policy = service.policy();
        return sendJson(res, 200, {
          mandateId: deployment.mandateId,
          network: deployment.networkLabel,
          ownerAddress: deployment.ownerAddress,
          agentAddress: deployment.agentAddress,
          agentKeyHash: deployment.agentKeyHash,
          agentActive: state.agentActive,
          members: state.members,
          threshold: state.threshold,
          walletAddress: deployment.wallet.scriptAddress,
          walletNftUnit: deployment.wallet.nftUnit,
          settingsAddress: deployment.settings.scriptAddress,
          balanceLovelace: state.balanceLovelace.toString(),
          balanceAda: formatAda(state.balanceLovelace),
          periodSpentLovelace: state.periodSpentLovelace.toString(),
          periodRemainingLovelace: (policy.maxPerPeriodLovelace - state.periodSpentLovelace).toString(),
          policy: {
            maxPerTxLovelace: policy.maxPerTxLovelace.toString(),
            maxPerTxAda: formatAda(policy.maxPerTxLovelace),
            periodIntervalMs: policy.periodIntervalMs,
            maxPerPeriodLovelace: policy.maxPerPeriodLovelace.toString(),
            maxPerPeriodAda: formatAda(policy.maxPerPeriodLovelace),
            feeCapLovelace: policy.feeCapLovelace.toString(),
            merchantRecipients: policy.merchantRecipients,
            operationalRecipients: deployment.operationalRecipients,
          },
        });
      }

      if (mandateMatch?.[2] === "intents" && req.method === "GET") {
        return sendJson(res, 200, { intents: service.store.listByMandate(deployment.mandateId) });
      }

      if (mandateMatch?.[2] === "intents" && req.method === "POST") {
        const body = await readJson(req);
        const recipientAddress = String(body.recipientAddress ?? "");
        const idempotencyKey = String(body.idempotencyKey ?? "");
        const amountRaw = String(body.amountLovelace ?? "");
        if (!/^\d+$/.test(amountRaw))
          return sendJson(res, 400, { error: "amountLovelace must be a decimal integer string.", code: "INVALID_POLICY" });
        if (!idempotencyKey)
          return sendJson(res, 400, { error: "idempotencyKey is required.", code: "INVALID_POLICY" });
        const result = await service.executeSpend({
          recipientAddress,
          amountLovelace: BigInt(amountRaw),
          idempotencyKey,
          memo: typeof body.memo === "string" ? body.memo : undefined,
        });
        const rejected =
          result.record.status === "Rejected Preflight" || result.record.status === "Rejected On-chain";
        return sendJson(res, rejected ? 422 : 200, { ...result.record, duplicate: result.duplicate });
      }

      if (intentMatch && req.method === "GET") {
        const record = service.store.get(intentMatch[1]);
        if (!record) return sendJson(res, 404, { error: "Intent not found.", code: "NOT_FOUND" });
        return sendJson(res, 200, record);
      }

      return sendJson(res, 404, { error: "Not found.", code: "NOT_FOUND" });
    } catch (err) {
      if (err instanceof PreflightError) {
        return sendJson(res, 422, { error: err.message, code: err.code });
      }
      const message = err instanceof Error ? err.message : String(err);
      return sendJson(res, 500, { error: message, code: "INTERNAL" });
    }
  });

  server.listen(port, () => {
    console.log(`Mandate API listening on http://localhost:${port}`);
    if (setupError) console.log(`Setup incomplete: ${setupError}`);
  });
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const port = Number(process.env.MANDATE_PORT ?? process.env.PORT ?? 3001);
  startServer(port).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

export { parseAdaToLovelace };
