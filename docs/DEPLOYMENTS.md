# DEPLOYMENTS — REIN Phase 1 (Stellar testnet)

> All contract IDs and transaction hashes below are real testnet
> deployments, verified on-chain 2026-12-10. Nothing here is mocked.
> Verify any ID with the Stellar Lab / Horizon links; the deploy
> state lives in `scripts/.deploy-state.json` (gitignored).

## Network

- Network: Stellar **testnet** (passphrase `Test SDF Network ; September 2015`)
- RPC: `https://soroban-testnet.stellar.org` (Protocol 30)
- Horizon: `https://horizon-testnet.stellar.org`
- Testnet USDC: issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`,
  SAC contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, 7 decimals.

## Contracts

| Contract | Contract ID | WASM sha256 | Upload tx | Deploy tx |
| --- | --- | --- | --- | --- |
| rein-policy (custom: per-tx cap + merchant allowlist) | `CCH6TG4JIZ2D5JZLJYH3QABRDBXN36ZZWR4BDDWVQ3GWUDD24CPHXKJX` | `21e76dc30c93d8b7c85a378a0cfde7b61c6b817edf890a524338e22a146fd156` | `6a994afd0166932b599a1eed4a15e3372148850795bb8f30604d815138b24f71` | `ec0bba4659919de29fd0929c0a4c7263af311036ca29e190411fae31aaf90698` |
| rein-policy **v2** (custom: per-tx cap + merchant allowlist + **rolling daily budget**, **no event on the payment path**) | `CBZ4SJU7K6ZJ64GJTIU4MWWSU55YHC5CEPPDXHEIZZQ6VV5U2KU6GDHY` | `9b558312cc5d9f2200889243b8aae16207c5e19f705556967d2270b4d33ea377` | `b87479bdbaf7e9c69d329044f23b88cd32c0c38ad74ffa483d40126bacd19000` | `981bd48cd5f58f3a29f19a817cd6289d1a950b0d3e23c3d9c466ca11a3cd5596` |
| spending-limit-policy (OZ native spending_limit wrapper) | `CCRZ7MFWYVYD3GWFBIIKXBH4PJQXCGGMXAJ3FSFMVTFOVBRNGJFUITY7` | `d4a7ac5398f0950e4d00430115444630e73696f9634473bd503b80ef705c3f43` | `45b082fb817ae3d946863cbe4fa4f1c5eef9b1f04d396ccac2ae445943a96c4a` | `9ce24e309b25b7700046c401f0ef6f4133106ad0b6e5ddd2e78c467539cd1380` |
| rein-account (OZ smart account) | `CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP` | `cd088af889382e9a9e42315b4967a2dae98e4bcb901ff08df1b9dd064e169e6c` | `d4ba8c304a4d00a7bc0b16a0e1392ca7bc8b9c5f3910cbdcaeee49bdc47a73f2` | `42627c07965931d3067dbf6cf3aaca29b04afa2012cd4aec2c148a20ca615a4e` |

Built with `soroban-sdk =28.0.0` + `stellar-accounts =0.8.0` (SDK 30
cannot link the OZ `Policy` trait — see README "Deviation note").
WASM built by `stellar contract build` (CLI 30.0.1).

## Smart account wiring

- Owner (Default rule, id 0): `GA67ZBL6KLSPMZMOQBKMXGIELNXIJBIY7N3EKQIHJTAEBNCKE4FBKFMM` (Delegated signer)
- Agent (CallContract testnet-USDC rule): `GDRZUB7GWB7AHQKS4NUQFIVSUSCOJLQIQMD2BZJ7BGQ6HRPESAKWQUB6` (Delegated signer)
- Merchant (allowlisted demo stand-in): `GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7`
- Agent rule id: **2** (tx `978117cc8c35317ac5a0090cf1f46a7904b927740251141817327aee7e3dfa8c`)
- Agent rule policies, verified by reading the policy contracts back:
  - rein-policy: `per_tx_cap = 10,000,000` (1 USDC), `merchants = [merchant]`
  - spending-limit: `spending_limit = 100,000,000` (10 USDC), `period_ledgers = 17280` (~24h rolling)
- Context rules on the account: 2 (owner Default + agent rule).

> Auth note: account-management calls are authorized by the smart
> account itself. The plain SDK Client flow cannot do that (see
> `scripts/smart-account-auth.mjs`): the envelope must be signed
> before simulation, the entry signature must be an OZ AuthPayload,
> and the Delegated signer needs a separate delegated auth entry.

## Funding

- Owner USDC trustline tx: `a6c9ac1b7ad2498bbdf0e0a02620308476a2677e72c1d9658e112ab3b7ed1b6d`
- DEX buy (60 USDC via manageBuyOffer at 10 XLM/USDC (filled against the 0.108 USDC/XLM bids)): `a87211e7393df860d497d688ad0c31ee012821d79583982515f3f335a8b021e0`
- Pay 50 USDC to the account: `a5ae1a27b89e4dd382c0e031f1efb5b875dfb205df5edb51250f12c274be1a5c`
- Friendbot `&asset=` attempt: `f3ef24775fe5c0438fdaf63a8366a3022cdf52fdc33026ad0779b4f07e982e42` — Friendbot &asset= returned success but delivered NO USDC to the contract address (its tx only moves XLM internally). Funding was done via the DEX instead; the Circle faucet was not used (manual/captcha).

## Live smoke test (2026-12-10)

| Case | Expected | Result | Evidence |
| --- | --- | --- | --- |
| A. Approved: agent pays 0.5 USDC to the allowlisted merchant | succeeds | **SUCCESS** | tx `fc584c85a725013482c654006fd6e2fa3440095b1a588bfe91bbf724515dbb4b` (ledger 6178609; account 50 -> 49.5 USDC, merchant 0 -> 0.5 USDC, spending-limit `cached_total_spent` 0 -> 5,000,000) |
| C. Over per-tx cap: agent pays 2 USDC to the merchant (cap 1 USDC) | rejected | **REJECTED** | no tx; re-simulation fails with `HostError: Error(Auth, InvalidAction)` — the rein-policy `PerTxCapExceeded` (3301) panic inside `__check_auth` aborts the authorization |
| B. Unknown merchant: agent pays 0.5 USDC to a fresh address (trustlined, so the SAC cannot mask the policy) | rejected | **REJECTED** | no tx; re-simulation fails with `HostError: Error(Auth, InvalidAction)` — the rein-policy `MerchantNotAllowed` (3302) panic inside `__check_auth` aborts the authorization |

Notes:
- Denied payments produce **no transaction hash** — the authorization
  fails at simulation, before anything is submitted. That is the
  on-chain enforcement working: the agent cannot exceed the limits.
- An earlier B attempt against a trustline-less address failed with
  `Error(Contract, #13)` from the USDC SAC itself (recipient
  trustline check), before the policy could run. That run is NOT
  counted as an allowlist result; the trustlined re-run above is.
