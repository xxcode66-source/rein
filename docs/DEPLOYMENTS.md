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
cd contracts && cargo test           # 60 unit tests
cd ../agent && npm test              # 16 unit tests
node ../agent/src/cli.mjs status     # read-only: balances, limits, spend
node agent/phase2.mjs                # live A–G (spends USDC)
# Contract IDs resolve on testnet (Lab / Horizon):
#   https://horizon-testnet.stellar.org/accounts/CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP
# Re-run the checks:
#   cd contracts && cargo test            # 60 unit tests
#   node scripts/deploy.mjs              # resumes from state, re-verifies policy data
#   node scripts/smoke-test.mjs          # approved + rejected payment paths
```
