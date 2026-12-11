// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GiftCardContract, ProtocolSettings } from "mandate-protocol-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables, persisting the Settings deployment) live behind the
// "mandate-protocol-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./contract.js";
export * from "./settings.js";
// Mandate (bounded agent spending) — browser-safe pure policy layer only.
// The chain service/server/CLI stay in ./mandate/service.js etc. (Node-only)
// and are imported by path from the backend entry points.
export * from "./mandate/policy.js";
export { WalletSpendQueue } from "./mandate/queue.js";
export { IntentStore, type IntentStatus, type PaymentIntentRecord } from "./mandate/store.js";
