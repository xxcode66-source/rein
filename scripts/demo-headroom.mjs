// Check whether an agent rule has enough daily-budget headroom for a
// demo spend (Phase 4).
//
// Usage:
//   node scripts/demo-headroom.mjs [need-usdc]   (default need: 0.5 USDC)
//   REIN_AGENT_RULE_ID / REIN_POLICY_CONTRACT_ID env vars select the rule
//   (defaults: the main agent rule from scripts/.deploy-state.json).
//
// Prints one JSON line: { ruleId, spentUsdc, limitUsdc, headroomUsdc,
// needUsdc, ok }. Exit codes — callers MUST distinguish them:
//   0  headroom >= need (ok to spend)
//   1  headroom < need (budget genuinely exhausted; skip honestly)
//   2  anything else (bad args, RPC failure, status() crash — NOT an
//      exhausted budget; do not report it as one). An uncaught throw used
//      to exit 1 here, and demo.sh misread a crash as "budget exhausted"
//      (found by the Phase 4 clean-clone run: the SAC Contract #13 from a
//      trustline-less merchant made status() throw, and demo.sh skipped
//      Phase 2 and burned a fresh x402 rule for nothing).
// Read-only: it never spends. Callers (scripts/demo.sh) use the exit code
// to decide whether to run a demo part or skip it with an honest note — a
// skipped spend is the budget working, not a demo bug.
//
// Testnet only.
import { ReinAgent, loadConfig } from '../agent/src/index.mjs';

const needUsdc = Number(process.argv[2] ?? '0.5');
if (!Number.isFinite(needUsdc) || needUsdc <= 0) {
  console.error('demo-headroom: need-usdc must be a positive number');
  process.exit(2);
}

let st;
try {
  const agent = new ReinAgent(loadConfig());
  st = await agent.status();
} catch (e) {
  console.error(`demo-headroom: ERROR: could not read rule status: ${e.message ?? e}`);
  console.error('demo-headroom: this is NOT an exhausted budget — fix the cause above, do not skip the demo.');
  process.exit(2);
}
const spent = Number(st.cachedTotalSpent);
const limit = Number(st.spendingLimit);
const headroom = limit - spent;
const out = {
  ruleId: st.agentRuleId,
  account: st.accountId,
  spentUsdc: spent,
  limitUsdc: limit,
  headroomUsdc: headroom,
  needUsdc,
  ok: headroom >= needUsdc,
};
console.log(JSON.stringify(out));
if (!out.ok) {
  console.error(
    `demo-headroom: rule ${out.ruleId} has ${headroom} USDC headroom, need ${needUsdc} USDC — ` +
      `budget exhausted until the rolling window moves (~24h) or a fresh rule is created ` +
      `(node scripts/add-x402-rule.mjs --force for the x402 rule).`,
  );
}
process.exit(out.ok ? 0 : 1);
