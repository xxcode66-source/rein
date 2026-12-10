# Phase 3 — Merchant demo + x402: DONE 2026-12-10

**Verdict: hosted x402 facilitators CAN settle REIN smart-account
payments.** OZ Channels testnet and AgentSmith both `/verify` AND
`/settle` a payment from the REIN smart account under x402 rule 5
(rein-policy v2 only). x402.org cannot — its 50,000-stroop fee ceiling
is below what a smart-account payment costs. The end-to-end merchant
demo pays 0.50 USDC through AgentSmith and denies an over-cap payment
with no transaction hash.

## 1. Facilitator probe (rule 5) — the verdict

Probe: `/tmp/x402-probe/probe.mjs` (v3, retargeted at rule 5) and
`/tmp/x402-probe/settle-probe.mjs`. Both build a fresh 0.5 USDC
payment under rule 5, strip the envelope signatures, and call the
facilitators. Run with `NODE_USE_ENV_PROXY=1` (Node fetch bypasses
proxy env vars otherwise — the first probe attempt died on
`HeadersTimeoutError` for exactly this reason). Results:
`/tmp/x402-probe/probe-results-rule5.json`,
`/tmp/x402-probe/settle-results.json`.

| Facilitator | `/supported` | `/verify` (rule 5) | `/settle` (rule 5) |
|---|---|---|---|
| OZ Channels testnet (`channels.openzeppelin.com/x402/testnet`, throwaway testnet key via `OZ_API_KEY`) | stellar:testnet exact, `areFeesSponsored: true` | **isValid: true** | **success: true**, tx `e0c7642786490a509597bc75a8fec607e18847bf6224e76855ddc3d4f34a45e6` (ledger 6179663, source = OZ relayer `GAZTH33SGIMLIGPQNIVRJMDREM2RKSYCTC6ZJS6MZ2IGJU3GEA7MFJ3Z`) |
| AgentSmith (`testnet.agentsmith.xyz/facilitator`, no key) | stellar:testnet exact + upto, `areFeesSponsored: true` | **isValid: true** | **success: true**, tx `fe1f31310e5f486d2cce28f37b05cb22731a0c00b607bbaab6baebea6290795f` (ledger 6179661, source = AgentSmith relayer `GDKL53MQP6ZURHPAGENBAY7ZZVQCMLBQUKOW3MC33UPG3BXDT7COW3SC`) |
| x402.org (`x402.org/facilitator`, no key) | stellar:testnet exact, `areFeesSponsored: true` | **isValid: false** — `invalid_exact_stellar_payload_fee_exceeds_maximum`: "simulation-derived fee **596,486** stroops exceeds ceiling **50,000** stroops" | not attempted (verify failed) |

Both settlement transactions are `successful: true` on Horizon
(verified with `curl https://horizon-testnet.stellar.org/transactions/<hash>`).

### Why the probe v2 (rule 4) verdict was different

The first probe (rule 4, rein-policy v1 + native `spending_limit`):

| Facilitator | `/verify` (rule 4) |
|---|---|
| OZ | `invalid_exact_stellar_payload_event_not_transfer` ("Non-transfer contract event detected") |
| x402.org | `invalid_exact_stellar_payload_fee_exceeds_maximum` ("simulation-derived fee **713,074** stroops exceeds ceiling 50,000") |
| AgentSmith | `invalid_exact_stellar_payload_event_not_transfer` |

Two independent blockers, both proven by that run:

1. **Policy events.** The simulation emitted `rein_policy_enforced`
   (v1) + `spending_limit_enforced` (native) + `transfer` contract
   events. The reference facilitator's `validateSimulationEvents`
   rejects any non-transfer contract event. Fixed by rein-policy v2
   (no event in `enforce`) + rule 5 attaching only v2 — the rule-5
   simulation emits **only** the USDC `transfer` event
   (`/tmp/x402-probe/rule5-fee.json`).
2. **Fee.** minResourceFee 712,974 (rule 4) vs the 50,000 default
   ceiling. Removing one policy cut it to 595,298 (rule 5), still
   ~12× the default. OZ and AgentSmith run higher ceilings (both
   verified the 596k-fee payment); x402.org runs the 50,000 default.

### Fee anatomy (measured, simulate-only)

- Rule 5, cold (first touch after idle): **minResourceFee 595,298–
  596,633 stroops** (596,398–596,486 with the 100-stroop inclusion
  fee). The bulk is **TTL-extension rent**: the first simulation
  after a long idle period extends the policy/account entry TTLs.
