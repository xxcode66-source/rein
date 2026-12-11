# Security review — REIN (Phase 6, 2026-12-11)

Scope: our own code only — `contracts/` (rein-policy, rein-account,
spending-limit-policy), `agent/`, `merchant/`, `facilitator/`, `web/`,
`scripts/`. Upstream code (OpenZeppelin `stellar-accounts` 0.8.0, Smart
Account Kit 0.11.1, `@x402/*` 2.33.0) was reviewed only at the
integration surface; its audit status is stated in README "Warnings"
(OZ audit scope is v0.7.0 RC, not v0.8.0; the kit is unaudited).

Method: manual read of every source file listed above, secret sweep of
tracked files, dependency inventory. Every finding below names the
file (and line where useful) or the command that produced it. Severity
is for a **testnet demo** deployment; anything that would matter with
real funds is called out as such.

## Fixed in Phase 6

### F1 (Medium, demo) — Dashboard management endpoints were CSRF/rebinding-drivable

`web/src/server.mjs` binds `127.0.0.1:4173` and signs management
actions server-side with the testnet owner key (MOCK/demo-only auth,
labelled). Localhost binding stops LAN attackers but **not** a web page
the owner visits: bodyless POSTs (`/api/demo/rule`, `/api/demo/revoke`)
could be triggered cross-origin by a plain form/fetch, and DNS
rebinding could reach the JSON endpoints with the attacker's Host.

Fix (commit `c94206f`): middleware rejects any request whose `Host`
is not a loopback name, and any non-GET request without the custom
`x-rein-dashboard: 1` header (set by `web/public/app.js`). A
cross-origin page cannot set custom headers without a CORS preflight,
and the server sends no CORS headers, so the preflight fails.
Verified live 2026-12-11: `POST /api/demo/revoke` without the header →
403; with `Host: evil.example` → 403; `GET /api/status` with bad Host
→ 403; normal UI/API calls unaffected.

Residual: this is not authentication. Any process already running on
the owner's machine can call the API. Real fix = passkey signer on the
account's Default rule (future work, see `docs/PHASE5.md`). Do not
expose port 4173 beyond localhost.

### F2 (Low) — Merchant and facilitator bound all interfaces

`merchant/src/server.mjs` and `facilitator/src/server.mjs` called
`app.listen(port)` (0.0.0.0). The facilitator's `/settle` is
unauthenticated and spends the facilitator's XLM on fees, so anyone
who could reach the port could drain its fee balance with valid
payments. Fix (commit `c94206f`): both bind `127.0.0.1` by default;
`HOST=0.0.0.0` opts out explicitly. Demo verified after the change
(`./scripts/demo.sh`, merchant on localhost:3000, settle tx
`792be9c928b90e2c07024996195707a52ab1131f522a2e2f549b746ae0a2dfa9`).

### F3 (Low) — Non-testnet passphrase accepted silently

