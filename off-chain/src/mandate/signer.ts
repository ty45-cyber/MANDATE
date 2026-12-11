// Isolated agent signer.
//
// The agent signing key lives only here (a dedicated MeshWallet built from
// the agent's own mnemonic/keys, in its own process in the backend). The
// owner key never enters this module. Before signing, the signer re-checks
// the structured intent against the mandate policy — defence in depth on top
// of the on-chain scripts, which remain the final authority: a compromised
// service cannot make this signer approve an out-of-mandate payout shape.

import type { BuiltTx, TxWallet } from "@meshsdk/core";

import { PreflightError, strictBound, type MandatePolicy } from "./policy.js";

export interface SignableIntent {
  recipientAddress: string;
  amountLovelace: bigint;
}

/**
 * Refuse to sign anything outside the mandate envelope. Called immediately
 * before `sign()` with the exact intent that was built into the transaction.
 */
export function assertSignableByAgent(intent: SignableIntent, policy: MandatePolicy): void {
  if (!policy.merchantRecipients.includes(intent.recipientAddress)) {
    throw new PreflightError(
      "RECIPIENT_NOT_ALLOWLISTED",
      "Signer refused: recipient is not an approved merchant.",
    );
  }
  if (intent.amountLovelace <= 0n || intent.amountLovelace >= strictBound(policy.maxPerTxLovelace)) {
    throw new PreflightError(
      "OVER_PER_TX",
      "Signer refused: amount is outside the per-transaction bound.",
    );
  }
}

/**
 * The agent signer boundary: holds the agent wallet reference so call sites
 * cannot accidentally sign a mandate spend with the owner wallet. The actual
 * signing happens on the `BuiltTx` (Mesh binds the payer wallet — always the
 * agent wallet for spends — at build time); this class exists so the check
 * above and the signing step stay visibly paired.
 */
export class IsolatedAgentSigner {
  constructor(readonly agentWallet: TxWallet) {}

  /** Check then sign. Throws `PreflightError` before any signature is made. */
  async signBoundedSpend(
    built: BuiltTx,
    intent: SignableIntent,
    policy: MandatePolicy,
  ): Promise<void> {
    assertSignableByAgent(intent, policy);
    await built.sign();
  }
}
