# REIN — Agent Wallet with Real Limits

A Stellar smart account (passkey-controlled) that lets an AI agent pay
x402 / MPP endpoints — but only inside limits enforced **on-chain by the
contract at payment time**. Safety does not depend on the agent behaving
well: a prompt-injected or buggy agent still cannot exceed the limits.
Worst-case loss = the daily budget, never the whole wallet.

Built for **Stellar Hacks: Full Orbit** (DoraHacks, Stellar Development
Foundation). This project is the official hackathon idea **Medium #6,
"Agent wallet with real limits"**. Prizes: $10,000 total, top 10 projects,
paid in XLM (1st $3,000, 2nd $2,000, 3rd $1,250, 4th $1,000, 5th $750,
6th–10th $400). Scoring: Working product 30, Innovation 25, Market fit 25,
Code quality 20. Only work done during the submission period is scored.

> **Note on timing (honest):** the DoraHacks rules say only work done during
> the submission period (from Dec 14, 2026, 23:00 UTC+7) is scored. Work in
> this repo started on Dec 10, 2026, at the owner's explicit instruction
> ("lupakan tanggal 14, gas dari sekarang"). That early work may not be
> scored and may look pre-built. The risk is recorded and accepted by the
> owner; it is not hidden.

## Who it is for

- **Humans who want an AI agent to spend money for them** — paying for APIs,
  data, and services over x402/MPP — without handing the agent the keys to
  the whole wallet.
- **Agent developers** who need a spending policy their users can actually
  trust, because the limits live in a contract, not in a prompt.
- **Judges / reviewers**: run `./scripts/demo.sh` — one command, from a
  fresh clone — and watch an agent pay inside its limits, then get denied
  when it tries to exceed them. Every claim in this README is backed by a
  real testnet transaction hash in `docs/DEPLOYMENTS.md`, `docs/PHASE2.md`,
  or `docs/PHASE3.md`.

## What it does

| Limit | Enforced by | How |
|---|---|---|
| Daily budget | Custom `rein-policy` v2 (this repo) **and** native OZ `spending_limit` policy | Rolling window of 17,280 ledgers (~24h); cumulative `transfer` amounts; over-budget → rejected in `__check_auth`. The main agent rule attaches both (defense-in-depth); the x402 rule attaches **only** rein-policy v2, because the native policy emits a `spending_limit_enforced` event during `enforce` — see "No events on the payment path" below. |
| Per-transaction cap | Custom `rein-policy` (this repo) | `amount > per_tx_cap` → rejected |
| Merchant allowlist | Custom `rein-policy` | `transfer` destination not in the allowlist → rejected |
| Asset allowlist | Rule scoping + `rein-policy` check | One `CallContract(token)` rule per allowed token; the policy re-checks the called contract is the rule's token |
| Instant revoke | Owner removes the agent's rule / signer / policy | Every later agent payment fails authorization |
| Agent cannot change its own limits | Construction | Policy management requires auth from the account itself, only satisfiable via the owner's Default rule |

Daily budget is **rolling, not fixed UTC** — the policy evicts
entries older than `period_ledgers`, so budget frees up as the window
rolls. There is no midnight reset. See `docs/ARCHITECTURE.md`.

**No events on the payment path.** A policy attached to a rule that an
x402 facilitator settles must publish **no contract event** while a
payment is being authorized: facilitators validate the events in a
payment simulation and reject any non-transfer contract event
(`invalid_exact_stellar_payload_event_not_transfer`). The 2026-12-10
probe proved it — the old `rein_policy_enforced` event plus the native
`spending_limit_enforced` event both failed validation — so `rein-policy`
v2 emits no event in `enforce`, and the x402 rule (id 5) attaches only
rein-policy v2. The single-policy simulation then contains only the
token's own `transfer` event, with minResourceFee 595,298 stroops (down
from 712,974 with two policies). The fee is still far above the 50,000
default ceiling — which is why x402.org cannot settle REIN payments —
but OZ Channels and AgentSmith run higher ceilings and both settled live
on 2026-12-10 (see `docs/PHASE3.md`).

## Architecture

```mermaid
flowchart LR
    Owner["Owner<br/>(passkey / Delegated key)"] -->|Default rule: management only| Acct["rein-account<br/>OZ Smart Account (C-address)"]
    Agent["Agent<br/>(Ed25519 key, untrusted)"] -->|CallContract(USDC) rule| Acct
    Acct -->|__check_auth: every attached policy must pass| RP["rein-policy v2 (custom)<br/>per-tx cap + merchant allowlist<br/>+ asset check + rolling daily budget<br/>NO event on the payment path"]
    Acct -->|__check_auth: every attached policy must pass| SL["spending-limit-policy<br/>native OZ daily budget, rolling 24h<br/>main rule only (emits an event,<br/>so it stays off x402 rules)"]
    Agent -->|1. GET /api/premium| Merchant["Merchant (x402 endpoint)"]
    Merchant -->|2. 402 + PAYMENT-REQUIRED| Agent
    Agent -->|3. signed auth entry<br/>(no envelope signatures)| Fac["x402 facilitator<br/>OZ Channels / AgentSmith<br/>/verify + /settle"]
    Fac -->|4. settle tx| USDC["Testnet USDC SAC<br/>transfer 0.50 USDC"]
    Fac -->|5. PAYMENT-RESPONSE| Merchant
    Merchant -->|6. 200 premium content| Agent
```