- Rule 5, warm (second payment seconds later): **minResourceFee
  116,680 stroops**. Still above the 50,000 default ceiling, so even
  warm REIN payments cannot settle on x402.org.
- Rule 4 baseline (two policies): 712,974. One policy removed
  ~117,676 stroops.

### OZ `/settle` quirk (transient, not a blocker)

The v3 probe's single `/settle` call to OZ returned the plugin's
info page (`{"availableEndpoints": [...], "message": "OpenZeppelin
Relayer X402 Facilitator Plugin"}` — the `handleDefault()` response)
instead of a settlement. The dedicated settle probe
(`settle-probe.mjs`, fresh tx, same body shape) then settled
successfully on OZ. The v3 response was a transient routing hiccup
on the public testnet gateway, not a broken endpoint — the OZ plugin
source (`OpenZeppelin/relayer-plugin-x402-facilitator`, `src/handler.ts`)
has a real `/settle` route, and it works.

### Probe protocol facts (from `@x402/stellar` 2.33.0 + live runs)

- Payload: `{ x402Version: 2, accepted: requirements, payload:
  { transaction: base64 XDR of the FULL tx envelope } }`.
- The payload transaction must have **signed auth entries and NO
  envelope signatures** — the facilitator rebuilds the tx with
  itself as source at settle time. A signed envelope is rejected
  with `invalid_exact_stellar_payload_has_envelope_signatures`
  (proven in the v1 probe).
- Auth-entry expiration must be latestLedger **+12**, not +100
  (facilitator tolerance ≈ latest + maxTimeoutSeconds/5s ledgers).
- A denied x402 attempt produces **no transaction hash**, only a
  `/verify` failure.

## 2. Contract change: rein-policy v2 + x402 rule 5

