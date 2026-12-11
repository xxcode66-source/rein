# Phase 5 — Owner dashboard (`web/`): DONE 2026-12-11

**Verdict: dashboard built and live-verified on Stellar testnet.**
Passkey create/connect is implemented with Smart Account Kit in the
browser but could **not** be completed in this environment (no
WebAuthn authenticator — evidence below); dashboard management therefore
uses the labelled **MOCK/demo-only** server-side testnet owner-key path.
Nothing is faked: every balance, limit, and tx hash below is real, and
all policy changes were read back on-chain after submission.

## What was built

| File | What |
|---|---|
| `web/src/server.mjs` | Express server, binds `127.0.0.1:4173` by default. APIs: `GET /api/status`, `GET /api/history`, `GET /api/passkey-config`, `POST /api/rules/:id/cap`, `POST /api/rules/:id/budget`, `POST/DELETE /api/rules/:id/merchants`, `POST /api/demo/rule`, `POST /api/demo/pay`, `POST /api/demo/revoke`. |
| `web/src/chain.mjs` | Live chain layer: enumerates context rules (IDs are never reused, so it probes a bounded range), normalizes both policy layouts (main rule = rein-policy v1 cap/allowlist + native budget; x402 rule = rein-policy v2 alone; fresh deployments = both budget policies, set together), reads balances/history, performs owner actions and verifies by read-back. Secrets never leave the server. |
| `web/src/budget.mjs` | Pure rolling-window math mirroring the contracts: window `(latest-period, latest]`, current-window spend computed from history entries (stored `cached_total_spent` can include aged-out entries — shown separately, labelled), next-headroom ledger. |
| `web/src/history.mjs` + `web/src/seed-history.mjs` | Allowed rows from Soroban RPC USDC `transfer` events (real tx hashes); denied rows from the JSONL denial log merged with seeded real Phase 1/2/3 denials, labelled by source and run timestamp. Denied rows never carry a tx hash. |
| `web/src/passkey-client.mjs` + `web/src/build-passkey.mjs` | Browser Smart Account Kit client (`createWallet`/`connectWallet`/`disconnect`), bundled with esbuild from the single hoisted Stellar SDK 17.4.0. Bundle is a gitignored build artifact, rebuilt by `npm run dashboard`. |
| `web/public/` | Dense, data-first dashboard UI (no marketing hero): account strip, per-rule cap/budget/spent/remaining with rolling-window explanation, policy edit forms, merchant allowlist add/remove (last-merchant lock warning + confirm), passkey panel, revoke demo, allowed/denied history table with Horizon links. |
| `agent/src/owner.mjs` (extended) | `setPerTxCap`, `setSpendingLimit`, `addMerchant`, `removeMerchant`, `getContextRule` — all through account self-auth (owner Default rule). |
| `agent/src/history.mjs` (new) | Append-only JSONL denial log (public facts only; unknown fields dropped so secrets cannot persist). Wired into `ReinAgent.pay`, `attemptRaiseOwnCap`, x402 `fetchWithX402` (build-failed + denied stages), and the merchant (402 after `PAYMENT-SIGNATURE`, when `REIN_DENIAL_LOG` is set). |
| `web/test/` | 11 unit tests: budget math (window boundary, aged-out cache, lowered-limit clamp, effective budget) and history (row parsing, merge/dedupe, seed labelling, denial-log round-trip). |

One command (after `npm install` at the repo root):

```sh
npm run dashboard   # builds passkey bundle, serves http://localhost:4173
```

On this VM, prefix `NODE_USE_ENV_PROXY=1` so Node can reach testnet RPC
through the proxy.

## Passkey verdict: implemented, blocked here, fallback labelled

- Smart Account Kit **0.11.1** is a real dependency; `npm ls` shows a
  single deduped `@stellar/stellar-sdk@17.4.0` across all workspaces
  including the kit and its bindings.
