// Mandate end-to-end test against a Yaci DevKit devnet.
//
// Proves the PRD acceptance criteria on a real ledger:
//   AT-01 agent-only valid spend confirms (owner never signs the spend)
//   AT-02 per-transaction overspend rejected by the validator (raw build)
//   AT-03 period-budget overspend rejected by the validator (raw build)
//   AT-05 unapproved recipient rejected by the validator (raw build)
//   AT-08 after owner revocation via Settings, old agent cannot spend
//   AT-09 duplicate idempotency key executes once
//
// Positive spends go through MandateService.executeSpend (preflight + agent
// signer). Negative on-chain cases deliberately bypass preflight and build
// with walletSpendParts directly, so the *ledger* rejection is what fires —
// the same way Mesh/TxBuilder evaluation rejects them in upstream e2e tests.
//
// Gated like the scaffold integration test: runs only when INDEXER_URL is set
// (ephemeral devnet in `just test`, or a persistent `just -f devnet dev`).
import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  MeshWallet,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { resolveNetwork, waitForTx } from "../node.js";
import type { MandatePolicy } from "./policy.js";
import { MandateService } from "./service.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ADA = 1_000_000n;

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

async function fundedWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10"); // collateral
  await provider.addressTopup(address, "10000");
  await provider.addressTopup(address, "10000");
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 3,
  );
  return { wallet, address };
}

/** Raw spend build bypassing Mandate preflight (ledger-rejection proof). */
async function buildRawSpend(args: {
  service: MandateService;
  payoutAddress: string;
  amountLovelace: bigint;
}): Promise<unknown> {
  const { built } = await args.service.buildSpendUnchecked({
    recipientAddress: args.payoutAddress,
    amountLovelace: args.amountLovelace,
  });
  return built.txHash;
}

(canRun ? describe : describe.skip)("Mandate on a Yaci devnet", () => {
  it("enforces agent-only bounded spending end to end (AT-01/02/03/05/08/09)", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const owner = await fundedWallet(provider);
    const agent = await fundedWallet(provider);
    const merchant = await fundedWallet(provider);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );

    const policy: MandatePolicy = {
      maxPerTxLovelace: 5n * ADA,
      periodIntervalMs: 3_600_000, // 1 hour fixed period
      maxPerPeriodLovelace: 8n * ADA,
      merchantRecipients: [merchant.address],
      feeCapLovelace: 2n * ADA,
    };

    const service = new MandateService({
      provider,
      network,
      ownerWallet: owner.wallet,
      agentWallet: agent.wallet,
    });

    // Create + fund (owner-signed launch/mint/deposit).
    const { deployment, txHashes } = await service.initialize({
      mandateId: "mandate-e2e",
      networkLabel: "devnet (Yaci)",
      policy,
      applyDelayMs: 0,
      fundLovelace: 20n * ADA,
    });
    expect(txHashes.length).toBeGreaterThanOrEqual(3);
    service.setDeployment(deployment);

    let state = await service.fetchState();
    expect(state.agentActive).toBe(true);
    expect(state.members).toEqual([deployment.agentKeyHash]);
    expect(state.threshold).toBe(1);
    expect(state.balanceLovelace).toBeGreaterThan(15n * ADA);

    // AT-01: agent-only spend of 2 ADA confirms; period state advances.
    const spend1 = await service.executeSpend({
      recipientAddress: merchant.address,
      amountLovelace: 2n * ADA,
      idempotencyKey: "e2e-spend-1",
    });
    expect(spend1.record.status).toBe("Confirmed");
    expect(spend1.record.txHash).toMatch(/^[0-9a-f]{64}$/);
    state = await service.fetchState();
    expect(state.periodState.accSpend).toBe(2n * ADA);

    // AT-09: same idempotency key does not execute twice.
    const dupe = await service.executeSpend({
      recipientAddress: merchant.address,
      amountLovelace: 2n * ADA,
      idempotencyKey: "e2e-spend-1",
    });
    expect(dupe.duplicate).toBe(true);
    expect(dupe.record.intentId).toBe(spend1.record.intentId);
    state = await service.fetchState();
    expect(state.periodState.accSpend).toBe(2n * ADA);

    // AT-02: raw build over the per-tx bound (6 ADA > 5 ADA max) rejected.
    await expect(
      buildRawSpend({
        service,
        payoutAddress: merchant.address,
        amountLovelace: 6n * ADA,
      }),
    ).rejects.toThrow();

    // AT-05: raw build to an unapproved recipient rejected.
    await expect(
      buildRawSpend({
        service,
        payoutAddress: owner.address,
        amountLovelace: 1n * ADA,
      }),
    ).rejects.toThrow();

    // AT-03: spend 2 more (total 4), then raw-build 5 more (9 > 8 cap) rejected.
    const spend2 = await service.executeSpend({
      recipientAddress: merchant.address,
      amountLovelace: 2n * ADA,
      idempotencyKey: "e2e-spend-2",
    });
    expect(spend2.record.status).toBe("Confirmed");
    await expect(
      buildRawSpend({
        service,
        payoutAddress: merchant.address,
        amountLovelace: 5n * ADA,
      }),
    ).rejects.toThrow();
    // And the service preflight agrees (recorded, not submitted).
    const overPeriod = await service.executeSpend({
      recipientAddress: merchant.address,
      amountLovelace: 5n * ADA,
      idempotencyKey: "e2e-over-period",
    });
    expect(overPeriod.record.status).toBe("Rejected Preflight");

    // AT-08: owner revokes the agent via Settings; old agent can no longer spend.
    await service.revokeAgent();
    state = await service.fetchState();
    expect(state.agentActive).toBe(false);
    expect(state.members).toEqual([deployment.wallet.adminKeyHash]);

    const afterRevoke = await service.executeSpend({
      recipientAddress: merchant.address,
      amountLovelace: 1n * ADA,
      idempotencyKey: "e2e-after-revoke",
    });
    expect(afterRevoke.record.status).toBe("Rejected Preflight");

    await expect(
      buildRawSpend({
        service,
        payoutAddress: merchant.address,
        amountLovelace: 1n * ADA,
      }),
    ).rejects.toThrow();

    // Owner emergency close removes the wallet UTxO for good.
    const closeHash = await service.closeWallet();
    expect(closeHash).toMatch(/^[0-9a-f]{64}$/);
    await waitForTx(provider, closeHash);
    await expect(service.fetchState()).rejects.toThrow();
  }, 900_000);
});