- Probe history (not part of the final wiring): a throwaway rule
  `probe-auth` (agent, no policies) was added to validate the auth
  flow (tx `bef174840d8d7b07f6940bd4e38dc18629f2ccf38bbec6e75c38beeb2609b85a`)
  and then removed (tx `2755f6629b51a3d6578f82f4db6c8614d6cff12fb887e12fa4e047a2b341a7e4`)
  before the real agent rule was added, so no unlimited-agent rule
  remains on the account. A failed add attempt (tx
  `56d6d4cef5876305297f0caa08706ed58c2fe6091ad17dee9db709c331a168a5`,
  `invoke_host_function: trapped`) also exists from before the auth
  flow was implemented; it changed no state.

## Phase 2 — agent payments via CLI/script (2026-12-10)

Full evidence: `docs/PHASE2.md`. Summary:

- Agent client in `agent/` (`ReinAgent` + `ReinOwner`, CLI
  `pay`/`status`/`prepare-stranger`, demo `./scripts/demo.sh`).
- Behaviors A–G all demonstrated live through the client: A approved
  0.5 USDC → tx `5b01dd0f128cd57322434b48f70af5967cbc5f1c73f98b6b44b080aee6387418`;
  B/C/E/G rejected (`Error(Auth, InvalidAction)`, no tx); D budget
  drained with 9 × 1 USDC payments, 10th rejected,
  `cached_total_spent` 10/10 USDC; F second agent rule (id 3) added,
  exercised, revoked — main rule id 2 untouched.
