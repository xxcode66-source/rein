// Seeded denied-payment history from the real Phase 1/2/3 live runs
// (Phase 5). Every row below is a denial that actually happened on
// Stellar testnet and is documented in docs/DEPLOYMENTS.md (Phase 1),
// docs/PHASE2.md (A–G), and docs/PHASE3.md (x402 e2e). Denied payments
// produce no tx hash, so these rows carry none — that is the point.
//
// Timestamps are the RUN timestamps recorded in the gitignored result
// files (scripts/.smoke-results.json, scripts/.phase2-results.json);
// individual case times inside a run were not recorded, so rows from one
// run share its timestamp and say so in `source`. Nothing here is
// invented; amounts/recipients/reasons are copied from the docs.
//
// Allowed payments are NOT seeded here — the dashboard reads them live
// from Soroban RPC transfer events (web/src/chain.mjs).

const AUTH_DENIED = 're-simulation failed: HostError: Error(Auth, InvalidAction)';
const MERCHANT = 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7';
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function denied(row) {
  return {
    outcome: 'DENIED',
    kind: 'POLICY_DENIED',
    txHash: null,
    assetContract: USDC,
    merchant: MERCHANT,
    to: MERCHANT,
    ...row,
  };
}

export const SEEDED_DENIALS = Object.freeze([
  // Phase 1 smoke test — run timestamp 2026-12-10T15:31:39.699Z
  // (scripts/.smoke-results.json). Docs: DEPLOYMENTS.md "Live smoke test".
  denied({
    at: '2026-12-10T15:31:39.699Z',
    source: 'seed: phase1-smoke (run timestamp)',
    stage: 'payment',
    ruleId: 2,
    amountStroops: '20000000',
    reason: `over per-tx cap (2 USDC, cap 1 USDC): ${AUTH_DENIED}`,
  }),
  denied({
    at: '2026-12-10T15:31:39.699Z',
    source: 'seed: phase1-smoke (run timestamp)',
    stage: 'payment',
    ruleId: 2,
    amountStroops: '5000000',
    to: null,
    merchant: null,
    reason: `unknown merchant (fresh trustlined address): ${AUTH_DENIED}`,
  }),

  // Phase 2 A–G — run timestamp 2026-12-10T15:59:33.319Z
  // (scripts/.phase2-results.json). Docs: PHASE2.md live evidence table.
  denied({
    at: '2026-12-10T15:59:33.319Z',
    source: 'seed: phase2 case B (run timestamp)',
    stage: 'payment',
    ruleId: 2,
    amountStroops: '5000000',
    to: 'GA7NBSVMHXOUMYNPC35CIENAAN7BF4QPOPSHC3PK5PSB5DUICDXZK6WI',
    merchant: 'GA7NBSVMHXOUMYNPC35CIENAAN7BF4QPOPSHC3PK5PSB5DUICDXZK6WI',
    reason: `unknown merchant: ${AUTH_DENIED}`,
  }),
  denied({
    at: '2026-12-10T15:59:33.319Z',
    source: 'seed: phase2 case C (run timestamp)',
    stage: 'payment',
    ruleId: 2,
    amountStroops: '20000000',
    reason: `over per-tx cap (2 USDC, cap 1 USDC): ${AUTH_DENIED}`,
  }),
  denied({
    at: '2026-12-10T15:59:33.319Z',
    source: 'seed: phase2 case E (run timestamp)',
    stage: 'payment',
    ruleId: 2,
    amountStroops: '5000000',
    assetContract: NATIVE_SAC,
    reason: `disallowed asset (native XLM SAC instead of USDC): ${AUTH_DENIED}`,
  }),
  denied({
    at: '2026-12-10T15:59:33.319Z',
    source: 'seed: phase2 case D (run timestamp)',
    stage: 'payment',
    ruleId: 2,
    amountStroops: '10000000',
    reason: `over daily budget (10th 1 USDC payment, budget 10 USDC exhausted): ${AUTH_DENIED}`,
  }),
  denied({
    at: '2026-12-10T15:59:33.319Z',
    source: 'seed: phase2 case F (run timestamp)',
    stage: 'payment',
    ruleId: 3,
    amountStroops: '5000000',
    reason: `after revoke (rule 3 removed by owner, revoke tx 795a5ff0e3178636235cbcd3814b835b0e07f900b74189bc317a114b7f62a5ab): ${AUTH_DENIED}`,
  }),
  denied({
    at: '2026-12-10T15:59:33.319Z',
    source: 'seed: phase2 case G (run timestamp)',
    stage: 'policy-change',
    ruleId: 2,
    amountStroops: '1000000000',
    to: null,
    merchant: null,
    reason: `agent attempted to raise its own per-tx cap to 100 USDC: ${AUTH_DENIED}`,
  }),

  // Phase 3 x402 e2e — docs/PHASE3.md §4. The run's premium settle tx
  // (23e735a9…) is ledger 6179719, closed 2026-12-10T17:04:06Z per RPC
  // events; the VIP denial was in the same run, exact second not
  // recorded, so the timestamp is the settle ledger time, labelled.
  denied({
    at: '2026-12-10T17:04:06Z',
    source: 'seed: phase3 x402 vip (same run as settle ledger 6179719)',
    stage: 'build-failed',
    ruleId: 5,
    amountStroops: '20000000',
    reason: `x402 /api/vip over per-tx cap (2 USDC, cap 1 USDC): ${AUTH_DENIED}`,
  }),
]);
