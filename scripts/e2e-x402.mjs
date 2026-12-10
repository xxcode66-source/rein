// REIN x402 end-to-end demo (Phase 3).
//
// Requires the merchant running (`node merchant/src/server.mjs`, default
// port 3000) with its facilitator reachable (default: AgentSmith testnet,
// no key). Uses the x402 rule from the deploy state (see
// scripts/add-x402-rule.mjs): rein-policy v2 only, cap 1 USDC, budget
// 10 USDC, merchant allowlisted. The rule ID and policy contract ID are
// resolved by `loadX402Config` (env REIN_X402_RULE_ID /
// REIN_POLICY_V2_CONTRACT_ID, .env, then scripts/.deploy-state.json) —
// never hardcoded, so a fresh `scripts/deploy.mjs` + `add-x402-rule.mjs`
// run works without editing this file.
//
// Steps:
//   1. GET /api/premium with NO payment -> expect HTTP 402 + PAYMENT-REQUIRED.
//   2. fetchWithX402 /api/premium (0.50 USDC) -> expect HTTP 200 + premium
//      content + PAYMENT-RESPONSE header carrying the settle tx hash.
//   3. fetchWithX402 /api/vip (2.00 USDC, over the 1 USDC per-tx cap) ->
//      expect DENIAL: HTTP 402, no tx hash. The exact denial body is
//      recorded verbatim.
//   4. GET /api/free -> expect HTTP 200 (server sanity).
//
// Spends 0.50 USDC from the x402 rule's budget on step 2 only. Results
// are written to $E2E_RESULTS_FILE (default
// /tmp/x402-probe/e2e-results.json, scratch) and printed. The process
// exits non-zero unless every check in the summary passes — a denial
// caused by an exhausted budget (not the cap) fails the demo, it is not
// silently counted as the VIP case. Testnet only.
//
// Usage: node scripts/e2e-x402.mjs [merchant-base-url]
//   e.g. node scripts/e2e-x402.mjs http://localhost:3000
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadX402Config } from '../agent/src/config.mjs';
import { ReinAgent } from '../agent/src/client.mjs';
import { fetchWithX402 } from '../agent/src/x402.mjs';

const RESULTS_FILE = process.env.E2E_RESULTS_FILE ?? '/tmp/x402-probe/e2e-results.json';
const x402 = loadX402Config();
const BASE = process.argv[2] ?? 'http://localhost:3000';
const results = { startedAt: new Date().toISOString(), merchant: BASE, ruleId: x402.ruleId };

function headerSummary(headers) {
  const out = {};
  for (const [k, v] of headers.entries()) {
    out[k] = k === 'payment-required' || k === 'payment-response' ? `${String(v).slice(0, 120)}...` : v;
  }
  return out;
}

try {
  const cfg = loadConfig({ agentRuleId: x402.ruleId, reinPolicyId: x402.reinPolicyId });
  const agent = new ReinAgent(cfg);
  console.log('agent smart account:', cfg.accountId, `| rule: ${x402.ruleId} | merchant:`, agent.merchantPublicKey());

  // Sanity: merchant up?
  const free = await fetch(`${BASE}/api/free`);
  results.free = { status: free.status, body: await free.json() };
  console.log('0. GET /api/free ->', free.status, JSON.stringify(results.free.body).slice(0, 120));

  // Step 1: no payment -> 402.
  const noPay = await fetch(`${BASE}/api/premium`);
  const noPayBody = await noPay.text();
  results.noPayment = {
    status: noPay.status,
    headers: headerSummary(noPay.headers),
    body: noPayBody.slice(0, 2000),
  };
  console.log('1. GET /api/premium (no payment) ->', noPay.status);
  console.log('   PAYMENT-REQUIRED present:', noPay.headers.has('payment-required'));

  // Step 2: paid premium. fetchWithX402 returns { ok, status, body,
  // paid, paymentResponse (parsed PAYMENT-RESPONSE header), minResourceFee }.
  console.log('2. fetchWithX402 /api/premium (0.50 USDC)...');
  const paid = await fetchWithX402(`${BASE}/api/premium`, { agent });
  results.paidPremium = {
    status: paid.status,
    ok: paid.ok,
    paid: paid.paid,
    minResourceFee: paid.minResourceFee,
    paymentResponse: paid.paymentResponse ?? null,
    body: typeof paid.body === 'string' ? paid.body.slice(0, 2000) : paid.body,
  };
  console.log('   ->', paid.status, JSON.stringify(results.paidPremium.body).slice(0, 200));
  if (paid.paymentResponse) {
    console.log('   PAYMENT-RESPONSE:', JSON.stringify(paid.paymentResponse).slice(0, 300));
  } else {
    console.log('   WARNING: no usable PAYMENT-RESPONSE header');
  }

  // Step 3: over-cap denial (2.00 USDC > 1 USDC cap). fetchWithX402
  // returns { ok: false, stage: 'denied'|'build-failed', status: 402, ... }.
  // For an over-cap payment the denial happens at BUILD time: the policy
  // rejects the transfer during the client's own simulation, so no
  // payable transaction can even be constructed — nothing reaches the
  // merchant and no tx hash exists. That IS the denial (recorded verbatim).
  console.log('3. fetchWithX402 /api/vip (2.00 USDC, over the 1 USDC cap)...');
  const vip = await fetchWithX402(`${BASE}/api/vip`, { agent });
  results.deniedVip = {
    status: vip.status,
    ok: vip.ok,
    stage: vip.stage ?? null,
    minResourceFee: vip.minResourceFee ?? null,
    requirements: vip.requirements ?? null,
    error: vip.error ?? null,
    body: typeof vip.body === 'string' ? vip.body.slice(0, 3000) : (vip.body ?? null),
  };
  console.log('   ->', vip.status, 'stage:', vip.stage ?? '(paid?)', JSON.stringify(results.deniedVip.body ?? results.deniedVip.error).slice(0, 500));

  results.summary = {
    freeOk: results.free.status === 200,
    noPayment402: results.noPayment.status === 402,
    paidOk: results.paidPremium.status === 200,
    settleTx: results.paidPremium.paymentResponse?.transaction ?? null,
    deniedOk: results.deniedVip.status === 402,
    // A denial must carry NO transaction hash: the payment never settled.
    deniedHasTxHash: /[0-9a-f]{64}/.test(JSON.stringify(results.deniedVip.body)),
  };
  // Fail loudly: a premium payment that did not settle (e.g. because the
  // rule's budget was exhausted, not because the cap held) must not be
  // mistaken for a passing demo.
  const allOk =
    results.summary.freeOk &&
    results.summary.noPayment402 &&
    results.summary.paidOk &&
    results.summary.settleTx !== null &&
    results.summary.deniedOk &&
    !results.summary.deniedHasTxHash;
  console.log('\nSUMMARY:', JSON.stringify(results.summary, null, 2));
  if (!allOk) {
    console.log('\nE2E: FAILED — see SUMMARY above (paidOk requires a settle tx hash).');
    process.exitCode = 1;
  }
} catch (e) {
  console.error('E2E ERROR:', e);
  results.fatalError = String(e?.stack ?? e).slice(0, 2000);
  process.exitCode = 1;
} finally {
  results.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
  fs.writeFileSync(RESULTS_FILE, JSON.stringify(results, null, 2));
  console.log(`results written to ${RESULTS_FILE}`);
}
