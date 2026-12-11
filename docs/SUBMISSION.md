# DoraHacks submission package — REIN

Ready-to-paste text for the Stellar Hacks: Full Orbit submission form,
plus the owner's remaining-actions checklist. Everything below is real
and traceable to the README / `docs/DEPLOYMENTS.md` / `docs/PHASE*.md`.
Submission itself is the owner's human-only action — nothing here has
been registered or submitted.

---

## Title

REIN — Agent Wallet with Real Limits

## Short description (one line)

A Stellar smart account that lets an AI agent pay x402 endpoints only
inside limits enforced on-chain at payment time: daily budget,
per-transaction cap, merchant allowlist, asset allowlist, instant
revoke. Worst-case loss = the daily budget, never the whole wallet.

## What it does

REIN is the official hackathon idea Medium #6, "Agent wallet with real
limits", built end to end on Stellar testnet:

- The owner holds a passkey-controlled OpenZeppelin smart account
  (C-address). The AI agent is a restricted delegated signer on a
  `CallContract(USDC)` context rule.
- A custom Soroban policy contract (`rein-policy`) enforces, inside
  the account's `__check_auth` at the moment a payment is authorized:
  per-transaction cap, merchant allowlist, asset check, and a rolling
  daily budget (17,280 ledgers ≈ 24h). The main agent rule also
  attaches OpenZeppelin's native `spending_limit` policy
  (defense-in-depth).
