// Payment-history assembly for the dashboard (Phase 5). Pure functions,
// unit-tested in web/test/history.test.mjs.
//
// Allowed payments come from Soroban RPC `transfer` events on the USDC
// SAC (real tx hashes, ledger, close time). Denied attempts come from
// the append-only JSONL denial log (agent/src/history.mjs) merged with
// the seeded Phase 1/2/3 denials (web/src/seed-history.mjs). A denied
// row never carries a tx hash.

import { formatUsdc } from '../../agent/src/amounts.mjs';

/**
 * Convert one decoded RPC transfer event into a history row.
 * `event` is the plain shape web/src/chain.mjs produces from
 * rpc.getEvents: { txHash, ledger, ledgerClosedAt, from, to, asset,
 * amountStroops }.
 */
export function allowedRow(event) {
  const amount = BigInt(event.amountStroops);
  return {
    at: event.ledgerClosedAt,
    outcome: 'ALLOWED',
    source: 'soroban-rpc getEvents (USDC transfer)',
    stage: 'settled',
    ruleId: null, // events do not say which rule authorized the payment
    amountStroops: amount.toString(),
    amount: formatUsdc(amount),
    from: event.from,
    to: event.to,
    merchant: event.to,
    assetContract: event.assetContract ?? null,
    asset: event.asset ?? null,
    kind: null,
    reason: null,
    txHash: event.txHash,
    ledger: event.ledger,
  };
}

/** Normalize a denial-log / seed entry into a history row. */
export function deniedRow(entry) {
  const amount =
    entry.amountStroops === undefined || entry.amountStroops === null
      ? null
      : BigInt(entry.amountStroops);
  return {
    at: entry.at,
    outcome: 'DENIED',
    source: entry.source ?? 'denial-log',
    stage: entry.stage ?? 'payment',
    ruleId: entry.ruleId ?? null,
    amountStroops: amount === null ? null : amount.toString(),
    amount: amount === null ? null : formatUsdc(amount),
    from: null,
    to: entry.to ?? null,
    merchant: entry.merchant ?? entry.to ?? null,
    assetContract: entry.assetContract ?? null,
    asset: null,
    kind: entry.kind ?? 'POLICY_DENIED',
    reason: entry.reason ?? 'payment denied',
    txHash: null,
    ledger: null,
  };
}

function rowKey(row) {
  // Allowed rows dedupe by tx hash; denied rows by their full identity
  // (the same denial logged by both merchant and x402 client has
  // different sources and is kept twice, labelled — hiding one would
  // misrepresent what was recorded).
  if (row.outcome === 'ALLOWED') return `tx:${row.txHash}`;
  return ['denied', row.at, row.source, row.stage, row.ruleId, row.amountStroops, row.to].join('|');
}

/**
 * Merge allowed + denied rows into one newest-first history.
 * Exact duplicates (same key) collapse to the first occurrence.
 */
export function mergeHistory({ allowed = [], denied = [] } = {}) {
  const seen = new Set();
  const rows = [];
  for (const row of [...allowed, ...denied]) {
    const key = rowKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return rows;
}

/** Counts by outcome, for the dashboard header strip. */
export function historySummary(rows) {
  let allowed = 0;
  let denied = 0;
  let allowedStroops = 0n;
  for (const row of rows) {
    if (row.outcome === 'ALLOWED') {
      allowed += 1;
      if (row.amountStroops !== null) allowedStroops += BigInt(row.amountStroops);
    } else if (row.outcome === 'DENIED') {
      denied += 1;
    }
  }
  return { allowed, denied, allowedStroops: allowedStroops.toString(), allowedTotal: formatUsdc(allowedStroops) };
}
