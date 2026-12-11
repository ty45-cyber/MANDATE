// Node wiring for Mandate: environment → provider (Yaci devnet, Blockfrost,
// or Demeter) + owner/agent wallets + persisted deployment.
//
// Provider precedence mirrors the scaffold seam:
//   1. INDEXER_URL set            → local devnet (YaciProvider), no key needed
//   2. BLOCKFROST_PROJECT_ID set  → BlockfrostProvider(projectId)
//   3. DEMETER_API_KEY set        → Demeter Blockfrost-compatible endpoint
// Outside a devnet the network MUST be `preprod` (CARDANO_NETWORK) — the MVP
// refuses mainnet and preview for external deployments.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  MeshWallet,
  YaciProvider,
} from "@meshsdk/core";

import { resolveNetwork, topupOnDevnet, type ChainProvider } from "../node.js";
import { MandateService, type MandateDeployment } from "./service.js";

export const MANDATE_DEPLOYMENT_FILE = "mandate.json";

export function loadMandateDeployment(path = MANDATE_DEPLOYMENT_FILE): MandateDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as MandateDeployment;
}

export function saveMandateDeployment(
  deployment: MandateDeployment,
  path = MANDATE_DEPLOYMENT_FILE,
): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

export interface MandateEnv {
  network: "preview" | "preprod" | "mainnet";
  networkId: 0 | 1;
  providerKind: "yaci" | "blockfrost" | "demeter";
  indexerUrl?: string;
  adminUrl?: string;
  blockfrostProjectId?: string;
  demeterApiKey?: string;
  ownerMnemonic: string[];
  agentMnemonic: string[];
}

export type MandateEnvResult =
  | { ok: true; env: MandateEnv }
  | { ok: false; missing: string[] };

export function loadMandateEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): MandateEnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  const network = (process.env.CARDANO_NETWORK ?? "preprod") as MandateEnv["network"];
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const blockfrostProjectId = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeterApiKey = (process.env.DEMETER_API_KEY ?? "").trim();
  const ownerRaw = (process.env.MNEMONIC ?? "").trim();
  const agentRaw = (process.env.AGENT_MNEMONIC ?? "").trim();

  const missing: string[] = [];
  if (!(["preview", "preprod", "mainnet"] as const).includes(network))
    missing.push("CARDANO_NETWORK (preprod for external deployments)");

  let providerKind: MandateEnv["providerKind"];
  if (indexerUrl) {
    providerKind = "yaci";
  } else if (blockfrostProjectId) {
    providerKind = "blockfrost";
    if (network !== "preprod")
      missing.push("CARDANO_NETWORK=preprod (required outside a local devnet)");
  } else if (demeterApiKey) {
    providerKind = "demeter";
    if (network !== "preprod")
      missing.push("CARDANO_NETWORK=preprod (required outside a local devnet)");
  } else {
    providerKind = "blockfrost";
    missing.push(
      "A provider: INDEXER_URL (local devnet), BLOCKFROST_PROJECT_ID, or DEMETER_API_KEY",
    );
  }
  if (!ownerRaw) missing.push("MNEMONIC (owner wallet)");
  if (!agentRaw) missing.push("AGENT_MNEMONIC (isolated agent wallet — never the owner seed)");

  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    env: {
      network,
      networkId: network === "mainnet" ? 1 : 0,
      providerKind,
      indexerUrl: indexerUrl || undefined,
      adminUrl: (process.env.YACI_ADMIN_URL ?? "").trim() || undefined,
      blockfrostProjectId: blockfrostProjectId || undefined,
      demeterApiKey: demeterApiKey || undefined,
      ownerMnemonic: ownerRaw.split(/\s+/),
      agentMnemonic: agentRaw.split(/\s+/),
    },
  };
}

export function createMandateProvider(env: MandateEnv): ChainProvider {
  if (env.providerKind === "yaci") {
    return env.adminUrl
      ? new YaciProvider(env.indexerUrl!, env.adminUrl)
      : new YaciProvider(env.indexerUrl!);
  }
  if (env.providerKind === "demeter") {
    return new BlockfrostProvider(
      `https://${env.demeterApiKey}.cardano-${env.network}.blockfrost-m1.demeter.run/api/v0`,
    );
  }
  return new BlockfrostProvider(env.blockfrostProjectId!);
}

/** Provider + owner/agent wallets + service, ready to use. */
export async function createMandateServiceFromEnv(env: MandateEnv): Promise<{
  service: MandateService;
  provider: ChainProvider;
  ownerWallet: MeshWallet;
  agentWallet: MeshWallet;
}> {
  const provider = createMandateProvider(env);
  // Both wallets share the one provider object (MeshWallet UTxO cache
  // coherence — see ../node.ts createWalletFromEnv).
  const ownerWallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.ownerMnemonic },
  });
  const agentWallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.agentMnemonic },
  });
  await ownerWallet.init();
  await agentWallet.init();

  const network =
    env.providerKind === "yaci"
      ? await resolveNetwork(
          {
            network: env.network,
            networkId: env.networkId,
            provider: { kind: "yaci", url: env.indexerUrl!, adminUrl: env.adminUrl },
            mnemonic: env.ownerMnemonic,
          },
          provider,
        )
      : env.network;

  const deployment = loadMandateDeployment() ?? undefined;
  const service = new MandateService({ provider, network, ownerWallet, agentWallet, deployment });
  return { service, provider, ownerWallet, agentWallet };
}

/** Fund owner/agent from the devnet faucet when on Yaci (no-op externally). */
export async function topupDevnetWallets(
  provider: ChainProvider,
  ownerAddress: string,
  agentAddress: string,
): Promise<boolean> {
  const owner = await topupOnDevnet(provider, ownerAddress, "10000");
  const agent = await topupOnDevnet(provider, agentAddress, "1000");
  return owner || agent;
}
