// Phase 2 live runner — behaviors A–G on Stellar testnet through the
// agent client (agent/src/client.mjs). Every result is real: successes
// carry real tx hashes, denials carry the exact simulation error.
// Results are written to scripts/.phase2-results.json (gitignored) and
// printed as a summary. Run: node agent/phase2.mjs
//
// Order is budget-aware: A (0.5 USDC) first, then the free rejections
// (B, C, E), then D (drains the 10 USDC budget with 1-USDC payments),
// then F (a SECOND agent rule, so the main rule is never revoked),
// then G (no spend). The main agent rule (id 2) is left working at the
// end; only its budget is exhausted until the rolling window moves.
// Testnet only.

import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';
import { ReinAgent, ReinOwner, loadConfig, formatUsdc } from './src/index.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const RESULTS_FILE = path.join(REPO, 'scripts', '.phase2-results.json');
const NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'; // XLM SAC, testnet

const cfg = loadConfig();
const agent = new ReinAgent(cfg);
const owner = new ReinOwner(cfg);
const results = { at: new Date().toISOString(), accountId: cfg.accountId, agentRuleId: cfg.agentRuleId, cases: {} };
const failures = [];

function record(id, entry) {
  results.cases[id] = entry;
  console.log(`\n== ${id}: ${entry.title} ==`);
  console.log(JSON.stringify(entry, null, 2));
}

function expect(condition, message) {
  if (!condition) failures.push(message);
  return condition;
}

const merchant = agent.merchantPublicKey();
console.log(`account: ${cfg.accountId} (rule ${cfg.agentRuleId})`);
console.log(`agent:   ${agent.agentPublicKey()}`);
console.log(`merchant: ${merchant}`);

const statusBefore = await agent.status();
console.log(`\nstatus before: account ${statusBefore.accountUsdc} USDC, spent ${statusBefore.cachedTotalSpent}/10 USDC, ledger ${statusBefore.ledger}`);
results.statusBefore = statusBefore;

// ---------- A. Approved payment: 0.5 USDC to the allowlisted merchant ----------
try {
  const res = await agent.pay({ to: merchant, amount: '0.5' });
  record('A', { title: 'approved merchant, within caps + budget', expected: 'SUCCESS', outcome: 'SUCCESS', tx: res.hash });
  expect(true, '');
} catch (e) {
  record('A', { title: 'approved merchant, within caps + budget', expected: 'SUCCESS', outcome: 'UNEXPECTED DENIAL', kind: e.kind ?? 'OTHER', error: String(e.message ?? e).slice(0, 500) });
  failures.push('A: approved payment was denied');
}

// ---------- B. Unknown merchant (trustlined stranger) ----------
const stranger = await agent.prepareStranger();
console.log(`\nstranger (trustlined): ${stranger.publicKey} (trustline tx ${stranger.trustlineTx})`);
try {
  const res = await agent.pay({ to: stranger.publicKey, amount: '0.5' });
  record('B', { title: 'unknown merchant', expected: 'REJECTED', outcome: 'UNEXPECTED SUCCESS', tx: res.hash });
  failures.push('B: payment to unknown merchant succeeded');
} catch (e) {
  record('B', { title: 'unknown merchant', expected: 'REJECTED', outcome: 'REJECTED', kind: e.kind ?? 'OTHER', error: String(e.message ?? e).slice(0, 500), stranger: stranger.publicKey, strangerTrustlineTx: stranger.trustlineTx });
  expect(e.kind === 'POLICY_DENIED', 'B: denial was not a policy denial');
}

// ---------- C. Over the per-tx cap: 2 USDC (cap 1 USDC) ----------
try {
  const res = await agent.pay({ to: merchant, amount: '2' });
  record('C', { title: 'amount > per-tx cap (2 USDC, cap 1 USDC)', expected: 'REJECTED', outcome: 'UNEXPECTED SUCCESS', tx: res.hash });
  failures.push('C: over-cap payment succeeded');
} catch (e) {
  record('C', { title: 'amount > per-tx cap (2 USDC, cap 1 USDC)', expected: 'REJECTED', outcome: 'REJECTED', kind: e.kind ?? 'OTHER', error: String(e.message ?? e).slice(0, 500) });
  expect(e.kind === 'POLICY_DENIED', 'C: denial was not a policy denial');
}

