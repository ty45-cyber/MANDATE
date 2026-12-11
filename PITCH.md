# Mandate — Pitch: Bounded Spending Authority for AI Agents

**Cardano DevX Hackathon 2026 · Business Phase pitch**
*All financial figures below are hypotheses to validate with customers, except hackathon prizes/grants, which are contractual.*

## The problem

AI agents increasingly buy API calls, data, compute and software. To pay, they
need wallet authority — but an unrestricted key is unacceptable, and asking a
human to approve every payment kills the automation. Backend-only spend
policies fail the moment the agent runtime or policy service is compromised:
whoever holds the key *is* the policy.

## The product

Mandate gives an agent a **bounded mandate on Cardano**: a Smart Wallet where
the agent is the sole 1-of-1 signer for spends, the owner administers policy
and can revoke instantly, and four delegated validators enforce — at ledger
validation time — a per-transaction cap, a cumulative fixed-period budget, a
recipient allow-list, and a fee cap. A compromised agent key can waste at most
the mandate budget, only to approved merchants. No backend compromise can
forge an out-of-mandate payment.

## Who pays, and for what

**First buyer (hypothesis):** technical owners/operators of agent products with
recurring variable costs (inference, data APIs, compute, workflow services) —
teams shipping autonomous agents today who need a credible "the agent can't
overspend" story for themselves and their customers.

**Revenue model (hypothesis, validate post-hackathon):**

| Tier | Offer | Price hypothesis |
|---|---|---|
| Open source | SDK + self-hosted isolated signer (adoption channel) | Free |
| Team (hosted) | Mandate management UI, policy monitoring/alerts, tx history & audit export, multi-wallet | $49/mo per workspace |
| Enterprise | Role controls, approval tiers, policy templates, KMS/HSM signer, SSO, SLA | $499/mo + usage |

Paid value is *operations around the primitive* (monitoring, reporting,
signer hosting), not the on-chain enforcement — which is deliberately
permissionless and self-hostable. That is the moat shape: distribution via
developers, revenue via teams who don't want to run signers.

**Why now:** agent frameworks are standardising payment intents (x402 and
friends); the missing primitive everyone hand-rolls badly is bounded,
revocable authority. Mandate is that primitive on Cardano, composed from IOG's
audited-track ContractsLibrary patterns rather than bespoke wallet code.

## Use of the Cardano Foundation $5,000 mainnet bounty (if awarded)

The $5k is earmarked to ship **one** team to mainnet. Mandate's plan:

1. Independent security review of the composition + signer boundary (~$3k of grant + prize proceeds matched).
2. KMS-backed isolated agent signer replacing the mnemonic demo signer.
3. Mainnet deployment with conservative caps, explorer-verified demo
   transactions, and published script addresses/policy IDs.
4. x402 compatibility spike (validate the stateful spend shape against the
   facilitator before claiming it).

Remaining runway comes from prize proceeds if placed; no token, no custody,
no exchange risk in the model.

## Roadmap

- **V1 (hackathon):** ADA single-agent mandate, 4 delegated limits, dashboard, CLI, Preprod proof. *(done — see README test map AT-01…AT-10)*
- **V1.1 Hardening:** external review, persistent intent store, browser-signed owner flows, recovery UX.
- **V1.2 Agentic commerce:** x402 adapter after facilitator proves the tx shape.
- **V2 Multi-asset:** stablecoin/native-asset budgets.
- **V3 Teams:** per-agent sub-mandates, approval escalation, treasury reporting.

## The ask

Win a top-3 prize, be selected for the Cardano Foundation $5k mainnet bounty,
and get alwaystrue's mainnet support — then ship Mandate to mainnet as the
reference bounded-authority wallet for Cardano agents, with two design-partner
agent teams onboarded from the hackathon community.

*Mandate is a Preprod prototype built on ContractsLibrary Smart Wallet +
Settings. Validators are not yet independently audited; figures above are
business hypotheses, not forecasts.*