- Public testnet config (env-overridable) comes from the kit repo's own
  demo/deployment docs, read 2026-12-11 via GitHub
  (`demo/src/config.ts`, `docs/deployments-stellar-accounts-0.8-2026-10-25.md`):
  account WASM hash
  `c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1`
  (stellar-accounts v0.8.0, `preimage-v1` in the kit's
  `KNOWN_AUTH_DIGEST_SCHEMES`), WebAuthn verifier
  `CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F`, relayer
  proxy `https://smart-account-relayer-proxy.sdf-ecosystem.workers.dev`.
- The bundle builds (2.4 MB) and is served; the panel reports live
  WebAuthn support (`isSecureContext`, `PublicKeyCredential`,
  `navigator.credentials`) before attempting anything.
- **Blocked in this environment, with evidence** (2026-12-11):
  Node reports `PublicKeyCredential: undefined`,
  `navigator.credentials: undefined`, `window: undefined`; constructing
  `SmartAccountKit` with the config above succeeds, but
  `createWallet('REIN', 'rein-owner')` fails with
  `WebAuthn is not supported in this browser`. This subagent has no
  browser/authenticator, so no passkey registration was completed and
  none is claimed. In a real browser at `http://localhost:4173`
  (secure context) the same panel runs the real kit flow — **not
  verified** here.
- Honest scope note: a passkey wallet created by the panel is a
  **separate** smart account. The REIN demo account's Default-rule
  signer is a Delegated owner key, so the passkey does not control it.
  Dashboard management signs server-side with the gitignored testnet
  owner key and is labelled **MOCK/demo-only auth** in the UI, README,
  and code. Adding a passkey signer to this account's Default rule is
  future work (Phase 6 candidate), not claimed here.

## Live evidence (2026-12-11, dashboard APIs against testnet)

Starting state (`GET /api/status`, ledger 6191341): account
`CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP` **36.5 USDC**,
merchant **13.5 USDC**, 4 context rules (0 owner, 2 main, 4 legacy x402,
5 x402 v2). Rule 2: cap 1 USDC, budget 10, spent **10/10, remaining 0**
(next headroom ledger 6195889). Rule 5: cap 1, budget 10, spent 3,
remaining 7. Rule 4: spent 0, remaining 10.

History (`GET /api/history`): **18 allowed** (13.5 USDC total, real RPC
transfer events with tx hashes, newest
`03dcf994ac0b63554a86c230f4ef5a5ebf24cee82797e6abbafc66bdb81711a5`) +
**9 denied** seeded from Phase 1/2/3. Note: one unchunked `getEvents`
scan over ~20k ledgers hit the RPC processing limit
(`[-32001] request exceeded processing limit threshold`, observed
live); the dashboard now scans in 4,000-ledger chunks with a 30s cache.

Policy changes — each submitted through owner self-auth and **verified
by reading policy data back** (`verified: true` in every response),
then restored to the original values:

| Action | Before → after | Tx |
|---|---|---|
| Rule 2 cap (rein-policy v1) | 1 → 1.25 USDC | `f04a5b7b6200472bddf09cac01bbb2c006a3305b26ac17c32e7b319b82156fcf` |
| Rule 2 cap restore | 1.25 → 1 USDC | `9f25a88e5f4fbebd2d9f9636dd88fd72dfb69bf6b91b642a5560f95920dc41f4` |
| Rule 2 budget (native policy) | 10 → 11 USDC | `069f770a8a02868629585f8390904d2d2a5f3a2865bdb2b55ed1bf037eace0cb` |
| Rule 2 budget restore | 11 → 10 USDC | `9dc9a8cccc4791da0ca361fa6869a91a13031ed86bb84077d7b1b7edcd9ffc89` |
| Rule 5 budget (rein-policy v2) | 10 → 12 USDC | `a02a6565e078bd397ce1c6591ddab73e4efa1d33418cfef7b7763ac5eaf36bb0` |
| Rule 5 budget restore | 12 → 10 USDC | `151a61ee65a43b85cf0e2bdccd5b8ca85f12d49445c4b427ce101402e83c47b3` |
| Rule 5 add merchant (owner address) | 1 → 2 merchants | `1234addc55814d28b705987e96dd11f39a436b9c4c9b3023920bd82bbae69a4c` |
| Rule 5 remove merchant | 2 → 1 merchants | `72517213ddc49db3e447bcde15fb3c9dd9d492229113a309b23a82444152b25f` |