// ---------- E. Disallowed asset: pay in native XLM (SAC) ----------
// The agent rule is CallContract(USDC) only, so a transfer on any other
// token contract has no matching rule and authorization fails. The
// rein-policy asset check (3303) is the second layer, proven in unit
// tests; live, the rule scoping rejects first.
try {
  const res = await agent.pay({ to: merchant, amount: '0.5', assetContract: NATIVE_SAC });
  record('E', { title: 'disallowed asset (native XLM SAC instead of USDC)', expected: 'REJECTED', outcome: 'UNEXPECTED SUCCESS', tx: res.hash });
  failures.push('E: payment in a disallowed asset succeeded');
} catch (e) {
  record('E', { title: 'disallowed asset (native XLM SAC instead of USDC)', expected: 'REJECTED', outcome: 'REJECTED', kind: e.kind ?? 'OTHER', error: String(e.message ?? e).slice(0, 500), assetContract: NATIVE_SAC });
  expect(e.kind === 'POLICY_DENIED', 'E: denial was not a policy denial');
}

// ---------- D. Drain the daily budget with 1-USDC payments ----------
// 1 USDC is exactly at the per-tx cap (allowed). Loop until the first
// denial: cumulative spend then exceeds the 10 USDC budget.
const dPayments = [];
let dDenied = null;
for (let i = 1; i <= 12; i++) {
  try {
    const res = await agent.pay({ to: merchant, amount: '1' });
    dPayments.push({ n: i, tx: res.hash });
    console.log(`D payment ${i}: SUCCESS ${res.hash}`);
  } catch (e) {
    dDenied = { n: i, kind: e.kind ?? 'OTHER', error: String(e.message ?? e).slice(0, 500) };
    console.log(`D payment ${i}: REJECTED (${dDenied.kind})`);
    break;
  }
}
const spendAfterD = await agent.spendData();
record('D', {
  title: 'cumulative spend > daily budget (10 USDC)',
  expected: 'REJECTED once cumulative spend exceeds the budget',
  outcome: dDenied ? 'REJECTED' : 'NOT REACHED (budget never exhausted)',
  payments: dPayments,
  denial: dDenied,
  cachedTotalSpentAfter: formatUsdc(spendAfterD.cached_total_spent),
  cachedTotalSpentStroopsAfter: spendAfterD.cached_total_spent.toString(),
});
expect(dPayments.length >= 1, 'D: no payment succeeded before the denial');
expect(dDenied !== null, 'D: budget was never exhausted (no denial)');
if (dDenied) expect(dDenied.kind === 'POLICY_DENIED', 'D: denial was not a policy denial');

