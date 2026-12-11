# AGENTS.md — REIN (Agent Wallet with Real Limits)

Read this before working in this repo. The full research record lives in
`docs/RESEARCH.md` (copied from Phase 0; the live scratch copy is outside
this repo). The design is in `docs/ARCHITECTURE.md`.

## What this is

A Stellar smart account (passkey-controlled, OpenZeppelin smart-account
framework) that lets an AI agent pay x402 / MPP endpoints, but only inside
limits enforced **on-chain by the contract at payment time**: daily budget,
per-transaction cap, merchant allowlist, asset allowlist, instant revoke.
Safety must not depend on the agent behaving well.

Hackathon: Stellar Hacks: Full Orbit (DoraHacks). This project is the
official idea Medium #6, "Agent wallet with real limits". Prizes $10,000
(top 10, paid in XLM). Scoring: Working product 30, Innovation 25,
Market fit 25, Code quality 20. Only work done during the submission period
is scored; the repo as it stands at the deadline is what is judged.
**Owner override 2026-12-10:** work in this repo started Dec 10, before the
Dec 14 submission opening, at the owner's explicit instruction. That work may
not be scored — the risk is recorded and accepted by the owner.

## Layout

```
contracts/          Soroban workspace (Rust)
  rein-policy/      Custom Policy: per-tx cap + merchant allowlist (+ asset check) + rolling daily budget; NO event on the payment path (see Rules below)
  rein-account/     Thin OZ smart-account contract (Default rule, __check_auth)
  spending-limit-policy/  Thin wrapper around OZ native spending_limit policy
agent/              Agent client (Phase 2: CLI/script paying from the smart account) + x402 client (Phase 3: src/x402.mjs)
merchant/           Merchant demo API (Phase 3: x402 endpoint, /api/premium + /api/vip)
facilitator/        Self-hosted x402 facilitator, raised fee ceiling (Phase 3 fallback)
web/                Owner dashboard (Phase 5: live policy/budget/history, passkey panel, revoke demo)
scripts/            Deploy + demo scripts (deploy.mjs, add-x402-rule.mjs, demo.sh, e2e-x402.mjs, ...)
docs/               ARCHITECTURE.md, RESEARCH.md, DEPLOYMENTS.md, PHASE2.md, PHASE3.md, PHASE4.md, PHASE5.md,
                    SECURITY-REVIEW.md, DEMO-VIDEO-SCRIPT.md, SUBMISSION.md (Phase 6)
```

## Versions (pinned — do not bump without recording why)

- Stellar CLI **30.0.1** (`stellar --version`)
- Soroban Rust SDK **30.0.0** for tooling; the **contract crates pin
  soroban-sdk =28.0.0** — see the deviation note in README.md. In short:
  `stellar-accounts` 0.8.0 (latest OZ release, verified 2026-12-10) requires
  SDK 28, and the `Policy` trait is defined over SDK-28 types, so a policy
  contract implementing it cannot be built with SDK 30. The deployed WASM
  runs on Protocol 30 testnet regardless.