Revoke demo (dedicated rule; main/x402 rules untouched):

| Step | Result | Tx |
|---|---|---|
| Create demo rule 6 (`dashboard-demo`, fresh signer `GDHMWC2R7LXDLLTVMPPLULC6PM3ALMZWBZX347RIPRU7ZXMB6EXO322M`, cap 0.5, budget 1) | rules 4 → 5 | `444f4b87151a2e666a5d9422f7cb986df052ed21fa4aa46ef6bbf954b276f341` |
| Pay 0.1 USDC under rule 6 | **ALLOWED** | `cd5f3046a6c4700f484369a7ddb29886c337e25f5d848e5a6becadb6b514b4a3` |
| Revoke rule 6 | rules 5 → 4, rule absent, rules 2 + 5 present | `dcba952a7d394c0833aef0d49abfbee66091ab9a125cc175dd0cc658e7b0f9b3` |
| Pay 0.1 USDC after revoke | **DENIED**, `POLICY_DENIED`, no tx hash; recorded in `web/.payment-history.jsonl` | — |

Ending state (ledger 6191356): account **36.4 USDC**, merchant
**13.6 USDC** (the 0.1 demo payment), 4 rules, rule 2 cap 1 / budget
10 spent 10, rule 5 cap 1 / budget 10 spent 3 with the original
single-merchant allowlist. History after: **19 allowed / 10 denied**,
newest row the post-revoke denial. Sample txs independently confirmed
`successful: true` on Horizon (cap change ledger 6191343, rule-5 budget
6191347, demo create 6191352, demo pay 6191353, revoke 6191355).

## Tests & checks (re-run 2026-12-11)

- Contracts: **76/76** (`cargo test`: rein-policy 45, rein-account 14,
  spending-limit-policy 17).
- Agent: **24/24** (`npm run test:agent`).
- Web: **11/11** (`npm run test:web`).
- `node --check` clean in agent/merchant/facilitator/web;
  `cargo fmt --check` clean.
- Live smoke: every dashboard read path (`/api/status`,
  `/api/history`, `/api/passkey-config`, static UI + bundle) and every
  write path above, against testnet.

## Known limitations

- **Passkey does not control the REIN account yet** (see verdict).
  Management auth is MOCK/demo-only owner-key signing; the server has
  no login and must stay on localhost.
- History allowed rows cover the last ~15,000 ledgers by default
  (`REIN_HISTORY_START_LEDGER` to override); RPC event retention bounds
  how far back this can go. Events do not identify which rule
  authorized a payment, so allowed rows show rule `—`.
- Seeded denials share their run timestamps (individual case times were
  not recorded in Phases 1–3); sources say so.
- Demo-rule signer secret lives only in server memory: restarting the
  server orphans an unrevoked demo rule (revoke it in the same session;
  the owner can always remove it by rule ID).
- `getEvents` history scans take seconds; cached 30s, invalidated by
  demo payments.
- Rule discovery probes IDs 0..16+ by default (`REIN_RULE_PROBE_MAX`);
  accounts with higher rule IDs need the env raised.

## Next step

Phase 6 — polish + submit: lint/CI, security review, demo-video script,
final README pass, tag, DoraHacks submission Dec 27–28. Candidate
hardening: passkey signer on the REIN Default rule, x402 auth-expiry
retry, dashboard auth if it ever leaves localhost.