- Safety does not depend on the agent behaving well. A prompt-injected,
  buggy, or key-compromised agent can spend at most the daily budget,
  only to allowlisted merchants, only in the allowed asset, only under
  the per-tx cap — and it can never change its own limits (policy
  management requires the owner's Default rule). The owner can revoke
  the agent's rule instantly; the next payment is denied.
- The agent pays real x402 paywalls: merchant demo API (`/api/premium`
  0.50 USDC), agent x402 client, settled live through hosted
  facilitators (OZ Channels and AgentSmith). An over-cap route
  (`/api/vip`, 2.00 USDC vs 1 USDC cap) is denied by the contract with
  no transaction hash — the denial is the demo.
- Owner dashboard (`web/`): live per-rule caps/budgets/remaining,
  policy edits verified by on-chain read-back, allowed payment history
  from RPC transfer events + denied history from the denial log,
  revoke demo, Smart Account Kit passkey panel.

Behavior matrix A–G (approved / unknown merchant / over cap / over
budget / disallowed asset / after revoke / agent self-modification)
each has unit tests AND a live testnet demonstration
(`docs/PHASE2.md`). 76 contract tests, 27 agent tests, 11 web tests,
all green; CI workflow included.

## How it works

Enforcement lives in the Soroban runtime, not the client or the
facilitator: every `transfer` out of the smart account runs
`__check_auth`, which authenticates the signer against its context
rule and calls every attached policy's `enforce()`. A policy panic
fails the whole authorization, so the transaction never executes and a
denied attempt creates no on-chain transaction.

Two findings from building it, documented in the repo:

1. **No events on the payment path.** x402 facilitators validate
   simulation events and reject any non-transfer contract event, so a
   policy on a facilitator-settled rule must publish no event inside
   `enforce`. That is why the x402 rule attaches only `rein-policy` v2
   (budget included, silent) and not the native `spending_limit`
   policy (which emits an event).
2. **Fee ceilings decide facilitators.** A smart-account payment costs
   ~596k stroops cold / ~117k warm in resources. x402.org's 50,000-
   stroop ceiling can never settle it; OZ Channels and AgentSmith run
   higher ceilings and both settled live. A self-hosted facilitator
   with a raised ceiling is included as fallback.

## Tech stack

- Soroban contracts (Rust): `rein-policy` (custom), `rein-account`
  (thin OZ smart-account wrapper), `spending-limit-policy` (thin
  wrapper around OZ native policy). `soroban-sdk` 28.0.0 +
  `stellar-accounts` 0.8.0 — SDK 30 cannot link against
  stellar-accounts 0.8.0 (proven by a version-matrix spike; deviation
  documented in README). Stellar CLI 30.0.1, Protocol 30 testnet.
- Agent client + x402 client (Node, `@stellar/stellar-sdk` 17.4.0
  exact, npm workspaces), merchant demo API (Express + `@x402/express`
  2.33.0), self-hosted facilitator (`@x402/stellar` reference scheme),
  owner dashboard (Express + Smart Account Kit 0.11.1 passkey panel).
- Apache-2.0. Prior art cited honestly in the README (Eunomia,
  A-Identity, AgentWallet, LumenBro, JEV Policies) — the core idea is
  not claimed as novel; the contribution is the OZ smart-account /
  policy architecture, the combined custom policy, and a test-first,
  fully evidenced implementation.

## Contract IDs & sample transactions (Stellar testnet)

| Contract | Contract ID |
|---|---|
| `rein-account` (smart account) | `CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP` |
| `rein-policy` v1 | `CCH6TG4JIZ2D5JZLJYH3QABRDBXN36ZZWR4BDDWVQ3GWUDD24CPHXKJX` |
| `rein-policy` v2 (x402) | `CBZ4SJU7K6ZJ64GJTIU4MWWSU55YHC5CEPPDXHEIZZQ6VV5U2KU6GDHY` |
| `spending-limit-policy` | `CCRZ7MFWYVYD3GWFBIIKXBH4PJQXCGGMXAJ3FSFMVTFOVBRNGJFUITY7` |

| Sample transaction | Hash | Ledger |
|---|---|---|
| Approved 0.5 USDC via agent client | `5b01dd0f128cd57322434b48f70af5967cbc5f1c73f98b6b44b080aee6387418` | 6178946 |
| OZ Channels settles a smart-account x402 payment | `e0c7642786490a509597bc75a8fec607e18847bf6224e76855ddc3d4f34a45e6` | 6179663 |
| AgentSmith settles a smart-account x402 payment | `fe1f31310e5f486d2cce28f37b05cb22731a0c00b607bbaab6baebea6290795f` | 6179661 |
| Premium 0.50 USDC paid via `fetchWithX402` | `23e735a999bb05666c3ea062b3ecc43d2fcfb90d8c0481639f7a811e7f7dd8d0` | 6179719 |
| Latest one-command demo settle (2026-12-11) | `792be9c928b90e2c07024996195707a52ab1131f522a2e2f549b746ae0a2dfa9` | 6194061 |

## How to run (one command)

```sh
git clone <repo-url> && cd rein
./scripts/demo.sh
```

Bootstraps a fresh clone (deploy + fund + x402 rule), runs direct
agent payments + the x402 end-to-end, prints the evidence. Spends
1.00 testnet USDC per full run. Prerequisites and full instructions:
README "How to run". Dashboard: `npm run dashboard` →
http://localhost:4173.

## Repository

https://github.com/xxcode66-source/rein  ← confirm this is the pushed
repo before pasting; replace if the owner pushes elsewhere.

## Honest limitations

- **Testnet only.** Do not use with real funds.
- **Unaudited stack.** Smart Account Kit integration is unaudited;
  OpenZeppelin's audit scope is v0.7.0 RC, not the deployed v0.8.0;
  `rein-policy` is unaudited by definition. See README "Warnings" and
  `docs/SECURITY-REVIEW.md`.
- **Passkey verdict.** The dashboard passkey panel is the real Smart
  Account Kit flow, but it could not complete in the build environment
  (no WebAuthn authenticator — evidence in `docs/PHASE5.md`), so
  dashboard management auth is labelled **MOCK/demo-only** server-side
  testnet owner-key signing, localhost-only, CSRF-guarded. The passkey
  wallet is separate from the REIN account; a passkey signer on the
  account's Default rule is future work. Real-browser passkey flow:
  not verified.
- **SDK deviation.** Contracts pin `soroban-sdk` 28.0.0 (not the
  hackathon's 30.0.0) because `stellar-accounts` 0.8.0 requires it;
  proven by spike, documented in README. WASM runs on Protocol 30.
- **x402.org cannot settle** REIN payments (50,000-stroop fee ceiling
  vs ~596k cold). OZ Channels / AgentSmith settle; self-hosted
  facilitator included.
- **Timing.** Work started Dec 10, 2026, before the Dec 14 submission
  opening, at the owner's explicit instruction. The rules score only
  submission-period work; that risk is recorded and accepted by the
  owner, not hidden.
- MPP support, sponsored fees via Relayer, and per-merchant limits are
  stretch goals, not implemented. Dependency audit (`npm audit` /
  `cargo audit`) could not run in the build environment — not
  verified, stated in `docs/SECURITY-REVIEW.md`.

---

## Owner checklist — remaining actions (human-only)

1. **Push the repo** to https://github.com/xxcode66-source/rein with a
   transient PAT for @xxcode66-source (never paste it in chat, never
   commit it), including the local annotated tag `v1.0.0`
   (`git push origin main --tags`). **Revoke the PAT immediately after
   pushing.** Then check the GitHub Actions CI run — it was validated
   locally but has never run on GitHub; fix red before submitting.
2. **DoraHacks**: register / confirm registration for Stellar Hacks:
   Full Orbit, create the submission with the text above, confirm the
   repo link, and submit **Dec 27–28** (deadline Dec 29 text vs
   Dec 30 03:00 UTC+7 sidebar — the DoraHacks countdown is the
   official clock; do not cut it close).
3. **Demo video (optional but recommended)**: record from
   `docs/DEMO-VIDEO-SCRIPT.md` (60–90s), upload, add the link to the
   submission. Check x402-rule budget headroom before recording.
4. **If REIN wins**: complete Didit identity verification (ID + live
   selfie + watchlist) and tax docs within 14 days, with a Stellar
   account you control for the XLM payout. Human-only; nobody can do
   this for you.
5. Optional, before submit: try the dashboard passkey panel in your
   real browser at http://localhost:4173 (`npm run dashboard`) — if it
   completes, that upgrades the passkey claim from "not verified";
   tell Kai so the README/submission text can be corrected before you
   paste it.
