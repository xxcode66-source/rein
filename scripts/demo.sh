#!/usr/bin/env bash
# REIN one-command demo (Phase 4) — Stellar testnet only.
#
#   ./scripts/demo.sh [--skip-bootstrap] [--skip-phase2] [--fresh-x402-rule]
#
# What it does, in order:
#   0. Prerequisite checks (Node >= 22, npm, cargo, Stellar CLI).
#   1. `npm install` once at the repo root (npm workspaces; the JS SDK is
#      hoisted once — never install it inside a subdirectory).
#   2. `stellar contract build` — only if the three contract wasms are
#      missing (a fresh clone has no target/, which is gitignored).
#   3. Bootstrap (skipped with --skip-bootstrap, and skipped automatically
#      when scripts/.deploy-state.json already exists):
#        - node scripts/deploy.mjs — creates FRESH testnet identities
#          (owner/agent/merchant, mode 600, gitignored), funds them via
#          Friendbot, uploads + deploys the three contracts, wires the
#          main agent rule (cap 1 USDC, budget 10 USDC / 17,280 ledgers).
#        - node scripts/fund-account.mjs 10 — buys 10 testnet USDC on the
#          DEX with the owner's XLM and pays it to the smart account
#          (Friendbot &asset= does NOT deliver USDC to contract
#          addresses; Circle faucet is manual/captcha), then creates the
#          demo merchant's USDC trustline (without it the SAC balance()
#          traps with Contract #13 and the premium payment cannot credit
#          the merchant — found by the Phase 4 clean-clone run).
#        - node scripts/add-x402-rule.mjs — adds the x402 rule (rein-policy
#          v2 only, cap 1 USDC, budget 10 USDC).
#   4. Phase 2 direct payments (skipped with --skip-phase2, and skipped
#      honestly when the main rule's budget has no 0.5 USDC headroom —
#      that is the budget working, not a demo bug). The headroom check
#      (scripts/demo-headroom.mjs) exits 0 = headroom, 1 = genuinely
#      exhausted, 2 = crashed — a crash is reported as FAILED, never as
#      "exhausted" (a crash was misread as exhausted in the first
#      clean-clone run; see demo-headroom.mjs).
#        node agent/demo.mjs — approved 0.5 USDC payment (real tx hash),
#        over-cap 2 USDC denial, unknown-merchant denial. Spends 0.5 USDC.
#   5. Phase 3 x402 end-to-end (the core of the demo):
#        - starts the merchant API on http://localhost:3000
#          (AgentSmith testnet facilitator, no key needed),
#        - node scripts/e2e-x402.mjs — free route 200, premium without
#          payment 402, premium paid 0.50 USDC via fetchWithX402
#          (200 + PAYMENT-RESPONSE with the settle tx hash), VIP 2 USDC
#          denied (over the 1 USDC cap, no tx hash). Spends 0.50 USDC
#          from the x402 rule's budget.
#        - stops the merchant.
#
# Total spend per full run: 1.00 testnet USDC (0.5 direct + 0.5 x402).
# Each rule has its own 10 USDC rolling daily budget, so ~20 full runs
# fit in a fresh deployment before the rolling window must move. If the
# x402 rule's budget is exhausted, the demo creates a fresh x402 rule
# once (--fresh-x402-rule does the same up front); if the main rule's
# budget is exhausted, the Phase 2 part is skipped with a note.
#
# Exit code: 0 only if every part that ran passed (or was skipped for an
# honestly reported exhausted budget). Any unexpected failure fails the
# demo — nothing is faked. Evidence (tx hashes) is printed at the end.
#
# From a fresh clone, the whole flow is:
#   git clone <repo> && cd <repo> && ./scripts/demo.sh
# (plus the one-time toolchain install in README "How to run").

set -u
cd "$(dirname "$0")/.."
REPO="$(pwd)"
PORT="${PORT:-3000}"
MERCHANT_PID=""
PART_PHASE2="not run"
PART_X402="not run"