`agent/src/config.mjs` takes `STELLAR_NETWORK_PASSPHRASE` from env/
`.env` with no check; a stray mainnet passphrase + RPC URL would point
the testnet keys at mainnet (they hold no mainnet funds, but "testnet
only" should be enforced, not assumed). Fix (commit `c94206f`):
`loadConfig` refuses any passphrase other than the testnet one unless
`REIN_ALLOW_NON_TESTNET=1`. Covered by 3 new unit tests
(`agent/test/config.test.mjs`); agent suite is now 27/27.

### F4 (Low, least privilege) — Merchant public key read from the secrets file

`merchant/src/server.mjs` and `agent/src/client.mjs`
(`merchantPublicKey()`) opened `scripts/.deploy-identities.json` —
which also holds the **owner and agent secret keys** — just to derive
the merchant's public key. Fix (commit `c3a91e6`): `scripts/deploy.mjs`
records owner/agent/merchant **public** keys in
`scripts/.deploy-state.json`; both consumers read the merchant public
key from there first (identities fallback kept for older deployments).

### F5 (Info) — Stale facilitator documentation

`facilitator/src/server.mjs` header claimed OZ Channels and AgentSmith
reject REIN payments on policy events and cited a 713,074-stroop fee.
Both were superseded in Phase 3 (they settle; ~596k cold / ~117k warm;
713,074 was the old two-policy measurement). Corrected in commit
`c94206f` so the repo never argues against itself.

## Reviewed, no change — residual risks stated honestly

### Contracts

- **Auth paths.** Every state-changing function in
  `contracts/rein-policy/src/lib.rs` (`enforce`, `install`,
  `uninstall`, `set_per_tx_cap`, `set_spending_limit`, `add_merchant`,
  `remove_merchant`) starts with `smart_account.require_auth()`, which
  is only satisfiable through a rule matching a call to the account —
  the owner's Default rule. The agent's `CallContract(token)` rule
  cannot authorize it (behavior G, proven live in Phase 2). The
  account wrapper (`contracts/rein-account/src/lib.rs`) gates
  `batch_add_signer` and `upgrade` the same way; `__check_auth`
  delegates to OZ `do_check_auth`. Signer↔rule binding is therefore
  **upstream OZ logic** — see the audit-scope warning in README.
- **Policy bypass attempts.** `enforce` is fail-closed: non-`transfer`
  function, wrong contract (asset check), unparseable args,
  `from != smart_account`, negative amount, empty
  `authenticated_signers`, and non-`CallContract` rules all panic.
  Budget check uses `checked_add` (overflow → treated as over-budget,
  never wraps). Cap and allowlist are checked before the budget
  accounting writes anything.
- **Zero-amount transfers** return early and skip cap/allowlist checks
  (`lib.rs`, "A zero-amount transfer moves no funds"). This mirrors the
  native OZ policy and moves no funds, but it does let the agent emit
  zero-value `transfer` calls to non-allowlisted addresses. Accepted;
  documented here so it is a decision, not a surprise.
- **Plain `+=` / `-=` on `cached_total_spent`** after the checked
  budget test. The workspace release profile sets
  `overflow-checks = true`, so an overflow would panic and fail closed
  rather than wrap. Realistic values are ~30 orders of magnitude from
  `i128::MAX`. The native `spending_limit` policy has the same pattern
  upstream (noted in README).
- **History capacity.** Spend history is capped at 813 entries
  (`MAX_HISTORY_ENTRIES`, measured against the 65,536-byte entry
  limit). A rule that makes >813 payments inside one rolling window
  is denied (`HistoryCapacityExceeded`) until entries age out —
  fail-closed, but it is a real throughput ceiling per rule.
- **Allowlist growth.** `add_merchant` is owner-only and unbounded;
  the allowlist shares the policy entry with the spend history, so a
  very large allowlist shrinks history headroom and eventually hits
  the entry-size limit. Self-inflicted only. Install-time duplicate
  merchants are not deduped (harmless: `contains` still works).
- **Public views extend TTL.** `get_policy_data` /
  `get_spending_limit_data` need no auth and extend the entry TTL on
  read. Anyone can keep a policy entry alive at their own fee cost;
  they cannot change its contents. Accepted.
- **Upgrade asymmetry.** The account is owner-upgradeable
  (`Upgradeable`); the policy contracts are intentionally not
  upgradeable. The owner key/passkey is the trust root: compromise of
  it defeats every limit, by design (README threat model). Removing
  the owner's Default rule locks the account permanently.
- **TTL.** Policy state is persistent storage with `extend_ttl` bumps
  clamped to the network maximum; never Temporary. An entry nobody
  touches for ~30 days archives (restorable), it is not deleted.

### Agent / x402 client

- Secrets are never logged: `redactConfig` (`agent/src/config.mjs`)
  masks them, the CLI prints public keys only, and the denial log
  whitelists fields (`agent/src/history.mjs` `normalizeDenialEntry`
  drops unknown fields so a caller cannot persist a secret).
- `fetchWithX402` (`agent/src/x402.mjs`) validates scheme/network and
  that `payTo`/`amount` match the payment it builds, but it pays
  whatever amount the merchant quotes — there is no client-side
  max-price guard. The on-chain per-tx cap + budget + allowlist are
  the guard, which is the product's thesis; a buggy client still
  cannot exceed them.
- Auth entries expire ~60s after the latest ledger and
  `fetchWithX402` does not retry (liveness only; funds stay safe).
- The client trusts the configured RPC for simulation. A malicious
  RPC can lie about simulation results, but it cannot forge the
  on-chain `__check_auth` at settlement: a denied payment still fails
  when the facilitator/ledger executes it.

### Merchant / facilitator

- The merchant trusts the facilitator's `/verify` result before
  serving paid content (standard x402 model). A facilitator can refuse
  to settle or lie about delivery; it cannot settle a payment the
  policy denies, because settlement re-runs authorization on-chain.
- Denial logging records only fixed, server-side fields; unpaid 402s
  are not logged as denials.
- `express.json()` body limits: facilitator sets 1 MB explicitly;
  merchant/dashboard use the Express default (100 KB). No rate
  limiting anywhere — acceptable for localhost demos, not for a
  public deployment.

### Dashboard

- Server-side owner-key signing is **MOCK/demo-only** and labelled in
  UI, README, and code. Secrets never leave the server process; the
  browser receives public keys, balances, policy data, tx hashes.
- Frontend escapes every interpolated value (`esc()` in
  `web/public/app.js`, including attribute contexts); history
  `outcome` is constrained server-side to `ALLOWED`/`DENIED`
  (`web/src/history.mjs`, `agent/src/history.mjs`).
- The demo-rule signer secret lives only in server memory; restarting
  the dashboard orphans an unrevoked demo rule (owner can remove it
  via the agent CLI). Documented in `docs/PHASE5.md`.
- Passkey panel is the real Smart Account Kit flow for a **separate**
  wallet; it does not control the REIN account yet, and the
  real-browser flow is **not verified** in this environment (no
  WebAuthn authenticator — evidence in `docs/PHASE5.md`).

### Secrets & repo hygiene (verified 2026-12-11)

- `git grep -E 'S[A-Z2-7]{55}'` over tracked files: no secret-key
  shaped strings. `.env`, `scripts/.deploy-identities.json`,
  `scripts/.deploy-state.json`, `web/.payment-history.jsonl`, and the
  generated passkey bundle are gitignored and untracked.
  `.deploy-identities.json` is mode 600. No `.env` file exists in the
  working tree.
- No TODO/FIXME/HACK markers in our source (only inside the generated,
  gitignored passkey bundle).

### Dependencies — audit NOT verified

- `npm audit` could not run: the registry audit endpoint returned
  `403 Forbidden - policy_denied` through this VM's proxy
  (2026-12-11). Dependency vulnerabilities are therefore **not
  verified** by audit tooling.
- `cargo audit` is not installed for the active toolchain; Rust
  dependency audit is likewise **not verified**.
- What was checked by inventory (`npm ls`, 2026-12-11):
  `@stellar/stellar-sdk` 17.4.0 exact (single hoisted copy),
  `smart-account-kit` 0.11.1, `@x402/*` 2.33.0, `express` 5.3.0,
  `zod` 4.6.7 (transitive via `@x402/core`), `viem` 2.58.10
  (transitive). The `elliptic@6.6.1` advisory noted in Phase 0
  research is **not in the installed tree**. Lockfiles
  (`package-lock.json`, `contracts/Cargo.lock`) are committed, so
  installs are reproducible even where `package.json` uses `^` ranges
  (`@x402/*`, `express`).
- `cargo clippy` is present on the VM but not installed for the active
  toolchain, so clippy was **not run**. `cargo fmt --check` is clean;
  there is no JS formatter (Prettier would reformat 25–29 files —
  whole-codebase churn for a polish phase; gap documented in README
  instead of silently reformatting).

## Bottom line

No policy-bypass, secret-leak, or auth-path flaw was found in our own
code. The demo-grade surfaces (unauthenticated localhost dashboard,
server-side owner key, unauthenticated facilitator) are now
loopback-bound and CSRF-guarded, and remain labelled demo-only. The
load-bearing residual risks are upstream (OZ v0.8.0 beyond its
v0.7.0-RC audit scope, unaudited Smart Account Kit), the owner trust
root, and the unverified dependency audit — all stated, none hidden.
Testnet only; do not use with real funds.
