// Mandate CLI — owner administration + agent payment demo.
//
//   gen-agent-key                       print a throwaway agent mnemonic (devnet)
//   addresses                           print owner/agent addresses (public, for funding)
//   init                                launch Settings + mint wallet + fund
//   status                              print chain-derived mandate state
//   spend <recipient> <ada> [key]       agent-signed payment intent
//   fund <ada>                          owner deposit
//   revoke                              owner replaces agent member (via Settings)
//   close                               owner emergency close
//   update-policy                       owner swaps spender script instances
//   reject-demo                         show preflight rejections (AT-02/03/05)
//
// Policy for `init`/`update-policy` comes from env (see off-chain/.env.example):
// MANDATE_MAX_PER_TX_ADA, MANDATE_MAX_PER_PERIOD_ADA, MANDATE_PERIOD_INTERVAL_MS,
// MANDATE_FEE_CAP_ADA, MERCHANT_ADDRESSES (comma-separated, required for init).

import { randomUUID } from "node:crypto";

import { MeshWallet, deserializeAddress } from "@meshsdk/core";

import {
  createMandateServiceFromEnv,
  loadMandateEnv,
  saveMandateDeployment,
  topupDevnetWallets,
} from "./node.js";
import { formatAda, parseAdaToLovelace, type MandatePolicy } from "./policy.js";
import type { MandateService } from "./service.js";

function adaEnv(name: string, fallback: string): bigint {
  return parseAdaToLovelace(process.env[name]?.trim() || fallback);
}