- Ending state: account 39.5 USDC, budget exhausted until the rolling
  window moves (~Dec 11).
- Repo is now npm workspaces (root `package.json`): `@stellar/stellar-sdk`
  17.4.0 hoisted once to the repo root — see PHASE2.md "The one real
  bug found in Phase 2" for why a second copy breaks auth.

## How to verify

```sh
export PATH="$HOME/.cargo/bin:$PATH"
cd ~/workspace/rein
npm install                          # once, at repo root (workspaces)
cd contracts && cargo test           # 76 unit tests
cd ../agent && npm test              # 16 unit tests
node ../agent/src/cli.mjs status     # read-only: balances, limits, spend
node agent/phase2.mjs                # live A–G (spends USDC)
# Contract IDs resolve on testnet (Lab / Horizon):
#   https://horizon-testnet.stellar.org/accounts/CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP
# Re-run the checks:
#   cd contracts && cargo test            # 76 unit tests
#   node scripts/deploy.mjs              # resumes from state, re-verifies policy data
#   node scripts/smoke-test.mjs          # approved + rejected payment paths
```

## rein-policy v2 + x402 rule 5 (2026-12-10)

Why: the Phase 3 facilitator probe (`/tmp/x402-probe/probe-results.json`,
rule 4, two policies) proved no hosted facilitator can settle a REIN
payment. Two blockers: (1) **event** — the simulation emits
`rein_policy_enforced` AND `spending_limit_enforced`, and every
facilitator's validateSimulationEvents rejects any non-transfer contract
event (OZ + AgentSmith: `invalid_exact_stellar_payload_event_not_transfer`;
minResourceFee 712,974 stroops); (2) **fee** — 713,074 stroops vs the
50,000 default ceiling (x402.org, exact message). v2 fixes blocker (1)
and measures blocker (2) with one policy.

What changed in v2 (commit `9bab801`, 76/76 contract tests green —
rein-policy 45, rein-account 14, spending-limit-policy 17):
- `enforce` publishes **no contract event** on the payment path.
  Management calls still publish theirs (they never run during a payment).
- `enforce` now also checks a **rolling daily budget** (same semantics as
  OZ `spending_limit` v0.8.0: `(ledger, amount)` history + cached total,
  evicted past `period_ledgers`, stored in the same `ReinPolicyData`
  entry). New errors: `SpendingLimitExceeded` (3311),
  `HistoryCapacityExceeded` (3312). `MAX_HISTORY_ENTRIES` is **813**, not
  OZ's 815: this entry also carries the merchant allowlist, so 814 spends
  serialize to 65,544 bytes — 8 over the 65,536 host limit (measured:
  284 + 80/entry + ~140 framing); 813 is the largest that fits.
- Owner-gated `set_spending_limit` (period fixed at install, like OZ).

Deploy (script `scripts/deploy-rein-policy-v2.mjs`, commit `dac5550`):
- rein-policy v2 `CBZ4SJU7K6ZJ64GJTIU4MWWSU55YHC5CEPPDXHEIZZQ6VV5U2KU6GDHY`,
  WASM sha256 `9b558312cc5d9f2200889243b8aae16207c5e19f705556967d2270b4d33ea377`