Enforcement happens in the Soroban runtime inside `__check_auth`, when a
payment is authorized — not in the client and not in the facilitator.
A policy panic fails the whole authorization, so the transaction never
executes. For x402, the facilitator's simulation is where a denial
surfaces, and a denied attempt creates **no on-chain transaction** (the
dashboard records denials from facilitator/server responses).

## Threat model

The enforcement point is named first, because everything below follows
from it: **limits are enforced by the Soroban runtime inside the smart
account's `__check_auth`, at the moment a payment is authorized.** The
client, the merchant, and the facilitator can ask for a payment, but
none of them can authorize one past the policies. A policy panic fails
the whole authorization, so the transaction never executes. Denied
attempts create no transaction at all.

| Attacker / failure | What they can do | What they CANNOT do (and why) |
|---|---|---|
| **Prompt-injected, buggy, or malicious agent** holding the agent key | Spend up to the daily budget, only to allowlisted merchants, only in the allowed asset, only under the per-tx cap. | Exceed any limit: every `transfer` runs through `__check_auth` and all attached policies must pass. Drain the wallet: the worst case is the daily budget (10 USDC in the demo), never the balance. |
| **Attacker who steals the agent key** | Same as the agent above — the key is untrusted by design. | Change the limits, add a merchant, or revoke the owner: policy management requires authorization from the account itself, only satisfiable via the owner's Default rule (behavior G, proven live). |
| **Agent tries to raise its own cap / add a merchant** | Nothing: the call cannot be authorized under its `CallContract(token)` rule. | See behavior G — rejected, cap read back unchanged at 1 USDC. |
| **Allowlisted merchant turns malicious** | Receive payments up to the cap/budget while listed. | Receive anything after the owner removes it from the allowlist — removal is instant and owner-only. The policy judges a merchant's identity, not its honesty. |
| **Replayed authorization** | Nothing useful: Soroban auth entries carry a host-enforced nonce and a `signatureExpirationLedger`; the OZ account binds the signature payload to the account address and the selected `context_rule_ids`. | Replay a captured signature against another account, after expiry, or under a different rule. Even a hypothetical replayed transfer would be charged against the budget again, never free. |
| **Concurrent payments racing the budget** | Submit many payments at once. | Sneak past the budget: each `transfer` is authorized and executed atomically in ledger order; the second payment executed sees the first one's spend entry and is rejected (proven in unit tests). |
| **Malicious or failed facilitator** | Refuse to settle, or settle only what it verifies. | Settle a payment the policy denies: the facilitator simulates first, and a policy denial fails the simulation (`/verify` invalid, no tx). It also cannot invent a payment: settlement is the on-chain `transfer` the agent authorized. It CAN lie about whether the goods were delivered after a successful payment — payment settlement is on-chain and verifiable; the goods are not. |
| **Compromised owner key / passkey** | Change or remove all limits. | Nothing stops this — by design. The owner is the trust root. If the owner key is lost, the account's Default rule (and therefore management) is lost with it; keep the owner's Default rule valid forever (removing it locks the account permanently). |
| **Bugs in unaudited kit code, OZ contracts, or the network** | Cause failures the policies cannot see. | The audit scope is stated honestly in Warnings below (OZ audit covers v0.7.0 RC, not v0.8.0; the Smart Account Kit integration is unaudited; `rein-policy` is unaudited by definition). The native `spending_limit` policy adds `cached_total_spent + amount` with plain i128 addition — a limit near `i128::MAX` could overflow the sum; in this repo's release profile (`overflow-checks = true`) that panics and fails closed. |
| **Price / decimal confusion** | Quote a price in the wrong units. | The policy cannot detect it: it enforces amounts in the token's smallest units (testnet USDC, 7 decimals). A merchant quoting another token's units is a merchant-side error. |
| **Slow round trip (liveness, not safety)** | Let an auth entry expire before settlement. | x402 auth entries expire ~60s after the latest ledger (`latestLedger + 12`); a slow round trip can expire a payment before it settles. `fetchWithX402` does not retry today. The payment simply does not happen — funds stay safe. |

## Status