function policyFromEnv(current?: MandatePolicy): MandatePolicy {
  return {
    maxPerTxLovelace: adaEnv("MANDATE_MAX_PER_TX_ADA", current ? formatAda(current.maxPerTxLovelace) : "10"),
    periodIntervalMs: Number(process.env.MANDATE_PERIOD_INTERVAL_MS ?? current?.periodIntervalMs ?? 86_400_000),
    maxPerPeriodLovelace: adaEnv(
      "MANDATE_MAX_PER_PERIOD_ADA",
      current ? formatAda(current.maxPerPeriodLovelace) : "50",
    ),
    merchantRecipients: (process.env.MERCHANT_ADDRESSES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    feeCapLovelace: adaEnv("MANDATE_FEE_CAP_ADA", current ? formatAda(current.feeCapLovelace) : "0.5"),
  };
}

async function cmdInit(
  service: MandateService,
  provider: Awaited<ReturnType<typeof createMandateServiceFromEnv>>["provider"],
  ownerWallet: Awaited<ReturnType<typeof createMandateServiceFromEnv>>["ownerWallet"],
  agentWallet: Awaited<ReturnType<typeof createMandateServiceFromEnv>>["agentWallet"],
  providerKind: string,
): Promise<void> {
  const policyInput = policyFromEnv();
  if (policyInput.merchantRecipients.length === 0) {
    throw new Error(
      "MERCHANT_ADDRESSES is required (comma-separated payout addresses to approve).",
    );
  }

  const ownerAddress = await ownerWallet.getChangeAddress();
  const agentAddress = await agentWallet.getChangeAddress();
  if (await topupDevnetWallets(provider, ownerAddress, agentAddress)) {
    console.log("Funded owner/agent wallets from the devnet faucet.");
  }

  const fundLovelace =
    providerKind === "yaci" ? adaEnv("MANDATE_FUND_ADA", "100") : adaEnv("MANDATE_FUND_ADA", "0");
  const { deployment: saved, txHashes } = await service.initialize({
    mandateId: process.env.MANDATE_ID?.trim() || "mandate-001",
    networkLabel: providerKind === "yaci" ? "devnet (Yaci)" : "preprod",
    policy: policyInput,
    applyDelayMs: Number(process.env.MANDATE_APPLY_DELAY_MS ?? 0),
    fundLovelace,
  });
  saveMandateDeployment(saved);
  console.log("Mandate deployed (save these in README for Preprod):");
  console.log(`  mandateId:        ${saved.mandateId}`);
  console.log(`  settingsAddress:  ${saved.settings.scriptAddress}`);
  console.log(`  settingsPolicyId: ${saved.settings.policyId}`);
  console.log(`  walletAddress:    ${saved.wallet.scriptAddress}`);
  console.log(`  walletPolicyId:   ${saved.wallet.policyId}`);
  console.log(`  walletNftUnit:    ${saved.wallet.nftUnit}`);
  console.log(`  agentKeyHash:     ${saved.agentKeyHash}`);
  console.log(`  txs: ${txHashes.join(", ")}`);
  console.log(`Saved ${"mandate.json"}.`);
}

async function cmdStatus(service: MandateService): Promise<void> {
  const deployment = service.getDeployment();
  if (!deployment) throw new Error("No deployment (mandate.json missing). Run `just mandate-init` first.");
  const state = await service.fetchState();
  const policy = service.policy();
  console.log(
    JSON.stringify(
      {
        mandateId: deployment.mandateId,
        network: deployment.networkLabel,
        walletAddress: deployment.wallet.scriptAddress,
        settingsAddress: deployment.settings.scriptAddress,
        agentKeyHash: deployment.agentKeyHash,
        agentActive: state.agentActive,
        members: state.members,
        threshold: state.threshold,
        balanceAda: formatAda(state.balanceLovelace),
        balanceLovelace: state.balanceLovelace.toString(),
        periodSpentAda: formatAda(state.periodSpentLovelace),
        periodRemainingAda: formatAda(policy.maxPerPeriodLovelace - state.periodSpentLovelace),
        maxPerTxAda: formatAda(policy.maxPerTxLovelace),
        maxPerPeriodAda: formatAda(policy.maxPerPeriodLovelace),
        feeCapAda: formatAda(policy.feeCapLovelace),
        merchantRecipients: policy.merchantRecipients,
      },
      null,
      2,
    ),
  );
}

async function cmdSpend(
  service: MandateService,
  recipient: string,
  ada: string,
  idempotencyKey?: string,
): Promise<void> {
  const { record, duplicate } = await service.executeSpend({
    recipientAddress: recipient,
    amountLovelace: parseAdaToLovelace(ada),
    idempotencyKey: idempotencyKey?.trim() ? idempotencyKey : randomUUID(),
  });
  console.log(JSON.stringify({ ...record, duplicate }, null, 2));
  if (record.status !== "Confirmed" && !duplicate) process.exitCode = 1;
}

async function cmdRejectDemo(service: MandateService): Promise<void> {
  const deployment = service.getDeployment();
  if (!deployment) throw new Error("No deployment. Run `just mandate-init` first.");
  const policy = service.policy();
  const merchant = policy.merchantRecipients[0];
  const key = (label: string) => `reject-demo-${label}-${randomUUID()}`;

  console.log("AT-02 over per-transaction bound (amount = bound, strict <):");
  console.log(
    JSON.stringify(
      (
        await service.executeSpend({
          recipientAddress: merchant,
          amountLovelace: policy.maxPerTxLovelace + 1n,
          idempotencyKey: key("at02"),
        })
      ).record,
      null,
      2,
    ),
  );

  console.log("AT-05 unapproved recipient (owner address as outsider):");
  console.log(
    JSON.stringify(
      (
        await service.executeSpend({
          recipientAddress: deployment.ownerAddress,
          amountLovelace: 1_000_000n,
          idempotencyKey: key("at05"),
        })
      ).record,
      null,
      2,
    ),
  );

  const state = await service.fetchState();
  const remaining = policy.maxPerPeriodLovelace - state.periodSpentLovelace;
  const attempt = remaining < policy.maxPerTxLovelace ? remaining + 1n : policy.maxPerTxLovelace + 1n;
  console.log("AT-03 over remaining period budget:");
  console.log(
    JSON.stringify(
      (
        await service.executeSpend({
          recipientAddress: merchant,
          amountLovelace: attempt > policy.maxPerTxLovelace ? policy.maxPerTxLovelace : attempt,
          idempotencyKey: key("at03"),
        })
      ).record,
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "gen-agent-key") {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    console.log("Throwaway agent mnemonic (DEVNET / test wallets only — never mainnet funds):");
    console.log(words.join(" "));
    return;
  }

  const envResult = loadMandateEnv();
  if (!envResult.ok)
    throw new Error(`Missing configuration:\n${envResult.missing.map((m) => `  - ${m}`).join("\n")}`);
  const ctx = await createMandateServiceFromEnv(envResult.env);
  const service = ctx.service;

  switch (command) {
    case undefined:
    case "status":
      await cmdStatus(service);
      break;
    case "addresses": {
      const ownerAddress = await ctx.ownerWallet.getChangeAddress();
      const agentAddress = await ctx.agentWallet.getChangeAddress();
      const hashOf = (a: string) => deserializeAddress(a).pubKeyHash;
      console.log(
        JSON.stringify(
          {
            ownerAddress,
            ownerKeyHash: hashOf(ownerAddress),
            agentAddress,
            agentKeyHash: hashOf(agentAddress),
            note: "Public addresses — safe to share. Fund these on Preprod, then run mandate-init.",
          },
          null,
          2,
        ),
      );
      break;
    }
    case "init":
      await cmdInit(service, ctx.provider, ctx.ownerWallet, ctx.agentWallet, envResult.env.providerKind);
      break;
    case "spend": {
      if (args.length < 2) throw new Error("usage: spend <recipientAddress> <ada> [idempotencyKey]");
      await cmdSpend(service, args[0], args[1], args[2]);
      break;
    }
    case "fund": {
      if (args.length < 1) throw new Error("usage: fund <ada>");
      const txHash = await service.fund(parseAdaToLovelace(args[0]));
      console.log(`Funded. tx: ${txHash}`);
      break;
    }
    case "revoke": {
      const result = await service.revokeAgent();
      console.log(JSON.stringify(result, null, 2));
      console.log("Agent revoked once the apply tx confirms (see applyAfter).");
      break;
    }
    case "close": {
      const txHash = await service.closeWallet();
      console.log(`Wallet closed. tx: ${txHash}`);
      break;
    }
    case "update-policy": {
      const deployment = service.getDeployment();
      if (!deployment) throw new Error("No deployment. Run `just mandate-init` first.");
      const current = service.policy();
      const next: MandatePolicy = {
        ...policyFromEnv(current),
        merchantRecipients:
          policyFromEnv(current).merchantRecipients.length > 0
            ? policyFromEnv(current).merchantRecipients
            : current.merchantRecipients,
      };
      const txHash = await service.updatePolicy(next);
      const saved = service.getDeployment()!;
      saved.policy = {
        maxPerTxLovelace: next.maxPerTxLovelace.toString(),
        periodIntervalMs: next.periodIntervalMs,
        maxPerPeriodLovelace: next.maxPerPeriodLovelace.toString(),
        merchantRecipients: [...next.merchantRecipients],
        feeCapLovelace: next.feeCapLovelace.toString(),
      };
      saveMandateDeployment(saved);
      console.log(`Policy updated. tx: ${txHash}`);
      break;
    }
    case "reject-demo":
      await cmdRejectDemo(service);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | addresses | init | spend | fund | revoke | close | update-policy | reject-demo | gen-agent-key`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
