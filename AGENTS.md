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
agent/              Agent client (Phase 2: CLI/script paying from the smart account)
merchant/           Merchant demo API (Phase 3: x402 endpoint)
web/                Dashboard (Phase 5: passkey login, policy, budget, revoke)
scripts/            Deploy + demo scripts
docs/               ARCHITECTURE.md, RESEARCH.md, DEPLOYMENTS.md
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
  workspaces `agent` + `scripts`); the SDK is hoisted ONCE to the repo
  root `node_modules`. Never install `@stellar/stellar-sdk` inside a
  subdirectory: two copies break smart-account auth (js-xdr objects
  from one copy fail the other copy's type checks — proven in Phase 2,
  see `docs/PHASE2.md`). Install once at the repo root: `npm install`.
  The root `package-lock.json` is the committed lockfile.**
- Rust **1.99.1** (stable), target `wasm32v1-none`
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
#    RPC from this VM; see scripts/deploy.mjs. deploy.sh is the old
#    CLI-based script and is superseded — do not use it.)
node scripts/deploy.mjs

# 5. Agent client (Phase 2): pay from the smart account
node agent/src/cli.mjs status
node agent/src/cli.mjs pay --to <G-address> --amount 0.5
cd agent && npm test   # 16 unit tests (offline)

# 6. Demo (Phase 2+; one command, see README.md "How to run")
./scripts/demo.sh
```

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
