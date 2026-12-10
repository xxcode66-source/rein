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
flowchart TD
    Owner["Owner\n(passkey / Delegated key)"] -->|Default rule: management only| Acct["rein-account\nOZ Smart Account (C-address)"]
    Agent["Agent\n(Ed25519 key, untrusted)"] -->|CallContract(USDC) rule| Acct
    Acct -->|__check_auth| SL["spending-limit-policy\n(native OZ: daily budget, rolling 24h)\nmain rule only — emits an event,\nso it must stay off x402 rules"]
    Acct -->|__check_auth| RP["rein-policy v2 (custom)\nper-tx cap + merchant allowlist + asset check\n+ rolling daily budget; NO event on the\npayment path"]
    Acct -->|transfer| USDC["Testnet USDC SAC\nCBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"]
    USDC --> Merchant["Merchant\n(x402 / MPP endpoint, Phase 3)"]
```

Enforcement happens in the Soroban runtime inside `__check_auth`, when a
payment is authorized — not in the client and not in the facilitator.
A policy panic fails the whole authorization, so the transaction never
executes. For x402, the facilitator's simulation is where a denial
surfaces, and a denied attempt creates **no on-chain transaction** (the
dashboard records denials from facilitator/server responses).

## Status

| Area | Status |
|---|---|
| Phase 0 — Research | Done (`docs/RESEARCH.md`) |
| Phase 1 — Policy contract + tests + testnet deploy | **Done 2026-12-10**: contracts + 76 tests green + WASM built; deployed to testnet (account `CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP`), funded with 50 USDC, live smoke test passed (approved 0.5 USDC payment + over-cap and unknown-merchant rejections). See `docs/DEPLOYMENTS.md`. Note: the Stellar CLI cannot reach testnet RPC from this VM, so deploy/smoke test go through the Node scripts (`@stellar/stellar-sdk` 17.4.0). |
| Phase 2 — Agent payments via CLI/script | **Done 2026-12-10**: reusable agent client in `agent/` (CLI + module, 16 unit tests); behaviors A–G demonstrated live on testnet through the client (approved 0.5 USDC tx `5b01dd0f...`, over-cap / unknown-merchant / disallowed-asset / over-budget / post-revoke / self-modification all rejected; budget drained to 10/10 USDC, account 39.5 USDC). One real bug found and fixed: two copies of the JS SDK broke auth — repo is now npm workspaces with a single hoisted SDK 17.4.0. See `docs/PHASE2.md`. Gate 2: **PASS**, no scope cut. |
| Phase 3 — Merchant demo + x402 | **Done 2026-12-10**: facilitator probe (rule 5) — OZ Channels and AgentSmith both `/verify` AND `/settle` a REIN smart-account payment live (OZ tx `e0c7642786490a509597bc75a8fec607e18847bf6224e76855ddc3d4f34a45e6`, AgentSmith tx `fe1f31310e5f486d2cce28f37b05cb22731a0c00b607bbaab6baebea6290795f`); x402.org cannot (fee ceiling 50,000 stroops vs REIN's ~596k cold / ~117k warm). Merchant demo API in `merchant/` + agent x402 client (`agent/src/x402.mjs`, 23 unit tests) + self-hosted facilitator fallback (`facilitator/`, raised 1,000,000-stroop ceiling). End-to-end live: agent pays 0.50 USDC for `/api/premium` via AgentSmith (tx `23e735a999bb05666c3ea062b3ecc43d2fcfb90d8c0481639f7a811e7f7dd8d0`); over-cap `/api/vip` (2 USDC) denied with no tx hash. See `docs/PHASE3.md`. |
| Phase 4 — Docs + one-command demo | Partial (README/AGENTS.md exist; demo script is Phase 2+) |
| Phase 5 — Dashboard | Not started |
| Phase 6 — Polish + submit | Not started (submit Dec 27–28) |
| MPP support | Stretch — not started |
| Sponsored fees via Relayer | Stretch — not started |
| Per-merchant limits | Stretch — not started |

Nothing is mocked in Phase 1: the contracts are real Soroban contracts,
the tests run against the real SDK test environment, and the deployment
targets real Stellar testnet. Anything mocked in later phases will be
labeled **MOCK** here and in code.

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
allowlist + asset check** in one contract, per-merchant limits and an
agent-payments dashboard (stretch), and an open, test-first implementation
with a full A–G behavior matrix. The "already built (a lot)" list from the
hackathon (shielded pools/mixers, x402 paywalls, agent registries/
marketplaces, ZK KYC gates, proof-of-reserves, Battleship/poker clones)
does not exclude this project — but originality is judged against what
already exists, so the working product has to earn it.

## ⚠️ Warnings — read before using

- **Testnet only.** This project is built and demonstrated on Stellar
  testnet. Do not use it with real funds.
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
Phase 5's `package.json` must pin `@stellar/stellar-sdk` to exactly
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

Prereqs: Rust stable + `wasm32v1-none` target, Stellar CLI 30.0.1,
Node >= 22.12. Ensure `~/.cargo/bin` is on PATH:

```sh
export PATH="$HOME/.cargo/bin:$PATH"
```

Install the JavaScript dependencies **once, at the repo root** (the
repo is an npm workspaces monorepo — `agent`, `scripts`, `merchant`,
`facilitator` — and `@stellar/stellar-sdk` 17.4.0 is hoisted once to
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
cd contracts && cargo test
```

