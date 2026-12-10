# PHASE 2 — Agent payments via CLI/script (live on testnet, 2026-12-10)

Phase 2 is **done and passed**: an agent pays from the smart account
through the reusable agent client (`agent/`), and every behavior A–G
was demonstrated **live on Stellar testnet** through that client. All
successes below carry real tx hashes (independently verified on
Horizon); all denials carry the exact simulation error. Nothing here
is mocked.

Runner: `node agent/phase2.mjs` (results also in the gitignored
`scripts/.phase2-results.json`). Client: `agent/src/cli.mjs`
(`pay` / `status` / `prepare-stranger`). Demo: `./scripts/demo.sh`.

## Starting state

- Account `CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP`,
  agent rule id 2: per-tx cap 1 USDC, daily budget 10 USDC / 17,280
  ledgers (rolling), merchant allowlist = demo merchant.
- Before the run: account 49.5 USDC, spent 0.5/10 USDC (Phase 1 smoke
  test), ledger 6178922. Agent XLM 9,999.89 (fees).

## Live evidence (A–G)

| ID | Case | Expected | Result | Evidence |
|---|---|---|---|---|
| A | Approved: agent pays 0.5 USDC to the allowlisted merchant | Succeeds | **SUCCESS** | tx `5b01dd0f128cd57322434b48f70af5967cbc5f1c73f98b6b44b080aee6387418` (ledger 6178946, source = agent `GDRZUB7GWB7AHQKS4NUQFIVSUSCOJLQIQMD2BZJ7BGQ6HRPESAKWQUB6`, verified on Horizon) |
| B | Unknown merchant: 0.5 USDC to a trustlined stranger `GA7NBSVMHXOUMYNPC35CIENAAN7BF4QPOPSHC3PK5PSB5DUICDXZK6WI` (trustline tx `3072569faa8dbabd2cefe3344fdd9254ab182526d34420f12457514f575e402d`) | Rejected | **REJECTED** | No tx. `re-simulation failed: HostError: Error(Auth, InvalidAction)` |
| C | Over per-tx cap: 2 USDC to the merchant (cap 1 USDC) | Rejected | **REJECTED** | No tx. `re-simulation failed: HostError: Error(Auth, InvalidAction)` |
| D | Cumulative spend > daily budget (10 USDC) | Rejected once the budget is exceeded | **REJECTED** | 9 × 1 USDC payments succeeded (each exactly at the cap), the 10th was rejected with `re-simulation failed: HostError: Error(Auth, InvalidAction)`. `cached_total_spent` 0.5 → 10 USDC. Payment txs: `4a3223fa873c3a64f403ae21fedc9d3a2102fd278feb6e844fb6a85cf8e3f482`, `0ba639f9d5c4deabcbe6b22e1149b8cec172c15c84f4815a157c7a955a906a86`, `421d1b54a85fcc67a4afcf3b4c6a4ede1f068b1316100fb12fe66dc56fa74bd9`, `7e4b9018ce179f0c6f0750e2a983b8b9fd8ef95c18c4ea28327a9be0b12f7750`, `e105dc3aec274db4c77bbcfffb60a338a30a9ea689ccd58074586ede5cba2465`, `bd167e9b25ddbc00edfdf305bcb82d955feebac300b241c43ba7ee287709d431`, `6311942e74c156527ae1f447c81f812641ac9104cbe4288c5f16bab7ccd4f091`, `e50b5413fa265920548d66956eed1a52af120ef4e05980680fce44d72c16ecc2`, `86731fb31eaeeddbff20d218f82ad21b98768259d86162cf448cf80ea0a04dc4` |
| E | Disallowed asset: 0.5 USDC-equivalent transfer on the native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | Rejected | **REJECTED** | No tx. `re-simulation failed: HostError: Error(Auth, InvalidAction)` |
| F | After revoke | Rejected; main rule untouched | **REJECTED** | Second agent `GALJNPOSP6HIMACL26DZPUSQ7L7NZOBRFA5TQOHFM73CVOAUBEPNDBS2` + rule id 3 added by the owner (tx `ac00245da996bbf7d78e447d83569cd45ade7471ac85d841a6f24d3ffed47617`, ledger 6178959). Agent2 paid 0.5 USDC: **SUCCESS** tx `657a9012d9fe0acb3384d9d935f483d5024edd2fbdabb82bb1b229bac7b992a7` (ledger 6178960). Owner removed rule 3 (tx `795a5ff0e3178636235cbcd3814b835b0e07f900b74189bc317a114b7f62a5ab`, ledger 6178961). Agent2 payment after revoke: **REJECTED** (`Error(Auth, InvalidAction)`, no tx). Rules count back to 2; main rule id 2 read back and present. |
| G | Agent tries to raise its own per-tx cap to 100 USDC (`set_per_tx_cap` on rein-policy) | Rejected | **REJECTED** | No tx. `re-simulation failed: HostError: Error(Auth, InvalidAction)`. Cap read back afterwards: still `10000000` stroops (1 USDC). |

Ending state: account **39.5 USDC** (49.5 − 0.5 A − 9 D − 0.5 F),
spent **10/10 USDC**, ledger 6178962. Budget math reconciles exactly.

## How denials are attributed (honest)