| Area | Status |
|---|---|
| Phase 0 — Research | Done (`docs/RESEARCH.md`) |
| Phase 1 — Policy contract + tests + testnet deploy | **Done 2026-12-10**: contracts + 76 tests green + WASM built; deployed to testnet (account `CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP`), funded with 50 USDC, live smoke test passed (approved 0.5 USDC payment + over-cap and unknown-merchant rejections). See `docs/DEPLOYMENTS.md`. Note: the Stellar CLI cannot reach testnet RPC from this VM, so deploy/smoke test go through the Node scripts (`@stellar/stellar-sdk` 17.4.0). |
| Phase 2 — Agent payments via CLI/script | **Done 2026-12-10**: reusable agent client in `agent/` (CLI + module, 16 unit tests); behaviors A–G demonstrated live on testnet through the client (approved 0.5 USDC tx `5b01dd0f...`, over-cap / unknown-merchant / disallowed-asset / over-budget / post-revoke / self-modification all rejected; budget drained to 10/10 USDC, account 39.5 USDC). One real bug found and fixed: two copies of the JS SDK broke auth — repo is now npm workspaces with a single hoisted SDK 17.4.0. See `docs/PHASE2.md`. Gate 2: **PASS**, no scope cut. |
| Phase 3 — Merchant demo + x402 | **Done 2026-12-10**: facilitator probe (rule 5) — OZ Channels and AgentSmith both `/verify` AND `/settle` a REIN smart-account payment live (OZ tx `e0c7642786490a509597bc75a8fec607e18847bf6224e76855ddc3d4f34a45e6`, AgentSmith tx `fe1f31310e5f486d2cce28f37b05cb22731a0c00b607bbaab6baebea6290795f`); x402.org cannot (fee ceiling 50,000 stroops vs REIN's ~596k cold / ~117k warm). Merchant demo API in `merchant/` + agent x402 client (`agent/src/x402.mjs`; agent suite now 27 unit tests) + self-hosted facilitator fallback (`facilitator/`, raised 1,000,000-stroop ceiling). End-to-end live: agent pays 0.50 USDC for `/api/premium` via AgentSmith (tx `23e735a999bb05666c3ea062b3ecc43d2fcfb90d8c0481639f7a811e7f7dd8d0`); over-cap `/api/vip` (2 USDC) denied with no tx hash. See `docs/PHASE3.md`. |
| Phase 4 — Docs + one-command demo | **Done 2026-12-11**: this README, `AGENTS.md`, `scripts/demo.sh` (one command: bootstrap a fresh clone, run the Phase 2 direct demo + the Phase 3 x402 end-to-end, print evidence), `docs/PHASE4.md` (clean-clone verification record). Latest demo run settled another premium payment live, tx `03dcf994ac0b63554a86c230f4ef5a5ebf24cee82797e6abbafc66bdb81711a5` (ledger 6180008). |
| Phase 5 — Dashboard | **Done 2026-12-11**: owner dashboard in `web/` (`npm run dashboard`, http://localhost:4173) — live rules/caps/budgets/remaining per agent rule, policy edits verified by on-chain read-back, allowed history from RPC transfer events + denied history from the denial log and seeded Phase 1/2/3 evidence, revoke demo on a dedicated rule (pay → revoke → denied, no tx hash). Passkey panel uses Smart Account Kit in the browser; it could not complete in the build environment (no WebAuthn authenticator — evidence in `docs/PHASE5.md`), so management auth is labelled **MOCK/demo-only** server-side testnet owner-key signing. See `docs/PHASE5.md`. |
| Phase 6 — Polish + submit prep | **Done 2026-12-11** (everything except the owner's push + DoraHacks submit): GitHub Actions CI (`.github/workflows/ci.yml` — YAML parsed and every command run locally; **not yet run on GitHub**, repo unpushed), security review of our own code (`docs/SECURITY-REVIEW.md`; fixes: dashboard CSRF/DNS-rebinding guard, loopback binds for merchant/facilitator, testnet-passphrase guard, merchant public key no longer read from the secrets file), demo video script (`docs/DEMO-VIDEO-SCRIPT.md`), ready-to-paste submission package (`docs/SUBMISSION.md`), local annotated tag `v1.0.0`. Final verification: contracts 76/76, agent 27/27, web 11/11; `./scripts/demo.sh` PASSED live (Phase 2 part honestly skipped — main-rule budget exhausted 10/10, which is the budget working; x402 premium settled tx `792be9c928b90e2c07024996195707a52ab1131f522a2e2f549b746ae0a2dfa9`, ledger 6194061; VIP denied, no tx); dashboard `/api/status` + `/api/history` verified. Owner actions remaining: push + revoke PAT, DoraHacks submit Dec 27–28, optional demo video, Didit if winning (checklist in `docs/SUBMISSION.md`). |
| MPP support | Stretch — not started |
| Sponsored fees via Relayer | Stretch — not started |
| Per-merchant limits | Stretch — not started |

Nothing is mocked in Phases 1–4: the contracts are real Soroban contracts,
the tests run against the real SDK test environment, the deployment targets
real Stellar testnet, and every transaction hash in this README is a real
testnet transaction. The one **MOCK** in Phase 5 is dashboard management
auth: it signs server-side with the gitignored testnet owner key (labelled
MOCK/demo-only in the UI and code) because the passkey flow could not
complete in the build environment — the passkey panel itself is the real
Smart Account Kit flow, and every dashboard read/write is real testnet.

## Prior art — read this before calling it novel

The core idea (contract-enforced spending limits for an AI agent) is
**not new**, and this README does not claim it is. It is already shipped by:

- **Eunomia** (formerly PRISM) — non-custodial Soroban treasury with
  per-payment cap, rolling daily limit, payee whitelist, session keys,
  x402-gated payments, instant revoke. Live on Stellar mainnet in beta.
  https://eunomia.finance/docs/
- **A-Identity** — `AgentSpendPolicy` vault: per-UTC-day cap, per-payment
  ceiling, payee allowlist, freeze switch, session key, agent pays over
  x402. Live on Stellar mainnet.
  https://github.com/geta-identity/a-identity
- **AgentWallet** (betterwallet.dev) — policy-enforced smart wallets for AI
  agents on Stellar: per-transaction limit, per-day limit, whitelisted
  protocols.
- **LumenBro Agents** — passkey smart account, agent signers gated by daily
  spend policy, x402 payments. https://agents.lumenbro.com/docs
- **JEV Policies** (Stratocaster Ventures) — OZ smart account + caps +
  allowlists + x402, settled on testnet.
  https://www.stratocaster.ventures/stellar-jev-policies/deep-dive

What REIN adds on top of that baseline: the **OpenZeppelin smart-account /
policy architecture** (passkey C-address account, agent as a restricted
delegated signer, policies attached to the account itself rather than a
separate treasury/vault), a **custom policy combining per-tx cap + merchant
allowlist + asset check** in one contract, an owner dashboard with
live budgets and allowed+denied history (per-merchant limits remain
stretch), and an open, test-first implementation
with a full A–G behavior matrix. The "already built (a lot)" list from the
hackathon (shielded pools/mixers, x402 paywalls, agent registries/
marketplaces, ZK KYC gates, proof-of-reserves, Battleship/poker clones)
does not exclude this project — but originality is judged against what
already exists, so the working product has to earn it.

## ⚠️ Warnings — read before using

- **Testnet only.** This project is built and demonstrated on Stellar
  testnet. Do not use it with real funds. (The agent client now refuses
  a non-testnet network passphrase unless `REIN_ALLOW_NON_TESTNET=1`.)
- **Dashboard is unauthenticated and localhost-only.** Management
  endpoints sign server-side with the gitignored testnet owner key
  (MOCK/demo-only auth, labelled in the UI). The server binds
  `127.0.0.1` and rejects cross-origin/rebinding requests (loopback
  `Host` + custom header required for mutations), but any process on
  your machine can still call it. Never expose port 4173. See
  `docs/SECURITY-REVIEW.md`.
- **Unaudited integration software.** The Smart Account Kit SDK, demo,
  relayer proxy, and indexer integration have not received an independent
  third-party security audit. Defects can cause unauthorized transactions,
  loss of access, or permanent asset loss. The underlying OpenZeppelin
  Stellar contracts have a separate audit whose scope is **v0.7.0 RC, not
  v0.8.0** — the deployed artifacts (v0.8.0 set) use later source revisions
  than that audit scope. Do not store or control assets you cannot afford
  to lose. (Quoted from https://github.com/stellar/smart-account-kit,
  README "Security status".) The custom `rein-policy` contract in this repo
  is unaudited by definition. One more upstream caveat, found while
  auditing the dependency: the native `spending_limit` policy computes
  `cached_total_spent + amount` with plain i128 addition, so a limit near
  `i128::MAX` can overflow the sum — in this repo's release profile
  (`overflow-checks = true`) that panics and fails closed; realistic demo
  values (~1e8 stroops) are ~30 orders of magnitude away from it. See
  `docs/ARCHITECTURE.md` ("Known limitations").
- **Lockout:** keep the owner's Default rule valid forever. Removing the
  last rule that covers calls to the account itself locks the account
  permanently (see `docs/ARCHITECTURE.md`).

## Versions (pinned)

| Component | Version | Verified |
|---|---|---|
| Stellar CLI | 30.0.1 | `stellar --version`, 2026-12-10 |
| Soroban Rust SDK (tooling) | 30.0.0 | https://developers.stellar.org/docs/networks/software-versions |
| Soroban Rust SDK (contract crates) | **28.0.0** | see deviation note below |
| `stellar-accounts` (OpenZeppelin) | 0.8.0 | latest OZ tag, verified 2026-12-10 |
| JavaScript SDK | **17.4.0 exactly** | DoraHacks Resources page pin; see note below |
| Smart Account Kit | 0.11.1 (latest) | `npm view smart-account-kit version`, 2026-12-10; v0.8.0 support shipped |
| Node | >= 22.12 (this VM: v24.22.1) | `node --version` |
| Rust | 1.99.1 stable, target `wasm32v1-none` | `cargo --version` |
| Protocol | 30 "Bell" (testnet + mainnet) | testnet RPC `getLatestLedger` → `protocolVersion: 30` |
| Testnet USDC | issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, 7 decimals | Circle docs + live Horizon check 2026-12-10; flags: `auth_required=false`, `auth_clawback_enabled=false` |

**JavaScript SDK pin (exact, not a range):** the Smart Account Kit
declares `@stellar/stellar-sdk ^17.4.0`, and that range already resolves to
**17.5.0** (verified 2026-12-10: kit 0.11.1 installs stellar-sdk 17.5.0).
The repo's `package.json` files must pin `@stellar/stellar-sdk` to exactly
`17.4.0`, the hackathon pin — never a `^` range.

**Deviation note (honest, not silent):** the brief pinned Soroban Rust SDK
30.0.0 for the contracts, but `stellar-accounts` 0.8.0 — the latest
OpenZeppelin release (verified: latest tag in
https://github.com/OpenZeppelin/stellar-contracts is v0.8.0, and its
workspace pins `soroban-sdk = "28.0.0"`) — requires SDK 28, and its
`Policy` trait is defined over SDK-28 types, so a policy contract
implementing that trait cannot be built with SDK 30. This was **proven, not
assumed**: a version-matrix spike (2026-12-10) built a probe crate with
SDK 30.0.0 + stellar-accounts 0.8.0 and it **fails to link**
(`error[E0152]: duplicate lang item panic_impl` — two copies of
soroban-sdk are linked, 30.0.0 from the probe and 28.0.0 from
stellar-accounts), while SDK 28.0.0 + 0.8.0 **builds, exit 0**. The
contract crates in `contracts/` therefore pin `soroban-sdk =28.0.0` with
`stellar-accounts =0.8.0`, exactly as the OZ docs prescribe. This is a
build-time choice only: the compiled WASM runs on Protocol 30 testnet
(the OZ v0.8.0 deployed contracts are themselves built with SDK 28 and run
on testnet today), and the build/deploy tool is still Stellar CLI 30.0.1.

**Alternative considered and rejected:** OZ `main` / `v0.9.0-rc.1` via a
git dependency — still SDK 28, but it would gain the native
`recipient_guard` policy (merchant allowlist, max 20 recipients) and a
bucket-ring spending limit (max 24 buckets). Rejected for Phase 1 because
(1) it is a pre-release, unaudited, git-pinned revision — judges building
from source get a less reproducible dependency than a crates.io release;
(2) its spending-limit semantics differ from 0.8.0 (bucket ring instead of
the history list this repo's tests and docs describe), so switching would
invalidate the tested implementation; (3) the custom `rein-policy` already
implements the allowlist following the `recipient_guard` source as its
reference pattern, so the RC buys little. If OZ publishes a
stellar-accounts release tracking SDK 30, the workspace will be re-pinned
and the change recorded here.

## How to run

### Prerequisites

| Tool | Version | Install |
|---|---|---|
| Node.js | >= 22.12 | https://nodejs.org (or your package manager) |
| npm | ships with Node | — |
| Rust (stable) | 1.99.1 used here; any recent stable works (1.100.1 verified in the Phase 4 clean-clone run) | `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \| sh -s -- -y` |
| Rust target | `wasm32v1-none` | `rustup target add wasm32v1-none` |
| `rustfmt` (for `cargo fmt`) | ships with the default rustup profile | `rustup component add rustfmt` |
| Stellar CLI | **30.0.1** | `curl -L -o stellar.tar.gz https://github.com/stellar/stellar-cli/releases/download/v30.0.1/stellar-cli-30.0.1-x86_64-unknown-linux-gnu.tar.gz && tar xzf stellar.tar.gz --no-same-owner && mv stellar ~/.cargo/bin/stellar` (Linux x86_64; other platforms: https://developers.stellar.org/docs/tools/cli) |

Make sure `~/.cargo/bin` is on PATH:

```sh
export PATH="$HOME/.cargo/bin:$PATH"
```

> `--no-same-owner` on the Stellar CLI tarball matters if you extract it
> as root inside a user-namespaced container: the tarball's entries are
> owned by uid 1001, and restoring that ownership fails with `Operation
> not permitted` on such filesystems (found in the Phase 4 clean-clone
> run). On a normal machine plain `tar xzf` works too; the flag is
> harmless there.

### Environment variables

No secrets are needed to *run* the demo from a fresh clone — the demo
generates fresh testnet identities itself (see "One demo command").
The variables below are for pointing the client at an existing
deployment, or for the OZ Channels facilitator (which needs a key).
Copy `.env.example` to `.env` to set them; `.env` is gitignored and
must never be committed.

| Variable | Default | What it does |
|---|---|---|
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint |
| `STELLAR_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` | Testnet passphrase |
| `HORIZON_URL` | `https://horizon-testnet.stellar.org` | Horizon endpoint |
| `FRIENDBOT_URL` | `https://friendbot.stellar.org` | Testnet XLM faucet |
| `USDC_ISSUER` | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` | Testnet USDC issuer |
| `USDC_CONTRACT` | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` | Testnet USDC SAC |
| `USDC_DECIMALS` | `7` | Testnet USDC decimals |
| `REIN_ACCOUNT_CONTRACT_ID` | from `scripts/.deploy-state.json` | Smart account contract |
| `REIN_POLICY_CONTRACT_ID` | from deploy state | rein-policy contract |
| `SPENDING_LIMIT_POLICY_CONTRACT_ID` | from deploy state | spending-limit policy contract |
| `REIN_AGENT_RULE_ID` | from deploy state | Agent rule to pay under |
| `REIN_X402_RULE_ID` | from deploy state (`x402` block) | x402 rule to pay under |
| `REIN_POLICY_V2_CONTRACT_ID` | from deploy state | rein-policy v2 (x402) contract |
| `REIN_MERCHANT` | derived from deploy identities | Demo merchant public key |
| `AGENT_SECRET_KEY` / `OWNER_SECRET_KEY` | from `scripts/.deploy-identities.json` | **Testnet only.** The agent key is untrusted by design; never print or commit either key. |
| `REIN_FACILITATOR_URL` | `https://testnet.agentsmith.xyz/facilitator` | x402 facilitator for the merchant |
| `REIN_FACILITATOR_API_KEY` | — (none needed for AgentSmith) | Throwaway testnet key for OZ Channels, from https://channels.openzeppelin.com/testnet/gen |
| `PORT` | `3000` | Merchant demo port |
| `REIN_DASHBOARD_PORT` / `REIN_DASHBOARD_HOST` | `4173` / `127.0.0.1` | Dashboard bind (keep on localhost: management endpoints are unauthenticated demo-only) |
| `REIN_DENIAL_LOG` | `web/.payment-history.jsonl` | Append-only denial-history JSONL shared by dashboard/agent/merchant (gitignored) |
| `REIN_HISTORY_START_LEDGER` | latest − 15,000 | First ledger scanned for allowed-payment history events |
| `REIN_PASSKEY_ACCOUNT_WASM_HASH` / `REIN_PASSKEY_WEBAUTHN_VERIFIER` / `REIN_PASSKEY_RELAYER_URL` | Smart Account Kit testnet deployment | Public passkey-panel config (see `web/src/chain.mjs`) |
| `E2E_RESULTS_FILE` | `/tmp/x402-probe/e2e-results.json` | Where the e2e demo writes its evidence JSON |
| `NODE_USE_ENV_PROXY` | — | Set to `1` when running Node against the facilitators: Node's `fetch` bypasses proxy env vars otherwise (found in Phase 3 — the first probe died on `HeadersTimeoutError` for exactly this reason) |

### Install

Install the JavaScript dependencies **once, at the repo root** (the
repo is an npm workspaces monorepo — `agent`, `scripts`, `merchant`,
`facilitator`, `web` — and `@stellar/stellar-sdk` 17.4.0 is hoisted once to
the root `node_modules`). Never install the SDK inside a subdirectory:
two copies of the SDK break smart-account auth (js-xdr objects from one
copy fail the other copy's type checks — found and proven in Phase 2,
see `docs/PHASE2.md`).

```sh
npm install   # at the repo root
```

### Build

```sh
cd contracts && stellar contract build
```

> Plain `cargo build --target wasm32v1-none` **fails** for these crates:
> soroban-sdk 28's build script requires the
> `SOROBAN_SDK_BUILD_SYSTEM_SUPPORTS_SPEC_SHAKING_V2` env var, which only
> the Stellar CLI sets. Always build contracts with `stellar contract
> build`. Unit tests are unaffected (host target).

### Test

```sh
cd contracts && cargo test        # 76 unit tests green
cd ../agent && npm test            # 27 unit tests (offline)
cd ../web && npm test              # 11 unit tests (budget math + history)
```

Runs all contract unit tests — 76 tests green (rein-policy 45,
rein-account 14, spending-limit-policy 17): behaviors A–G plus edge cases
(exact cap / exact remaining budget, zero/negative amounts, replay
accounting, concurrent payments racing the budget, window rollover,
integer overflow, TTL handling, no-event-on-payment-path, history
capacity). See `contracts/rein-policy/src/test.rs`.

Lint/format (whatever is configured — there is no JS formatter
configured in this repo: Prettier was evaluated in Phase 6 and would
reformat 25–29 files, i.e. whole-codebase churn, so the gap is
documented instead of silently reformatting; `cargo clippy` was not
run — not installed for the active toolchain. The checks are
`node --check` per workspace and `cargo fmt` for Rust; CI
(`.github/workflows/ci.yml`) runs all of them plus the full test
suites and `stellar contract build` — validated locally, not yet run
on GitHub):

```sh
cd agent && npm run check          # node --check on every agent source file
cd ../merchant && npm run check
cd ../facilitator && npm run check
cd ../web && npm run check
cd ../contracts && cargo fmt --check   # run from inside contracts/ (the root Cargo.toml is a virtual manifest)
```

### Deploy (testnet)

```sh
node scripts/deploy.mjs            # full deploy (fund + upload + deploy + wire)
node scripts/deploy.mjs --skip-fund
node scripts/fund-account.mjs 10   # fund the account with 10 testnet USDC via the DEX
node scripts/add-x402-rule.mjs     # add the x402 rule (rein-policy v2 only)
```

`deploy.mjs` creates fresh testnet identities (or reuses them), funds
each via Friendbot (10,000 XLM), uploads the three wasms, deploys
rein-policy, spending-limit-policy, and rein-account, wires the agent
rule, and verifies the policy data by reading it back. Deploy state
(contract IDs, tx hashes) is recorded in the gitignored
`scripts/.deploy-state.json`; `node scripts/write-deployments.mjs`
renders the Phase 1 section of `docs/DEPLOYMENTS.md` from it. The
Stellar CLI cannot reach testnet RPC from this VM, so deployment goes
through this Node script (`@stellar/stellar-sdk` 17.4.0). See
`docs/DEPLOYMENTS.md` for the deployed IDs. Re-running resumes from
state; delete `.deploy-state.json` to redeploy from scratch.

### One demo command

```sh
./scripts/demo.sh
```

This is **the** demo — one command, from a fresh clone, with no manual
steps hidden. It runs, in order:

1. Prerequisite checks (Node >= 22, npm, cargo, Stellar CLI).
2. `npm install` at the repo root.
3. `stellar contract build` (only if the wasms are missing).
4. **Bootstrap** (only when `scripts/.deploy-state.json` does not
   exist): `deploy.mjs` (fresh identities + deploy + main agent rule),
   `fund-account.mjs 10` (10 testnet USDC via the DEX, plus the demo
   merchant's USDC trustline — without it the SAC `balance()` traps with
   Contract #13 and the premium payment cannot credit the merchant),
   `add-x402-rule.mjs` (x402 rule, rein-policy v2 only).
5. **Phase 2 direct payments** — `agent/demo.mjs`: approved 0.5 USDC
   payment (real tx hash), over-cap 2 USDC denial, unknown-merchant
   denial.
6. **Phase 3 x402 end-to-end** — starts the merchant on
   `http://localhost:3000`, runs `scripts/e2e-x402.mjs`: free route 200,
   premium without payment 402, premium paid 0.50 USDC via
   `fetchWithX402` (200 + `PAYMENT-RESPONSE` with the settle tx hash),
   VIP 2 USDC denied (over the 1 USDC cap, no tx hash); then stops the
   merchant.
7. Prints an evidence summary (contract IDs, settle tx hash, denial
   shape) and exits 0 only if every part that ran passed.

**What it spends:** 1.00 testnet USDC per full run (0.5 direct + 0.5
x402). Each rule has its own 10 USDC rolling daily budget, so ~20 full
runs fit in a fresh deployment before the rolling window must move.

**When a budget is exhausted** the demo says so and adapts honestly
instead of faking a payment: the Phase 2 part is skipped with a note
(the budget working is the point), and for the x402 part a fresh x402
rule is created once (`add-x402-rule.mjs --force`). Flags:
`--skip-bootstrap`, `--skip-phase2`, `--fresh-x402-rule`.

**Verified from a clean clone:** see `docs/PHASE4.md` — the demo was
run from a pristine directory with a fresh HOME and fresh caches,
following only this README, and passed end to end (fresh identities,
fresh deployment, fresh funding, fresh x402 rule).

### Agent client (Phase 2)

```sh
node agent/src/cli.mjs status
node agent/src/cli.mjs pay --to <G-address> --amount 0.5
node agent/src/cli.mjs pay --to <G-address> --amount 0.5 --json
node agent/src/cli.mjs prepare-stranger
cd agent && npm test   # 27 unit tests (offline)
```

Full docs: `agent/README.md`. Live A–G evidence: `docs/PHASE2.md`.

### x402 merchant demo (Phase 3, manual)

```sh
# Terminal 1 — the merchant (defaults to the AgentSmith testnet
# facilitator, no key needed; see merchant/src/server.mjs for the OZ
# Channels option and the self-hosted fallback).
NODE_USE_ENV_PROXY=1 node merchant/src/server.mjs

# Terminal 2 — the end-to-end run: free route (200), premium without
# payment (402), premium paid via fetchWithX402 (200 + settle tx),
# VIP over the 1 USDC cap (denied, no tx hash). Spends 0.50 USDC
# from the x402 rule's budget.
NODE_USE_ENV_PROXY=1 node scripts/e2e-x402.mjs http://localhost:3000
```

Live evidence: `docs/PHASE3.md`. The self-hosted facilitator
(`facilitator/`, raised 1,000,000-stroop fee ceiling) is the fallback
if the hosted facilitators are unreachable: start it with
`REIN_FACILITATOR_SECRET=<throwaway testnet key> PORT=4100 node
facilitator/src/server.mjs` and point the merchant at
`REIN_FACILITATOR_URL=http://localhost:4100`.

### Owner dashboard (Phase 5)

```sh
npm run dashboard   # builds the passkey bundle, serves http://localhost:4173
# On a proxied VM: NODE_USE_ENV_PROXY=1 npm run dashboard
```

Live per-rule caps, rolling budgets and remaining headroom; owner policy
edits (cap, budget, merchant allowlist) submitted through account
self-auth and verified by reading policy data back; payment history
(allowed = RPC transfer events with real tx hashes, denied = denial log
+ seeded Phase 1/2/3 evidence, no tx hashes); a revoke demo on a
dedicated rule. The passkey panel runs the real Smart Account Kit
create/connect flow in the browser for a separate passkey wallet;
dashboard management auth is **MOCK/demo-only** (server-side testnet
owner key, localhost only) — see `docs/PHASE5.md` for the passkey
verdict, live evidence tx hashes, and limitations.

## Behavior matrix (each has a test AND, from Phase 2, a testnet demo)

| ID | Behavior | Expected | Live evidence (Phase 2) |
|---|---|---|---|
| A | Approved merchant + within caps + budget left | Succeeds | tx `5b01dd0f128cd57322434b48f70af5967cbc5f1c73f98b6b44b080aee6387418` |
| B | Unknown merchant | Rejected (`MerchantNotAllowed`, 3302) | Rejected, `Error(Auth, InvalidAction)`, no tx |
| C | Amount > per-tx cap | Rejected (`PerTxCapExceeded`, 3301) | Rejected, `Error(Auth, InvalidAction)`, no tx |
| D | Cumulative spend > daily budget | Rejected (`SpendingLimitExceeded`, 3221); budget resets as the rolling window moves | 9 × 1 USDC succeeded, 10th rejected; `cached_total_spent` 10/10 USDC; reset proven in unit tests (live reset needs ~24h) |
| E | Disallowed asset | Rejected (`AssetNotAllowed`, 3303) | Rejected, `Error(Auth, InvalidAction)`, no tx (native XLM SAC) |
| F | After revoke (agent rule/signer/policy removed) | Rejected (authorization fails) | Second rule (id 3) revoked; payment after revoke rejected; main rule id 2 intact |
| G | Agent tries to change policy | Rejected (cannot authorize account management) | Rejected, `Error(Auth, InvalidAction)`; cap still 1 USDC |

The x402 end-to-end (Phase 3) re-proves A and C through the merchant:
premium 0.50 USDC paid, tx
`23e735a999bb05666c3ea062b3ecc43d2fcfb90d8c0481639f7a811e7f7dd8d0`
(ledger 6179719); VIP 2.00 USDC denied with no tx hash. The Phase 4
demo run settled another premium payment, tx
`03dcf994ac0b63554a86c230f4ef5a5ebf24cee82797e6abbafc66bdb81711a5`
(ledger 6180008).

See `docs/PHASE2.md` for the full evidence table and the honest note
on denial attribution: the live error text is generic, so the specific
policy is attributed by construction and proven by the unit tests.

## Deployed contracts & sample transactions (Stellar testnet)

All IDs and hashes below are real and verifiable in Stellar Lab /
Horizon. Full record: `docs/DEPLOYMENTS.md`.

| Contract | Contract ID |
|---|---|
| `rein-account` (OZ smart account) | `CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP` |
| `rein-policy` v1 (per-tx cap + merchant allowlist) | `CCH6TG4JIZ2D5JZLJYH3QABRDBXN36ZZWR4BDDWVQ3GWUDD24CPHXKJX` |
| `rein-policy` v2 (v1 + rolling daily budget, no event on the payment path) | `CBZ4SJU7K6ZJ64GJTIU4MWWSU55YHC5CEPPDXHEIZZQ6VV5U2KU6GDHY` |
| `spending-limit-policy` (OZ native `spending_limit`) | `CCRZ7MFWYVYD3GWFBIIKXBH4PJQXCGGMXAJ3FSFMVTFOVBRNGJFUITY7` |

| Sample transaction | Hash | Ledger |
|---|---|---|
| Phase 1 smoke test: approved 0.5 USDC | `fc584c85a725013482c654006fd6e2fa3440095b1a588bfe91bbf724515dbb4b` | 6178609 |
| Phase 2 A: approved 0.5 USDC via the agent client | `5b01dd0f128cd57322434b48f70af5967cbc5f1c73f98b6b44b080aee6387418` | 6178946 |
| Phase 3: OZ Channels `/settle` a smart-account payment | `e0c7642786490a509597bc75a8fec607e18847bf6224e76855ddc3d4f34a45e6` | 6179663 |
| Phase 3: AgentSmith `/settle` a smart-account payment | `fe1f31310e5f486d2cce28f37b05cb22731a0c00b607bbaab6baebea6290795f` | 6179661 |
| Phase 3 e2e: premium 0.50 USDC paid via `fetchWithX402` | `23e735a999bb05666c3ea062b3ecc43d2fcfb90d8c0481639f7a811e7f7dd8d0` | 6179719 |
| Phase 4 demo: premium 0.50 USDC paid via `./scripts/demo.sh` | `03dcf994ac0b63554a86c230f4ef5a5ebf24cee82797e6abbafc66bdb81711a5` | 6180008 |
| Phase 6 final demo: premium 0.50 USDC paid via `./scripts/demo.sh` | `792be9c928b90e2c07024996195707a52ab1131f522a2e2f549b746ae0a2dfa9` | 6194061 |

Demo wiring (live deployment): owner `GA67ZBL6KLSPMZMOQBKMXGIELNXIJBIY7N3EKQIHJTAEBNCKE4FBKFMM`
(Default rule id 0), agent
`GDRZUB7GWB7AHQKS4NUQFIVSUSCOJLQIQMD2BZJ7BGQ6HRPESAKWQUB6`
(main rule id 2, cap 1 USDC, budget 10 USDC / 17,280 ledgers;
x402 rule id 5, rein-policy v2 only), merchant
`GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7`.

## License

Apache-2.0 (see `LICENSE`). Default per the project brief; swappable if
the owner chooses MIT. Third-party code: OpenZeppelin Contracts for Stellar
is used as a library dependency (`stellar-accounts` 0.8.0, MIT) and its
public example patterns are followed with attribution in the contract
sources and in `docs/ARCHITECTURE.md`. The Passkey Guestbook / Agent
Wallet walkthrough patterns it builds on are OZ documentation, not copied
code.

## Layout

```
contracts/          Soroban workspace (Rust, SDK 28 + stellar-accounts 0.8.0)
  rein-policy/      Custom Policy: per-tx cap + merchant allowlist + asset check + rolling daily budget; NO event on the payment path (see README)
  rein-account/     Thin OZ smart-account contract (Default rule, __check_auth)
  spending-limit-policy/  Thin wrapper around OZ native spending_limit policy
agent/              Agent client (Phase 2) + x402 client (Phase 3: x402.mjs)
merchant/           Merchant demo API (Phase 3: x402 paywall, /api/premium + /api/vip)
facilitator/        Self-hosted x402 facilitator, raised fee ceiling (Phase 3 fallback)
web/                Owner dashboard (Phase 5: live policy/budget/history,
                    passkey panel, revoke demo; MOCK/demo-only owner-key auth)
scripts/            deploy.mjs, deploy-rein-policy-v2.mjs, add-x402-rule.mjs,
                    demo-headroom.mjs, demo.sh (one-command demo),
                    smart-account-auth.mjs, fund-account.mjs,
                    smoke-test.mjs, write-deployments.mjs, e2e-x402.mjs
docs/               ARCHITECTURE.md, RESEARCH.md, DEPLOYMENTS.md,
                    PHASE2.md, PHASE3.md, PHASE4.md, PHASE5.md,
                    SECURITY-REVIEW.md, DEMO-VIDEO-SCRIPT.md, SUBMISSION.md
.github/workflows/  CI (contracts + JS; validated locally, not yet run on GitHub)
```