Runs all contract unit tests — 76 tests green (rein-policy 45,
rein-account 14, spending-limit-policy 17): behaviors A–G plus edge cases
(exact cap / exact remaining budget, zero/negative amounts, replay
accounting, concurrent payments racing the budget, window rollover,
integer overflow, TTL handling, no-event-on-payment-path, history
capacity). See `contracts/rein-policy/src/test.rs`.

### Deploy (testnet)

```sh
node scripts/deploy.mjs
```

Deploys `rein-policy`, `spending-limit-policy`, and `rein-account` to
testnet, wires the agent rule, and verifies the policy data by reading it
back. Deploy state (contract IDs, tx hashes) is recorded in the
gitignored `scripts/.deploy-state.json`; `node scripts/write-deployments.mjs`
renders `docs/DEPLOYMENTS.md` from it. The Stellar CLI cannot reach testnet
RPC from this VM, so deployment goes through this Node script
(`@stellar/stellar-sdk` 17.4.0). See `docs/DEPLOYMENTS.md` for the deployed IDs.

### Demo (one command — Phase 2+)

```sh
./scripts/demo.sh
```

Runs `agent/demo.mjs`: one approved payment, one over-cap denial, one
unknown-merchant denial. Each run spends 0.5 USDC of the daily budget.
Note: after the Phase 2 live run the main rule's budget is exhausted
(10/10 USDC) until the rolling window moves (~Dec 11), so the demo's
approved payment will be denied until then — that is the budget
working, not a demo bug. See `docs/PHASE2.md`.

### Agent client (Phase 2)

```sh
node agent/src/cli.mjs status
node agent/src/cli.mjs pay --to <G-address> --amount 0.5
node agent/src/cli.mjs pay --to <G-address> --amount 0.5 --json
node agent/src/cli.mjs prepare-stranger
cd agent && npm test   # 23 unit tests (offline)
```

Full docs: `agent/README.md`. Live A–G evidence: `docs/PHASE2.md`.

### x402 merchant demo (Phase 3)

```sh
# Terminal 1 — the merchant (defaults to the AgentSmith testnet
# facilitator, no key needed; see merchant/src/server.mjs for the OZ
# Channels option and the self-hosted fallback).
NODE_USE_ENV_PROXY=1 node merchant/src/server.mjs

# Terminal 2 — the end-to-end run: free route (200), premium without
# payment (402), premium paid via fetchWithX402 (200 + settle tx),
# VIP over the 1 USDC cap (denied, no tx hash). Spends 0.50 USDC
# from x402 rule 5's budget.
NODE_USE_ENV_PROXY=1 node scripts/e2e-x402.mjs http://localhost:3000
```

Live evidence: `docs/PHASE3.md`. The self-hosted facilitator
(`facilitator/`, raised 1,000,000-stroop fee ceiling) is the fallback
if the hosted facilitators are unreachable: start it with
`REIN_FACILITATOR_SECRET=<throwaway testnet key> PORT=4100 node
facilitator/src/server.mjs` and point the merchant at
`REIN_FACILITATOR_URL=http://localhost:4100`.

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

See `docs/PHASE2.md` for the full evidence table and the honest note
on denial attribution: the live error text is generic, so the specific
policy is attributed by construction and proven by the unit tests.

## Threat model (short — full version in `docs/ARCHITECTURE.md`)

Protects against: a prompt-injected / buggy / malicious agent draining
more than the daily budget; the agent paying unknown merchants or in
unapproved assets; the agent raising its own limits; replayed
authorizations (host nonce + expiry + account-bound digest).
Does **not** protect against: a compromised owner key (the owner is the
trust root); an allowlisted merchant turning malicious (remove it — the
owner can, instantly); bugs in unaudited kit code or the network itself.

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
web/                Dashboard (Phase 5)
scripts/            deploy.mjs, smart-account-auth.mjs, fund-account.mjs,
                  smoke-test.mjs, write-deployments.mjs, e2e-x402.mjs (demo.sh: Phase 2+)
docs/               ARCHITECTURE.md, RESEARCH.md, DEPLOYMENTS.md, PHASE2.md, PHASE3.md
```