A denied payment produces **no transaction** — authorization fails at
simulation. The RPC reports the generic
`HostError: Error(Auth, InvalidAction)` and does not say which policy
panicked. The specific policy in the table above is attributed **by
construction**: each live case is built so only one policy can reject
that input (C is within budget and to an allowlisted merchant, so only
the cap can fire; B is within cap and budget, so only the allowlist can
fire; E's rule is USDC-only, so only the asset scoping can fire; D is
within cap and to an allowlisted merchant, so only the budget can fire).
The per-policy panic codes (3301/3302/3303/3221) are proven by the
60/60 contract unit tests. `agent/src/errors.mjs` documents this and
the client only claims what the error text proves (`POLICY_DENIED`).

For B, the stranger needs a USDC trustline first: without one, the SAC
itself rejects with `Contract #13` before any policy runs (seen in
Phase 1). `agent prepare-stranger` creates a fresh trustlined wallet
for exactly this. For E, the native XLM SAC contract ID was computed
with `Asset.native().contractId(TESTNET)` and cross-checked against
the USDC SAC (which reproduces the known `CBIELTK6...`).

## Budget reset (D, second half)

The live run proves the budget **fills and blocks**. The reset was
**not** waited out live (rolling window, ~24h). The reset logic is
proven by the contract unit tests (`enforce_window_rollover_resets_budget`
and the eviction tests in `contracts/spending-limit-policy/src/test.rs`,
part of the 60/60). After this run the main rule's budget is exhausted
until the window rolls (~Dec 11, ~24h after the Phase 1 spend) — the
demo and Phase 3 payments will work again once it does. No rule was
harmed: the budget is per-rule spend history, not a lock.

## What the agent client is

- `agent/src/client.mjs` — `ReinAgent`: `pay()`, `status()`,
  `prepareStranger()`, `attemptRaiseOwnCap()`, read-only policy/spend
  reads. `pay()` validates input, builds the USDC transfer, authorizes
  via the Phase 1 smart-account flow, and returns the real tx hash or
  throws `PaymentDeniedError` with a denial kind.
- `agent/src/owner.mjs` — `ReinOwner`: owner-only management
  (`addAgentRule`, `removeAgentRule`) used by the F test.
- `agent/src/cli.mjs` — `pay --to --amount [--asset] [--json]`,
  `status`, `prepare-stranger`. Exit 0 success, 1 denied/failed,
  2 usage/config error.
- `agent/demo.mjs` (+ `./scripts/demo.sh`) — one-command demo:
  A + C + B with narration. **Not re-run live after this Phase 2 run**,
  because D exhausted the main rule's budget; the demo shares the exact
  code paths (`ReinAgent.pay`, `prepareStranger`) proven live above,
  and will be re-run in Phase 4 once the window rolls.
- Tests: 16 unit tests (`npm test` in `agent/`), offline — the SDK
  build/submit steps are injected fakes. Contract tests re-run in
  Phase 2: **60/60 green** (`cargo test` in `contracts/`).

## The one real bug found in Phase 2

The first Phase 2 run failed with an XDR error, not a policy denial:

```
HashIdPreimage...contractFn.functionName: expected string, Uint8Array, or XdrString
```

Root cause (proven, not assumed): **two copies of
`@stellar/stellar-sdk` 17.4.0** — one in `agent/node_modules`, one in
`scripts/node_modules`. The agent client built invocations with its
copy while `scripts/smart-account-auth.mjs` encoded the auth preimage
with the other; js-xdr objects from one copy fail the other copy's
type checks. A zero-cost repro (2-USDC over-cap payment built with
only the scripts copy) behaved correctly — policy denial, no XdrError
— confirming the diagnosis.

Fix: the repo is now an **npm workspaces** monorepo (root
`package.json`, workspaces `agent` + `scripts`); `@stellar/stellar-sdk`
17.4.0 is hoisted once to the repo-root `node_modules`, and both sides
resolve to the identical file (verified:
`/home/hatch/workspace/rein/node_modules/@stellar/stellar-sdk/lib/cjs/index.js`).
**Rule for this repo: never install `@stellar/stellar-sdk` inside a
subdirectory — install once at the repo root (`npm install`).**
The per-directory lockfiles were removed; the root `package-lock.json`
is the committed lockfile. The failed first run spent no USDC
(`cached_total_spent` stayed 0.5) and created only a throwaway
trustlined stranger and a funded agent2 keypair (harmless).

## DECISION GATE 2 — verdict: PASS

The agent-payment path works end-to-end on Stellar testnet: the agent
client pays from the smart account, approvals succeed with real tx
hashes, and every limit (per-tx cap, merchant allowlist, asset
allowlist, daily budget, revoke, self-modification) rejects exactly
as designed. **No scope cut is needed.** Phase 3 proceeds as planned.

Remaining risks for Phase 3 (unchanged): the hosted x402 facilitator
fee ceiling is still **not verified** (~310k–5.73M stroops vs the 50k
default bid) — the big Phase 3 risk; MPP charge is the fallback.
The main rule's budget is exhausted until the rolling window moves
(~Dec 11); Phase 3 demo payments need that headroom back.

## How to verify

```sh
export PATH="$HOME/.cargo/bin:$PATH"
cd ~/workspace/rein
npm install                          # once, at repo root (workspaces)
cd contracts && cargo test           # 60/60
cd ../agent && npm test              # 16 unit tests
node ../agent/src/cli.mjs status     # read-only: balances, limits, spend
# Re-run the live cases (spends USDC; budget is currently exhausted):
node agent/phase2.mjs
# Horizon: https://horizon-testnet.stellar.org/transactions/5b01dd0f128cd57322434b48f70af5967cbc5f1c73f98b6b44b080aee6387418
```