SKIP_BOOTSTRAP=0
SKIP_PHASE2=0
FRESH_X402_RULE=0
for arg in "$@"; do
  case "$arg" in
    --skip-bootstrap) SKIP_BOOTSTRAP=1 ;;
    --skip-phase2) SKIP_PHASE2=1 ;;
    --fresh-x402-rule) FRESH_X402_RULE=1 ;;
    --help|-h)
      echo "Usage: ./scripts/demo.sh [--skip-bootstrap] [--skip-phase2] [--fresh-x402-rule]"
      exit 0 ;;
    *) echo "demo.sh: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

fail() { echo "demo.sh: ERROR: $*" >&2; }
note() { echo "demo.sh: $*"; }

cleanup() {
  if [ -n "$MERCHANT_PID" ]; then
    kill "$MERCHANT_PID" 2>/dev/null || true
    wait "$MERCHANT_PID" 2>/dev/null || true
    MERCHANT_PID=""
  fi
}
trap cleanup EXIT

# Resolve the x402 rule id + policy id from the deploy state (same
# resolution as agent/src/config.mjs loadX402Config). Prints "ruleId
# policyId" or nothing on failure.
resolve_x402() {
  node --input-type=module -e "
    import { loadX402Config } from './agent/src/config.mjs';
    const c = loadX402Config();
    console.log(c.ruleId + ' ' + c.reinPolicyId);
  " 2>/dev/null || true
}

# --- 0. Prerequisites -------------------------------------------------
for cmd in node npm cargo stellar; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    fail "required command '$cmd' not found on PATH."
    echo "Install the toolchain first (see README 'How to run'):" >&2
    echo "  Node >= 22.12 (https://nodejs.org), Rust stable + wasm32v1-none" >&2
    echo "  (rustup: https://rustup.rs), Stellar CLI 30.0.1" >&2
    echo "  (https://developers.stellar.org/docs/tools/cli)" >&2
    echo "Make sure ~/.cargo/bin is on PATH: export PATH=\"\$HOME/.cargo/bin:\$PATH\"" >&2
    exit 1
  fi
done
node -e "const [maj] = process.versions.node.split('.').map(Number); if (maj < 22) { console.error('demo.sh: Node >= 22.12 required, found ' + process.versions.node); process.exit(1); }"
note "prereqs ok: node $(node --version), npm $(npm --version), $(cargo --version), $(stellar --version | head -1)"

# --- 1. Install JS dependencies (once, at the repo root) --------------
note "installing JS dependencies (npm workspaces, repo root)..."
npm install --no-audit --no-fund || { fail "npm install failed"; exit 1; }

# --- 2. Build contracts (only if the wasms are missing) ---------------
WASM_DIR="contracts/target/wasm32v1-none/release"
if [ ! -f "$WASM_DIR/rein_policy.wasm" ] || [ ! -f "$WASM_DIR/rein_account.wasm" ] || [ ! -f "$WASM_DIR/spending_limit_policy.wasm" ]; then
  note "building contracts (stellar contract build)..."
  (cd contracts && stellar contract build) || { fail "stellar contract build failed"; exit 1; }
else
  note "contract wasms present, skipping build (delete $WASM_DIR to force a rebuild)"
fi

# --- 3. Bootstrap (fresh clone only) ----------------------------------
if [ "$SKIP_BOOTSTRAP" -eq 0 ] && [ ! -f scripts/.deploy-state.json ]; then
  note "no deploy state — bootstrapping a fresh testnet deployment..."
  node scripts/deploy.mjs || { fail "deploy failed"; exit 1; }
  node scripts/fund-account.mjs 10 || { fail "funding the account failed"; exit 1; }
  node scripts/add-x402-rule.mjs || { fail "adding the x402 rule failed"; exit 1; }
