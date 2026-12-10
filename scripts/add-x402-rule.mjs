// Add the x402 rule to the REIN smart account (Phase 3/4).
//
// The x402 rule attaches ONLY rein-policy (v2 code) — cap 1 USDC, daily
// budget 10 USDC / 17,280 ledgers, merchant allowlisted. The native
// spending_limit policy is deliberately NOT attached: it emits a
// `spending_limit_enforced` event during enforce, which x402 facilitators
// reject in simulation (proven by the 2026-12-10 probe). rein-policy v2
// enforces the budget itself, so the single-policy rule still has a
// daily budget. See docs/PHASE3.md.
//
// Which rein-policy contract is used:
//   env REIN_POLICY_V2_CONTRACT_ID > state.contracts.reinPolicyV2 >
//   state.contracts.reinPolicy.
// In the live repo the v2 contract is deployed separately (CBZ4...),
// while a fresh `scripts/deploy.mjs` run deploys the current rein-policy
// source — which IS v2 — as contracts.reinPolicy. Both paths resolve to
// v2 code; the script prints which ID it used.
//
// Resumable: if state.x402 already records a rule, the script prints it
// and exits 0. A `--force` flag creates an ADDITIONAL x402 rule (rule
// IDs are never reused) and overwrites state.x402 — use it when the
// recorded rule's budget is exhausted and the rolling window has not
// moved yet. The recorded rule is verified by reading the rule and the
// policy data back from the chain.
//
// Usage: node scripts/add-x402-rule.mjs [--force]
// State: scripts/.deploy-state.json (gitignored). Testnet only.
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadConfig } from '../agent/src/config.mjs';
import { ReinOwner } from '../agent/src/owner.mjs';
import { ReinAgent } from '../agent/src/client.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const STATE_FILE = path.join(REPO, 'scripts', '.deploy-state.json');

const force = process.argv.includes('--force');
const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));

function resolvePolicyId() {
  if (process.env.REIN_POLICY_V2_CONTRACT_ID) return process.env.REIN_POLICY_V2_CONTRACT_ID;
  if (state.contracts?.reinPolicyV2) return state.contracts.reinPolicyV2;
  if (state.contracts?.reinPolicy) return state.contracts.reinPolicy;
  throw new Error('no rein-policy contract ID in state (run scripts/deploy.mjs first)');
}

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

if (state.x402?.ruleId && !force) {
  console.log(`x402 rule already recorded: id ${state.x402.ruleId} (tx ${state.x402.tx})`);
  console.log('rein-policy:', state.x402.reinPolicyId);
  console.log('Use --force to create an additional x402 rule.');
  process.exit(0);
}
if (state.x402Rule5Id && !force && !state.x402) {
  // Adopt the live repo's rule 5 (created during Phase 3) into the
  // generic state shape, without touching the chain.
  state.x402 = {
    ruleId: state.x402Rule5Id,
    tx: state.x402Rule5Tx,
    reinPolicyId: state.contracts.reinPolicyV2,
    name: 'x402-agent-v2',
  };
  saveState();
  console.log(`adopted existing x402 rule 5 (tx ${state.x402Rule5Tx}) into state.x402`);
  console.log('rein-policy:', state.x402.reinPolicyId);
  process.exit(0);
}

const policyId = resolvePolicyId();
const cfg = loadConfig({ reinPolicyId: policyId });
const owner = new ReinOwner(cfg, { log: (m) => console.log('  [owner]', m) });
const agent = new ReinAgent(cfg);
const merchant = agent.merchantPublicKey();
console.log('account:', cfg.accountId);
console.log('rein-policy (x402):', policyId);
console.log('agent:', agent.agentPublicKey);
console.log('merchant:', merchant);

const res = await owner.addAgentRule({
  signerPublicKey: agent.agentPublicKey,
  name: 'x402-agent-v2',
  merchants: [merchant],
  perTxCap: 10_000_000n,
  dailyBudget: 100_000_000n,
  periodLedgers: 17_280,
  attachSpendingLimit: false,
});
console.log('rule added:', JSON.stringify(res));

// Verify by reading the rule + the policy data back from the chain.
const rule = await agent.getContextRule(res.ruleId);
console.log('rule read back:', JSON.stringify(rule, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const policyClient = await StellarSdk.contract.Client.from({
  contractId: policyId,
  rpcUrl: cfg.rpcUrl,
  networkPassphrase: cfg.networkPassphrase,
  publicKey: agent.agentPublicKey,
});
const policyData = await (
  await policyClient.get_policy_data({
    context_rule_id: res.ruleId,
    smart_account: cfg.accountId,
  })
).simulate();
console.log('policy data:', JSON.stringify(policyData.result, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));

state.x402 = {
  ruleId: res.ruleId,
  tx: res.hash,
  reinPolicyId: policyId,
  name: 'x402-agent-v2',
};
saveState();
console.log(`recorded state.x402: rule ${res.ruleId}, tx ${res.hash}`);