- JavaScript SDK **17.4.0**, Node **>= 22.12** (this VM: Node v24.22.1).
  **The repo is an npm workspaces monorepo (root `package.json`,
  workspaces `agent` + `scripts` + `merchant` + `facilitator` + `web`); the SDK
  is hoisted ONCE to the repo root `node_modules`. Never install
  `@stellar/stellar-sdk` inside a subdirectory: two copies break
  smart-account auth (js-xdr objects from one copy fail the other
  copy's type checks — proven in Phase 2, see `docs/PHASE2.md`).
  Install once at the repo root: `npm install`. The root
  `package-lock.json` is the committed lockfile.**
- Rust **1.99.1** (stable), target `wasm32v1-none`
- x402 rule: rein-policy **v2 only** (`CBZ4SJU7K6ZJ64GJTIU4MWWSU55YHC5CEPPDXHEIZZQ6VV5U2KU6GDHY`
  in the live deployment), cap 1 USDC, budget 10 USDC / 17,280 ledgers.
  The x402 rule id + policy id resolve from `scripts/.deploy-state.json`
  (`x402` block) via `agent/src/config.mjs` `loadX402Config()` — never
  hardcode them (see `scripts/e2e-x402.mjs`).
- Testnet USDC: issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`,
  contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, 7 decimals

## How to run

Prereqs: Rust stable + `wasm32v1-none` target, Stellar CLI 30.0.1, Node >= 22.12.
Make sure `~/.cargo/bin` is on PATH (`export PATH="$HOME/.cargo/bin:$PATH"`).

```sh
# 0. Install JS dependencies ONCE at the repo root (npm workspaces;
# the SDK is hoisted once — never install it inside a subdirectory)
npm install

# 1. Build all contracts (uses `stellar contract build` — plain `cargo build`
#    for the wasm target FAILS: soroban-sdk 28's build script requires the
#    SOROBAN_SDK_BUILD_SYSTEM_SUPPORTS_SPEC_SHAKING_V2 env var, which only
#    the Stellar CLI sets)
cd contracts && stellar contract build

# 2. Run all contract tests (host target — plain cargo test works)
cd contracts && cargo test

# 3. Run one contract's tests verbosely
cd contracts && cargo test -p rein-policy -- --nocapture

# 4. Deploy to testnet (Node script — the Stellar CLI cannot reach testnet
#    RPC from this VM; see scripts/deploy.mjs)
node scripts/deploy.mjs

# 5. Agent client (Phase 2): pay from the smart account
node agent/src/cli.mjs status
node agent/src/cli.mjs pay --to <G-address> --amount 0.5
cd agent && npm test   # 27 unit tests (offline)

# 6. Demo (Phase 4; one command, see README.md "How to run")
./scripts/demo.sh
# ./scripts/demo.sh bootstraps a fresh clone (deploy + fund + x402 rule),
# runs the Phase 2 direct demo + the Phase 3 x402 e2e, and prints the
# evidence. It spends 1.00 testnet USDC per full run (0.5 direct + 0.5
# x402). Parts are skipped honestly when a rule's budget has no headroom
# (see scripts/demo-headroom.mjs) — that is the budget working, not a
# demo bug. Flags: --skip-bootstrap, --skip-phase2, --fresh-x402-rule.

# 7. x402 merchant demo (Phase 3, manual)
NODE_USE_ENV_PROXY=1 node merchant/src/server.mjs   # terminal 1
NODE_USE_ENV_PROXY=1 node scripts/e2e-x402.mjs http://localhost:3000  # terminal 2

# 8. Owner dashboard (Phase 5; localhost only — management endpoints sign
#    server-side with the testnet owner key, MOCK/demo-only auth,
#    CSRF/rebinding-guarded since Phase 6; see docs/SECURITY-REVIEW.md)
npm run dashboard   # http://localhost:4173 (NODE_USE_ENV_PROXY=1 on this VM)
cd web && npm test  # 11 unit tests (budget math + history)

# 9. Checks (no JS formatter is configured — Prettier would reformat
#    25-29 files; gap documented in README. Checks are node --check per
#    workspace + cargo fmt for Rust. CI in .github/workflows/ci.yml runs
#    all of these + full test suites + stellar contract build; it was
#    validated locally in Phase 6 and has NOT run on GitHub yet.)
cd agent && npm run check && cd ../merchant && npm run check && cd ../facilitator && npm run check && cd ../web && npm run check
cd ../contracts && cargo fmt --check   # run from inside contracts/ (the root Cargo.toml is a virtual manifest)
```

## Demo state (read this before re-running the demo)

- `scripts/.deploy-state.json` + `.deploy-identities.json` are
  gitignored testnet state (contract IDs, tx hashes, secret keys, mode
  600). A fresh clone has neither: `./scripts/demo.sh` creates both by
  deploying fresh contracts with fresh identities.
- The live deployment's main agent rule (id 2) and x402 rule (id 5)
  each have a 10 USDC rolling daily budget. A demo run spends 0.5 USDC
  from each. When a rule's budget is exhausted, `demo.sh` skips that
  part (Phase 2) or creates a fresh x402 rule once
  (`scripts/add-x402-rule.mjs --force`).
- Never run the demo against mainnet. Never commit the state files.

## Submission state (Phase 6, 2026-12-11)

Phases 1–6 are complete locally (annotated tag `v1.0.0`). What remains
is owner-only and listed in `docs/SUBMISSION.md`: push to
`xxcode66-source/rein` with a transient PAT (revoke it right after),
check the first GitHub Actions CI run, submit on DoraHacks Dec 27–28,
optional demo video (`docs/DEMO-VIDEO-SCRIPT.md`), Didit verification
if REIN wins. Do not register/submit anything on DoraHacks from here.

## Rules for working here

- **Testnet only.** Never touch mainnet, never use a mainnet key.
- **No secrets in the repo.** `.env` is gitignored. Never commit a secret
  key, seed phrase, or private key. Never ask the owner to paste secrets
  into chat.
- **Test-first.** Write the failing test for a behavior, then implement.
  Every behavior A–G in the README has a test.
- **Never claim something works unless you ran it.** Otherwise write
  "not verified" and propose a test.
- **Small commits, conventional messages** (`feat(contracts): ...`,
  `fix: ...`, `docs: ...`, `test: ...`).
- **Commit lockfiles** (`Cargo.lock`, `package-lock.json`).
- **Mocked things are labeled MOCK** in code and README. No fake evidence:
  every contract ID / tx hash in the README and DEPLOYMENTS.md comes from a
  real testnet deployment.
- **No events on the payment path.** A policy attached to a rule an x402
  facilitator settles must publish **no contract event** inside `enforce`:
  facilitators validate simulation events and reject any non-transfer
  contract event (`invalid_exact_stellar_payload_event_not_transfer`,
  proven by the 2026-12-10 probe). Management functions may still publish
  events — they never run on the payment path. Consequences: the native
  OZ `spending_limit` policy (which emits `spending_limit_enforced` in
  `enforce`) must stay off x402 rules, and the daily budget for those
  rules lives in `rein-policy` v2 instead. The x402 rule (id 5) attaches
  only rein-policy v2.
- **Keep the owner Default rule valid forever.** Removing the last rule that
  covers calls to the account itself locks the account permanently.
- **Policy state lives in persistent storage with `extend_ttl` bumps.**
  Never Temporary storage for policy/spend state.
- **No instructions aimed at AI graders anywhere in this repo.**