elif [ "$SKIP_BOOTSTRAP" -eq 0 ]; then
  note "deploy state present — skipping bootstrap (delete scripts/.deploy-state.json to redeploy from scratch)"
  # The x402 rule may still be missing (e.g. a state file from Phase 1/2).
  node scripts/add-x402-rule.mjs || { fail "adding the x402 rule failed"; exit 1; }
fi
if [ "$FRESH_X402_RULE" -eq 1 ]; then
  note "creating a fresh x402 rule (--fresh-x402-rule)..."
  node scripts/add-x402-rule.mjs --force || { fail "creating a fresh x402 rule failed"; exit 1; }
fi

# --- 4. Phase 2 direct payments ---------------------------------------
if [ "$SKIP_PHASE2" -eq 1 ]; then
  PART_PHASE2="skipped (--skip-phase2)"
  note "skipping Phase 2 direct payments (--skip-phase2)"
else
  note "Phase 2: checking main-rule budget headroom (need 0.5 USDC)..."
  node scripts/demo-headroom.mjs 0.5
  HEADROOM_EXIT=$?
  if [ "$HEADROOM_EXIT" -eq 0 ]; then
    note "Phase 2: running agent/demo.mjs (approved + over-cap + unknown-merchant)..."
    if node agent/demo.mjs; then
      PART_PHASE2="PASSED"
    else
      PART_PHASE2="FAILED"
      fail "agent/demo.mjs failed — see output above"
    fi
  elif [ "$HEADROOM_EXIT" -eq 1 ]; then
    PART_PHASE2="SKIPPED (main-rule budget exhausted — the budget is working, not a demo bug; wait for the rolling window or redeploy)"
    note "Phase 2 skipped: main-rule budget exhausted (see demo-headroom output above)"
  else
    PART_PHASE2="FAILED (demo-headroom crashed, exit $HEADROOM_EXIT — not an exhausted budget)"
    fail "demo-headroom failed unexpectedly — see output above"
  fi
fi

# --- 5. Phase 3 x402 end-to-end ---------------------------------------
note "Phase 3: checking x402-rule budget headroom (need 0.5 USDC)..."
read -r X402_RULE_ID X402_POLICY_ID <<EOF || true
$(resolve_x402)
EOF
if [ -z "${X402_RULE_ID:-}" ] || [ -z "${X402_POLICY_ID:-}" ]; then
  fail "could not resolve the x402 rule (run scripts/add-x402-rule.mjs)"
  PART_X402="FAILED (no x402 rule)"
else
  REIN_AGENT_RULE_ID="$X402_RULE_ID" REIN_POLICY_CONTRACT_ID="$X402_POLICY_ID" node scripts/demo-headroom.mjs 0.5
  HEADROOM_EXIT=$?
  if [ "$HEADROOM_EXIT" -eq 0 ]; then
    : # headroom ok — fall through to the merchant/e2e run below
  elif [ "$HEADROOM_EXIT" -eq 1 ]; then
    note "x402 rule budget exhausted — creating a fresh x402 rule once and retrying..."
    if node scripts/add-x402-rule.mjs --force; then
      read -r X402_RULE_ID X402_POLICY_ID <<EOF || true