- Upload tx `b87479bdbaf7e9c69d329044f23b88cd32c0c38ad74ffa483d40126bacd19000`
  (ledger 6179476), deploy tx
  `981bd48cd5f58f3a29f19a817cd6289d1a950b0d3e23c3d9c466ca11a3cd5596`
  (ledger 6179477, successful). Verified live: `get_policy_data` on v2
  returns `HostError: Error(Contract, #3300)` NotInstalled before install.
- v1 stays deployed and live on rules 2 and 4, untouched.

Rule 5 — x402 rule, **rein-policy v2 only** (tx
`516c8ddeddc6b613311e4c8f1881ee651b565cf517558153477bedfca6564ecf`,
ledger 6179492, successful):
- `x402-agent-v2`, CallContract(USDC), agent signer, `policies: [v2]` —
  the native `spending_limit` policy is deliberately NOT attached (it
  emits `spending_limit_enforced` during `enforce`).
- Read back: `per_tx_cap = 10,000,000` (1 USDC),
  `spending_limit = 100,000,000` (10 USDC), `period_ledgers = 17280`,
  `merchants = [GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7]`,
  `cached_total_spent = 0`, history empty.
- Rules 2 and 4 read back unchanged (both old policies each); rules on
  the account: 4 (ids 0, 2, 4, 5).

Single-policy fee measurement (SIMULATE ONLY — nothing submitted, no
USDC moved; evidence `/tmp/x402-probe/rule5-fee.json`):
- 0.5 USDC payment under rule 5: **minResourceFee 595,298 stroops**
  (595,398 with the 100-stroop inclusion fee), down 117,676 from the
  two-policy 712,974.
- **Contract events in the simulation: ONLY the `transfer` event** from
  the USDC SAC — blocker (1) is fixed.
- Blocker (2) is **still open**: 595,398 >> the 50,000 default ceiling.
  The fee must come down (or be sponsored/negotiated) before a hosted
  facilitator can settle — that is the remaining Phase 3 work.

## Phase 3 — hosted facilitators settle (2026-12-10)

Blocker (2) is **RESOLVED**: the re-probe against rule 5
(`/tmp/x402-probe/probe.mjs` v3, `/tmp/x402-probe/settle-probe.mjs`;
results `probe-results-rule5.json`, `settle-results.json`) proves
**OZ Channels testnet and AgentSmith both verify AND settle** a REIN
smart-account payment. x402.org cannot (50,000-stroop ceiling).

- OZ `/verify`: `isValid: true`. `/settle`: `success: true`, tx
  `e0c7642786490a509597bc75a8fec607e18847bf6224e76855ddc3d4f34a45e6`
  (ledger 6179663, successful, source = OZ relayer
  `GAZTH33SGIMLIGPQNIVRJMDREM2RKSYCTC6ZJS6MZ2IGJU3GEA7MFJ3Z`).
  (One transient `/settle` call in the v3 probe returned the plugin's
  info page instead of a settlement; the dedicated settle probe with a
  fresh tx settled fine — a gateway hiccup, not a broken endpoint.)
- AgentSmith `/verify`: `isValid: true`. `/settle`: `success: true`,
  tx `fe1f31310e5f486d2cce28f37b05cb22731a0c00b607bbaab6baebea6290795f`
  (ledger 6179661, successful, source = AgentSmith relayer
  `GDKL53MQP6ZURHPAGENBAY7ZZVQCMLBQUKOW3MC33UPG3BXDT7COW3SC`).
- x402.org `/verify`: `isValid: false`,
  `invalid_exact_stellar_payload_fee_exceeds_maximum`: "simulation-derived
  fee **596,486** stroops exceeds ceiling **50,000** stroops".

