// One-command demo for REIN Phase 2 (testnet).
//
// An agent pays from the smart account three times:
//   A. 0.5 USDC to the allowlisted merchant  -> SUCCEEDS (real tx hash)
//   C. 2 USDC to the merchant (cap is 1)     -> DENIED by the policy
//   B. 0.5 USDC to an unknown merchant       -> DENIED by the policy
//
// Each run spends 0.5 USDC of the daily budget (10 USDC, rolling).
// Run: node agent/demo.mjs   (or ./scripts/demo.sh)
// Testnet only.

import { ReinAgent, loadConfig } from './src/index.mjs';

const agent = new ReinAgent(loadConfig());

console.log('REIN demo — agent payments from the smart account (testnet)');
console.log(`account: ${agent.cfg.accountId} (rule ${agent.cfg.agentRuleId})`);
console.log(`agent:   ${agent.agentPublicKey}`);
console.log(`merchant (allowlisted): ${agent.merchantPublicKey()}`);
console.log(`per-tx cap: 1 USDC, daily budget: 10 USDC (rolling)\n`);

const before = await agent.status();
console.log(`budget spent before demo: ${before.cachedTotalSpent} USDC\n`);

// A. Approved payment.
console.log('A. Agent pays 0.5 USDC to the allowlisted merchant...');
try {
  const res = await agent.pay({ to: agent.merchantPublicKey(), amount: '0.5' });
  console.log(`   SUCCESS — tx ${res.hash}`);
} catch (e) {
  console.log(`   UNEXPECTED: ${e.message?.slice(0, 300)}`);
  process.exitCode = 1;
}

// C. Over the per-tx cap.
console.log('C. Agent tries to pay 2 USDC (cap is 1 USDC)...');
try {
  const res = await agent.pay({ to: agent.merchantPublicKey(), amount: '2' });
  console.log(`   UNEXPECTED SUCCESS — tx ${res.hash} (the cap did not hold!)`);
  process.exitCode = 1;
} catch (e) {
  console.log(`   DENIED (${e.kind}) — the per-tx cap held. No transaction was created.`);
}

// B. Unknown merchant (needs a trustline first, otherwise the SAC itself
// rejects with Contract #13 before the policy runs).
console.log('B. Agent tries to pay 0.5 USDC to an unknown merchant...');
const stranger = await agent.prepareStranger();
console.log(`   stranger (trustlined): ${stranger.publicKey}`);
try {
  const res = await agent.pay({ to: stranger.publicKey, amount: '0.5' });
  console.log(`   UNEXPECTED SUCCESS — tx ${res.hash} (the allowlist did not hold!)`);
  process.exitCode = 1;
} catch (e) {
  console.log(`   DENIED (${e.kind}) — the merchant allowlist held. No transaction was created.`);
}

const after = await agent.status();
console.log(`\nbudget spent after demo: ${after.cachedTotalSpent} USDC`);
console.log(`account USDC: ${after.accountUsdc}, merchant USDC: ${after.merchantUsdc}`);
console.log(process.exitCode ? '\nDEMO: FAILED (see UNEXPECTED above)' : '\nDEMO: PASSED — limits enforced on-chain, as designed.');