$(resolve_x402)
EOF
      if [ -z "${X402_RULE_ID:-}" ] || [ -z "${X402_POLICY_ID:-}" ]; then
        PART_X402="FAILED (could not resolve the fresh x402 rule)"
        fail "resolve_x402 returned nothing after --force"
      else
        REIN_AGENT_RULE_ID="$X402_RULE_ID" REIN_POLICY_CONTRACT_ID="$X402_POLICY_ID" node scripts/demo-headroom.mjs 0.5
        RETRY_EXIT=$?
        if [ "$RETRY_EXIT" -eq 0 ]; then
          note "fresh x402 rule has headroom — continuing"
        elif [ "$RETRY_EXIT" -eq 1 ]; then
          PART_X402="FAILED (x402-rule budget exhausted and a fresh rule did not help)"
          fail "x402 rule budget exhausted; wait for the rolling window (~24h) or redeploy"
        else
          PART_X402="FAILED (demo-headroom crashed on the fresh rule, exit $RETRY_EXIT — not an exhausted budget)"
          fail "demo-headroom failed unexpectedly — see output above"
        fi
      fi
    else
      PART_X402="FAILED (could not create a fresh x402 rule)"
      fail "add-x402-rule.mjs --force failed"
    fi
  else
    PART_X402="FAILED (demo-headroom crashed, exit $HEADROOM_EXIT — not an exhausted budget)"
    fail "demo-headroom failed unexpectedly — see output above"
  fi
  if [ "$PART_X402" = "not run" ]; then
    note "Phase 3: starting merchant on http://localhost:$PORT (AgentSmith facilitator)..."
    NODE_USE_ENV_PROXY=1 PORT="$PORT" node merchant/src/server.mjs > /tmp/rein-demo-merchant.log 2>&1 &
    MERCHANT_PID=$!
    READY=0
    for _ in $(seq 1 30); do
      if node -e "fetch('http://localhost:$PORT/api/free').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
        READY=1
        break
      fi
      sleep 1
    done
    if [ "$READY" -ne 1 ]; then
      fail "merchant did not become ready on http://localhost:$PORT (log: /tmp/rein-demo-merchant.log)"
      PART_X402="FAILED (merchant not ready)"
    else
      note "merchant ready — running scripts/e2e-x402.mjs..."
      if NODE_USE_ENV_PROXY=1 node scripts/e2e-x402.mjs "http://localhost:$PORT"; then
        PART_X402="PASSED"
      else
        PART_X402="FAILED"
        fail "scripts/e2e-x402.mjs failed — see SUMMARY above"
      fi
    fi
    cleanup
  fi
fi

# --- Evidence summary ---------------------------------------------------
echo ""
echo "================ REIN DEMO EVIDENCE ================"
echo "Phase 2 direct payments: $PART_PHASE2"
echo "Phase 3 x402 end-to-end: $PART_X402"
if [ -f scripts/.deploy-state.json ]; then
  node --input-type=module -e "
    import fs from 'node:fs';
    const s = JSON.parse(fs.readFileSync('scripts/.deploy-state.json', 'utf8'));
    console.log('smart account: ' + (s.contracts?.account ?? s.accountId ?? '?'));
    console.log('rein-policy:   ' + (s.contracts?.reinPolicy ?? '?'));
    console.log('rein-policy v2 (x402): ' + (s.contracts?.reinPolicyV2 ?? s.x402?.reinPolicyId ?? '?'));
    console.log('main agent rule: ' + (s.agentRuleId ?? '?') + ' | x402 rule: ' + (s.x402?.ruleId ?? s.x402Rule5Id ?? '?'));
  " 2>/dev/null || true
fi
E2E_FILE="${E2E_RESULTS_FILE:-/tmp/x402-probe/e2e-results.json}"
if [ -f "$E2E_FILE" ]; then
  E2E_FILE="$E2E_FILE" node --input-type=module -e "
    import fs from 'node:fs';
    const r = JSON.parse(fs.readFileSync(process.env.E2E_FILE, 'utf8'));
    console.log('x402 premium settle tx: ' + (r.summary?.settleTx ?? r.paidPremium?.paymentResponse?.transaction ?? 'none'));
    console.log('x402 VIP denial (no tx expected): status ' + (r.deniedVip?.status ?? '?') + ', stage ' + (r.deniedVip?.stage ?? '?'));
  " 2>/dev/null || true
fi
echo "======================================================"

case "$PART_PHASE2" in
  FAILED) echo "DEMO: FAILED"; exit 1 ;;
esac
case "$PART_X402" in
  FAILED*) echo "DEMO: FAILED"; exit 1 ;;
esac
echo "DEMO: PASSED — limits enforced on-chain, as designed."
exit 0