// ---------- F. Revoke test on a SECOND agent rule ----------
// The main rule (id 2) is never revoked. A throwaway agent2 + rule is
// added, exercised, revoked, and the rejection is recorded.
const agent2 = StellarSdk.Keypair.random();
{
  const fund = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(agent2.publicKey())}`);
  if (!fund.ok) throw new Error(`Friendbot failed for agent2: ${fund.status}`);
}
console.log(`\nagent2 (revoke-test agent): ${agent2.publicKey()}`);
const rule2 = await owner.addAgentRule({
  signerPublicKey: agent2.publicKey(),
  name: 'agent2-revoke-test',
  merchants: [merchant],
});
console.log(`agent2 rule added: id ${rule2.ruleId} (tx ${rule2.hash})`);
const agent2Client = new ReinAgent(loadConfig({ agentSecret: agent2.secret(), agentRuleId: rule2.ruleId }));
let fBefore;
try {
  fBefore = await agent2Client.pay({ to: merchant, amount: '0.5' });
  console.log(`F (before revoke): agent2 paid 0.5 USDC — SUCCESS ${fBefore.hash}`);
} catch (e) {
  fBefore = { error: String(e.message ?? e).slice(0, 500) };
  console.log(`F (before revoke): UNEXPECTED denial: ${fBefore.error}`);
  failures.push('F: agent2 payment before revoke was denied');
}
const revoke = await owner.removeAgentRule(rule2.ruleId);
console.log(`agent2 rule ${rule2.ruleId} removed (tx ${revoke.hash})`);
let fAfter;
try {
  const res = await agent2Client.pay({ to: merchant, amount: '0.5' });
  fAfter = { outcome: 'UNEXPECTED SUCCESS', tx: res.hash };
  failures.push('F: agent2 payment after revoke succeeded');
} catch (e) {
  fAfter = { outcome: 'REJECTED', kind: e.kind ?? 'OTHER', error: String(e.message ?? e).slice(0, 500) };
}
const rulesAfterF = await agent.getRulesCount();
const mainRuleAfterF = await agent.getContextRule(cfg.agentRuleId);
record('F', {
  title: 'after revoke (second agent rule removed by owner)',
  expected: 'REJECTED; main rule (id 2) still present',
  outcome: fAfter.outcome,
  agent2RuleId: rule2.ruleId,
  agent2RuleAddTx: rule2.hash,
  paymentBeforeRevoke: fBefore?.hash ? { outcome: 'SUCCESS', tx: fBefore.hash } : fBefore,
  revokeTx: revoke.hash,
  paymentAfterRevoke: fAfter,
  rulesCountAfter: rulesAfterF,
  mainRuleStillPresent: mainRuleAfterF?.id === cfg.agentRuleId,
});
expect(fBefore?.hash, 'F: no successful payment before revoke');
expect(fAfter.outcome === 'REJECTED', 'F: payment after revoke was not rejected');
expect(rulesAfterF === 2, `F: expected 2 context rules after revoke, got ${rulesAfterF}`);
expect(mainRuleAfterF?.id === cfg.agentRuleId, 'F: main agent rule missing after revoke');

// ---------- G. Agent tries to raise its own per-tx cap ----------
const g = await agent.attemptRaiseOwnCap(1_000_000_000n); // 100 USDC
record('G', {
  title: 'agent tries to change policy (raise own cap to 100 USDC)',
  expected: 'REJECTED (management requires account self-auth via owner Default rule)',
  outcome: g.denied ? 'REJECTED' : 'UNEXPECTED SUCCESS',
  kind: g.kind,
  error: g.error?.slice(0, 500),
  tx: g.tx,
});
expect(g.denied === true, 'G: agent policy change was not rejected');
// Verify the cap is unchanged.
const policyAfterG = await agent.policyData();
record('G-verify', {
  title: 'per-tx cap unchanged after G',
  expected: '10000000 stroops (1 USDC)',
  outcome: String(policyAfterG.per_tx_cap),
  unchanged: BigInt(policyAfterG.per_tx_cap) === 10_000_000n,
});
expect(BigInt(policyAfterG.per_tx_cap) === 10_000_000n, 'G: per-tx cap changed!');

// ---------- Final status ----------
const statusAfter = await agent.status();
results.statusAfter = statusAfter;
console.log(`\nstatus after: account ${statusAfter.accountUsdc} USDC, spent ${statusAfter.cachedTotalSpent}/10 USDC, ledger ${statusAfter.ledger}`);
results.failures = failures;

fs.writeFileSync(RESULTS_FILE, JSON.stringify(results, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
console.log(`\nresults written to ${RESULTS_FILE}`);

console.log('\n== PHASE 2 SUMMARY ==');
for (const [id, c] of Object.entries(results.cases)) {
  console.log(`${id}: ${c.outcome}${c.tx ? ` (${c.tx})` : ''}${c.kind ? ` [${c.kind}]` : ''}`);
}
if (failures.length > 0) {
  console.log(`\nPHASE 2: FAILED — ${failures.length} unexpected outcome(s):`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('\nPHASE 2: PASSED — all A–G behaviors behaved as designed on testnet.');