Done by a delegated subagent (commits `9bab801`, `dac5550`,
`6985b25` — see `docs/DEPLOYMENTS.md`, "rein-policy v2 + x402 rule
5"):

- `rein-policy` v2 (`CBZ4SJU7K6ZJ64GJTIU4MWWSU55YHC5CEPPDXHEIZZQ6VV5U2KU6GDHY`,
  WASM sha256 `9b558312cc5d9f2200889243b8aae16207c5e19f705556967d2270b4d33ea377`,
  20,103 bytes): **no `ReinPolicyEnforced` event in `enforce`**
  (management events kept — they never fire on the payment path)
  and the **rolling daily budget moved into rein-policy**
  (same `(account, rule)` key, bounded spend history + cached
  total, `checked_add`, zero-amount exempt, new errors
  `SpendingLimitExceeded = 3311`, `HistoryCapacityExceeded = 3312`,
  owner-gated `set_spending_limit`). The native OZ `spending_limit`
  policy also emits an event in `enforce` and cannot be silenced
  without forking OZ, so it stays off x402 rules.
- `MAX_HISTORY_ENTRIES` is **813, not 815**: this entry also carries
  the merchant allowlist, so 814 spends serialize to 65,544 bytes —
  8 over the 65,536 host limit (measured: value XDR = 284 +
  80/entry). 813 fits (65,464 bytes). Same principle as OZ, correct
  number for this wider struct.
- Rule **5** (`x402-agent-v2`): CallContract(USDC), agent
  `GDRZUB7GWB7AHQKS4NUQFIVSUSCOJLQIQMD2BZJ7BGQ6HRPESAKWQUB6`,
  policies: only rein-policy v2. Cap 1 USDC, budget 10 USDC /
  17,280 ledgers, merchant `GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7`
  allowlisted. Created tx
  `516c8ddeddc6b613311e4c8f1881ee651b565cf517558153477bedfca6564ecf`
  (ledger 6179492). Rules 2 and 4 unchanged; account now has 4
  rules (0, 2, 4, 5).
- Contract tests: **76/76** (rein-policy 45, rein-account 14,
  spending-limit-policy 17).

## 3. What was built

### `agent/src/x402.mjs` — REIN x402 client

- `stripEnvelopeSignatures()` — XDR-level strip (SDK 17.4.0:
  `envelope.v1.signatures` is a plain array; `Transaction` objects
  are immutable, so the XDR is manipulated, not the object).
- `buildX402Payment()` — smart-account payment via
  `assembleSmartAccountTx` (expirationLedgerOffset 12), using the
  merchant's requirements as the accepted payload.
- `fetchWithX402()` — wrapFetch-style: GET → 402 → decode
  PAYMENT-REQUIRED → build → re-request with PAYMENT-SIGNATURE →
  resource, or a denial object (`{ ok: false, stage: 'denied' |
  'build-failed', ... }`, no tx hash) when the payment is rejected.
- `verifyPayment()` / `settlePayment()` — direct facilitator probe
  helpers.
- `decodePaymentResponseHeader()` — the PAYMENT-RESPONSE header is
  **base64 JSON** per spec; the first e2e runs warned "no usable
  header" because the client JSON-parsed the base64 value directly.
  Fixed + unit-tested (regression test uses the real e2e settle tx
  hash as the fixture value).
- Agent tests: **23/23** (16 pre-existing + 6 x402 + 1
  payment-response regression test).

### `merchant/` — Express + `@x402/express` demo API

- `GET /api/free` — 200, no payment.
- `GET /api/premium` — 0.50 testnet USDC to the allowlisted
  merchant.
- `GET /api/vip` — 2.00 testnet USDC: **above the agent's 1 USDC
  per-tx cap**, so the payment is denied (the denial demo).
- Facilitator via `REIN_FACILITATOR_URL`, default
  `https://testnet.agentsmith.xyz/facilitator` (no key; proven live).
  OZ Channels works too:
  `REIN_FACILITATOR_URL=https://channels.openzeppelin.com/x402/testnet`
  + `REIN_FACILITATOR_API_KEY=<throwaway testnet key>` (sent via
  `HTTPFacilitatorClient.createAuthHeaders`, keyed per path).
  Self-hosted fallback: `REIN_FACILITATOR_URL=http://localhost:4100`.

### `facilitator/` — self-hosted facilitator (fallback)

Runs the reference `@x402/stellar` `ExactStellarScheme` with
`maxTransactionFeeStroops` raised to **1,000,000** (env
`REIN_FACILITATOR_MAX_FEE`; a bounded safety limit — the
facilitator never pays more per settlement; REIN needs ~596k cold /
~117k warm). Endpoints `GET /supported`, `POST /verify`,
`POST /settle`. Signer secret via `REIN_FACILITATOR_SECRET`
(env only, never committed). Smoke-tested live 2026-12-10:
started, auto-funded via Friendbot (10,000 testnet XLM),
`GET /supported` returned the exact/stellar:testnet kind with
`areFeesSponsored: true`; server then stopped. It is the fallback
if the hosted facilitators are unreachable — the demo does not
need it (the merchant defaults to AgentSmith).

### `scripts/e2e-x402.mjs` — end-to-end demo script

Runs the four-step flow against a running merchant and writes
evidence to `/tmp/x402-probe/e2e-results.json`.

## 4. End-to-end live evidence (2026-12-10)

Merchant on `http://localhost:3000` (AgentSmith facilitator),
`node scripts/e2e-x402.mjs http://localhost:3000`
(log `/tmp/x402-probe/e2e-run-3.log`):

| Step | Result |
|---|---|
| `GET /api/free` | **200** — free content, no payment |
| `GET /api/premium` (no payment) | **402** + `PAYMENT-REQUIRED` header present |
| `fetchWithX402 /api/premium` (0.50 USDC) | **200** — premium content served. `PAYMENT-RESPONSE: {success: true, payer: CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP, transaction: 23e735a999bb05666c3ea062b3ecc43d2fcfb90d8c0481639f7a811e7f7dd8d0, network: stellar:testnet}`. Tx **successful** on Horizon, ledger **6179719**, source = AgentSmith relayer `GCQBPTX3KTB2YJUBE5B7G52X745CDTMOMR5VBMN2DIM7CRCYBUL6AVCB`. |
| `fetchWithX402 /api/vip` (2.00 USDC, over the 1 USDC cap) | **402, stage `build-failed`**: `re-simulation failed: HostError: Error(Auth, InvalidAction)`. **No transaction hash.** |

The over-cap denial happens at **build time**: the policy rejects
the transfer during the client's own simulation, so no payable
transaction can even be constructed — nothing reaches the merchant.
That is the denial, recorded verbatim above. (A facilitator-side
`/verify` denial would surface identically — simulation failure —
but the client cannot produce a violating payload to send it.)

Two earlier e2e runs (before the PAYMENT-RESPONSE parse fix) also
settled, verified on Horizon via the merchant's payment stream:
run 1 tx `ee8c25d54f79204419fc2f93bfec60b7abeec03a76d15a7850777c63eaa264cc`
(ledger 6179694), run 2 tx
`eca03f0719538a022ae111765d3c6570b54227046455b231cfaf4bfcbdb8a0f7`
(ledger 6179701), both `successful: true`.

Rule 5 state after Phase 3 (live read, `agent.status()` with
rule 5): account **37 USDC**, merchant **13 USDC**, per-tx cap
**1 USDC**, daily budget **10 USDC** / 17,280 ledgers,
**cached_total_spent 2.5 USDC** (5 × 0.5 USDC: 2 probe settles +
3 e2e premiums), 5 history entries, 4 context rules.

## 5. x402-vs-fallback decision

**x402 (hosted) is the path — no fallback needed for the demo.**
OZ Channels and AgentSmith both settle REIN smart-account payments
on testnet, with fees sponsored. The merchant defaults to
AgentSmith (no key management); OZ is the documented alternative
(key via env). The self-hosted facilitator stays as the fallback
for environments where the hosted ones are unreachable, and as
proof the settlement works with a raised ceiling alone. x402.org
is documented as unable to settle (50,000-stroop ceiling) — a
fact, not a gap in the demo.

## 6. Bugs found and fixed in Phase 3

1. **PAYMENT-RESPONSE parse** (`agent/src/x402.mjs`): the client
   JSON-parsed the header value directly; the spec value is base64
   JSON. Fixed with `decodePaymentResponseHeader()` (base64 first,
   raw JSON fallback) + regression unit test. The first two e2e
   runs settled fine but could not surface the tx hash from the
   header.
2. **`ReinAgent.status()` for rein-policy-only rules**
   (`agent/src/client.mjs`): it assumed the native spending-limit
   policy is attached and crashed (`BigInt(undefined)`) for rule 5.
   Fixed: `spendData()` resolving to `{ error }` (no native policy
   installed) now falls back to rein-policy v2's own budget fields.
   Rule 2 behavior unchanged. Verified live for rule 5 (see §4).

## 7. Verify commands

```sh
export PATH="$HOME/.cargo/bin:$PATH"
cd contracts && cargo test            # 76/76
cd contracts && stellar contract build  # exit 0
cd agent && npm test                  # 23 pass
node agent/src/cli.mjs status         # rule 2 (exhausted 10/10); rule 5 via ReinAgent.status() — see §4
# Merchant demo (needs NODE_USE_ENV_PROXY=1 on this VM for the facilitator calls):
NODE_USE_ENV_PROXY=1 node merchant/src/server.mjs   # terminal 1
NODE_USE_ENV_PROXY=1 node scripts/e2e-x402.mjs http://localhost:3000  # terminal 2
# Re-probe hosted facilitators (scratch):
OZ_API_KEY=<testnet key> NODE_USE_ENV_PROXY=1 node /tmp/x402-probe/probe.mjs
OZ_API_KEY=<testnet key> NODE_USE_ENV_PROXY=1 node /tmp/x402-probe/settle-probe.mjs
```

## 8. Remaining risks

1. **x402.org fee ceiling (50,000 stroops) is below REIN's
   cost (~596k cold / ~117k warm).** Only matters if a demo or
   judge insists on x402.org specifically. Mitigations available:
   OZ/AgentSmith (work), self-hosted facilitator (works), or a
   future fee-reduction pass (TTL handling dominates the cold cost).
2. **Hosted facilitators are third parties.** OZ's one transient
   `/settle` routing hiccup (see §1) shows they can flake; the
   self-hosted fallback covers it. Their testnet keys/endpoints
   can change without notice — the probe scripts re-verify in
   minutes.
3. **Auth-entry expiry (~60s).** A slow merchant/facilitator round
   trip can expire the payment before settlement; the client
   rebuilds on retry (fetchWithX402 does not retry today — a
   Phase 4/6 hardening item, not a demo blocker).
4. **Rule 5 budget is finite (10 USDC, 2.5 spent).** The demo
   spends 0.50 USDC per run; after 15 more runs the budget is
   exhausted until the rolling window moves. Re-running the demo
   many times needs a fresh rule or a budget top-up (owner action).
5. **`docs/ARCHITECTURE.md` still describes the budget as
   native-only** (one-line follow-up — rein-policy v2 now also
   enforces it).

## 9. Next step — Phase 4

Docs + one-command demo: fold the merchant + e2e into the
one-command demo (`scripts/demo.sh`), finalize the README demo
flow, and record the Phase 3 evidence in `docs/DEPLOYMENTS.md`.
Then Phase 5 (dashboard) and Phase 6 (polish + submit Dec 27–28).