Fee anatomy (simulate-only measurements): rule 5 cold (first touch
after idle) minResourceFee **595,298–596,633** stroops — mostly
TTL-extension rent; warm (seconds later) **116,680** stroops. Both
above the 50,000 default ceiling, so x402.org cannot settle even warm
payments. OZ and AgentSmith run higher ceilings.

End-to-end merchant demo (AgentSmith facilitator, merchant
`http://localhost:3000`, `scripts/e2e-x402.mjs`; log
`/tmp/x402-probe/e2e-run-3.log`): free route 200; premium without
payment 402 + PAYMENT-REQUIRED; premium paid 0.50 USDC → 200 with
`PAYMENT-RESPONSE {success: true, transaction:
23e735a999bb05666c3ea062b3ecc43d2fcfb90d8c0481639f7a811e7f7dd8d0}`
(tx successful, ledger 6179719, source = AgentSmith relayer
`GCQBPTX3KTB2YJUBE5B7G52X745CDTMOMR5VBMN2DIM7CRCYBUL6AVCB`);
VIP 2.00 USDC (over the 1 USDC cap) denied — 402, stage
`build-failed`, `re-simulation failed: HostError: Error(Auth,
InvalidAction)`, **no transaction hash**. Two earlier e2e runs also
settled: `ee8c25d54f79204419fc2f93bfec60b7abeec03a76d15a7850777c63eaa264cc`
(ledger 6179694) and
`eca03f0719538a022ae111765d3c6570b54227046455b231cfaf4bfcbdb8a0f7`
(ledger 6179701), both successful.

Rule 5 state after Phase 3 (live read): account **37 USDC**,
merchant **13 USDC**, cap 1 USDC, budget 10 USDC / 17,280 ledgers,
**cached_total_spent 2.5 USDC** (5 × 0.5 USDC: 2 probe settles + 3
e2e premiums), 5 history entries, 4 context rules. Full record:
`docs/PHASE3.md`.

## Phase 4 — one-command demo run (2026-12-11)

`./scripts/demo.sh` run in the live repo (commit `a894c5d`):
Phase 2 skipped honestly — main rule 2 budget exhausted (spent 10/10
USDC, headroom 0). Phase 3 x402 e2e passed: free 200, premium 402,
premium paid 0.50 USDC → 200 with `PAYMENT-RESPONSE` settle tx
`03dcf994ac0b63554a86c230f4ef5a5ebf24cee82797e6abbafc66bdb81711a5`
(verified on Horizon: successful, ledger 6180008, source =
AgentSmith relayer `GDCXH5IULFUP…`); VIP 2.00 USDC denied — 402,
stage `build-failed`, `Error(Auth, InvalidAction)`, no tx hash.

Live state after the run (read 2026-12-11 ~01:00 WIB, ledger
6180070): account **36.5 USDC**, merchant **13.5 USDC**; rule 2 spent
10/10 (exhausted until the rolling window moves); rule 5 spent
**3.0/10 USDC** (headroom 7 USDC — ~14 more premium demo runs).
Full record: `docs/PHASE4.md`.

## Clean-clone deployment (Phase 4 verification, 2026-12-11)

Separate throwaway deployment created by the fresh-clone run
(`~/.rein-clean/rein`, `docs/PHASE4.md`): account
`CAQCQNUAGHTW5RIZVRZQI3XUEGCC2LWT5LYBYTSYUS7IWUO4TEQLLCTX`,
rein-policy (v2 code)
`CA2NETNMBIX6773VZPXA6V3XPIURAAZMH44SEITOEEC7WR2T7KEFZWYC`,
spending-limit
`CBXRVWWRAEEW2FDJAELCH5SUFP5PVDBDK2HGXYMLLYHSFCDFB744F5RB`;
main agent rule 1, x402 rule 2. Two full demo runs passed end to end
from a fresh clone (settle txs `5f3b18d9...` ledger 6180462 and
`528287b9...` ledger 6180470). Not the live deployment above — do not
confuse the two.
