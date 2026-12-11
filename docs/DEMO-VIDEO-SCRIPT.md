# Demo video script — REIN (60–90 seconds)

One take, screen recording, terminal + browser. Every command below
runs today against the live testnet deployment (verified 2026-12-11:
`./scripts/demo.sh` PASSED, settle tx
`792be9c928b90e2c07024996195707a52ab1131f522a2e2f549b746ae0a2dfa9`;
dashboard verified at http://localhost:4173). Record at 1080p, terminal
font large enough to read hashes.

**Before recording (not on camera):**
- `cd ~/workspace/rein && npm install` (once).
- Check budget headroom so the paid shot succeeds:
  `node agent/src/cli.mjs status` — the x402 rule (id 5) needs ≥0.5
  USDC headroom. If exhausted, wait for the rolling window or run
  `node scripts/add-x402-rule.mjs --force` for a fresh rule.
- Dashboard terminal ready: `NODE_USE_ENV_PROXY=1 npm run dashboard`
  (drop the env prefix off this VM), browser open at
  http://localhost:4173. Merchant terminal ready but not started:
  `NODE_USE_ENV_PROXY=1 node merchant/src/server.mjs`.

---

## Shot list

### 0:00–0:12 — The problem (browser: dashboard, account strip + rules)

**On screen:** dashboard top: smart account `CBSI23FB…`, balance,
rule 2 + rule 5 cards (cap 1 USDC, budget 10 USDC, spent/remaining).

**Narration:** "This is REIN: a Stellar smart account that lets an AI
agent spend money — but only inside limits enforced on-chain, at
payment time. Per-transaction cap: one dollar. Daily budget: ten.
Merchant allowlist: one address. If the agent gets prompt-injected,
the worst case is the daily budget — never the whole wallet."

### 0:12–0:25 — Set the policy (browser: dashboard policy form)

**On screen:** in the rule 5 card, type a new cap (e.g. `1.25`) →
**Set cap** → output shows the tx hash and read-back verification.
Then set it back to `1` (or leave it — say which). Point at the
"MOCK/demo-only auth" label while it runs.

**Narration:** "The owner sets the limits here. Every change is a real
testnet transaction, verified by reading the policy back from chain.
Management auth in this demo is a labelled mock — the passkey panel
below is the real Smart Account Kit flow; wiring it to this account
is the next step, and the README says so."

### 0:25–0:50 — Agent pays x402 premium (terminal)

**On screen (terminal 1):**
```sh
NODE_USE_ENV_PROXY=1 node merchant/src/server.mjs
```
**On screen (terminal 2):**
```sh
NODE_USE_ENV_PROXY=1 node scripts/e2e-x402.mjs http://localhost:3000
```
Let steps 0–2 print: free 200 → premium without payment **402** →
`fetchWithX402` pays 0.50 USDC → **200** + `PAYMENT-RESPONSE` with the
settle tx hash. Zoom/highlight the hash.

**Narration:** "The agent hits a paywalled API. 402 — payment required.
It signs an authorization, the facilitator verifies and settles, and
the merchant serves the content. That hash is a real Stellar testnet
transaction: half a dollar, out of the smart account, inside the
limits."

### 0:50–1:05 — Over-cap VIP denied (same terminal output, step 3)

**On screen:** step 3 prints: VIP 2.00 USDC → **402, stage
build-failed**, `Error(Auth, InvalidAction)`, and the summary line
`deniedHasTxHash: false`.

**Narration:** "Now the same agent tries the VIP route — two dollars,
above its one-dollar cap. Denied. Not by the merchant, not by the
facilitator — by the contract, inside authorization. There is no
transaction hash, because the payment could never exist."

### 1:05–1:25 — Revoke + denied (browser: dashboard revoke demo)

**On screen:** dashboard revoke-demo panel: **Create demo rule** →
**Pay 0.1 USDC** (allowed, tx hash) → **Revoke** → **Pay again**
(denied, `POLICY_DENIED`, no tx hash). Scroll to history: allowed rows
with Horizon links, denied rows without hashes.

**Narration:** "And the kill switch. Create a demo rule, payment goes
through. Revoke it — the very next payment is denied. The history
shows both: allowed payments link to Horizon; denials have no hash,
because a denied payment never reaches a ledger."

### 1:25–1:30 — Close (terminal or README)

**On screen:** README top + the one command:
```sh
./scripts/demo.sh
```

**Narration:** "REIN. Real limits, enforced by the contract — not by
the prompt. One command runs the whole demo from a fresh clone."

---

## Timing / fallback notes

- Total narration ≈ 85 seconds at a calm pace. If it runs long, cut
  the policy-edit shot to just the read-back output (saves ~8s) — do
  not cut the denial or the revoke; they are the product.
- If the facilitator is slow, the auth entry can expire (~60s) and the
  premium step fails without spending anything: just re-run the e2e
  command. Budget headroom check before recording prevents the
  exhausted-budget failure.
- Do not show `scripts/.deploy-identities.json`, `.env`, or any secret
  key on screen. The dashboard and CLI only print public keys.
- Testnet only — say it once if the audience might miss it (the
  dashboard and README already label it).
