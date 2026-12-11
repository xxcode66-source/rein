// Append-only denial history (Phase 5).
//
// Denied payments produce no transaction hash: authorization fails during
// simulation, before anything reaches a ledger. The only honest record of
// a denial is therefore a local log written by the process that attempted
// the payment (agent client, x402 client, merchant, or dashboard). This
// module is that log: one JSON object per line (JSONL), append-only.
//
// Entries never contain secrets or auth payloads — only public facts:
// timestamp, amount, recipient/merchant, asset contract, rule id, stage,
// and the generic denial reason the error text actually proves.
//
// Testnet only. The log file itself is runtime state and is gitignored;
// seeded historical denials live in web/src/seed-history.mjs, labelled by
// source, and are merged with this log by the dashboard.

import fs from 'node:fs';
import path from 'node:path';

/**
 * Normalize a denial record into the stored shape. Unknown fields are
 * dropped so a caller can never accidentally persist a secret.
 *
 * @param {object} entry
 * @returns {object} normalized entry (JSON-safe; BigInt amounts as strings)
 */
export function normalizeDenialEntry(entry = {}) {
  const amount =
    entry.amountStroops === undefined || entry.amountStroops === null
      ? null
      : BigInt(entry.amountStroops).toString();
  return {
    at: entry.at ?? new Date().toISOString(),
    outcome: 'DENIED',
    source: String(entry.source ?? 'agent'),
    stage: String(entry.stage ?? 'payment'),
    ruleId: entry.ruleId === undefined || entry.ruleId === null ? null : Number(entry.ruleId),
    amountStroops: amount,
    to: entry.to ?? null,
    merchant: entry.merchant ?? entry.to ?? null,
    assetContract: entry.assetContract ?? null,
    kind: entry.kind ?? 'POLICY_DENIED',
    reason: String(entry.reason ?? entry.error ?? 'payment denied').slice(0, 1000),
    txHash: null, // a denial never has one; never invent it
  };
}

/**
 * Append one denial entry to a JSONL log file, creating parent dirs.
 * Synchronous on purpose: the record must exist before the caller reports
 * the denial, and volume is tiny (one line per denied attempt).
 *
 * @param {string} file - log path
 * @param {object} entry - see normalizeDenialEntry
 * @returns {object} the normalized entry that was written
 */
export function appendDenialLog(file, entry) {
  if (!file) throw new Error('appendDenialLog: file path is required');
  const normalized = normalizeDenialEntry(entry);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(normalized)}\n`, 'utf8');
  return normalized;
}

/**
 * Read a JSONL denial log. Missing file = empty history. Malformed lines
 * are skipped and counted, never silently treated as denials.
 *
 * @param {string} file
 * @returns {{ entries: object[], skipped: number }}
 */
export function readDenialLog(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { entries: [], skipped: 0 };
  }
  const entries = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || parsed.outcome !== 'DENIED') {
        skipped += 1;
        continue;
      }
      entries.push(normalizeDenialEntry(parsed));
    } catch {
      skipped += 1;
    }
  }
  return { entries, skipped };
}

/**
 * Build an onDenial callback that appends to `file`. Logging failures are
 * swallowed (reported via `log`) so a broken log path can never mask or
 * replace the real payment denial.
 */
export function denialLogger(file, log = () => {}) {
  if (!file) return null;
  return (entry) => {
    try {
      appendDenialLog(file, entry);
    } catch (e) {
      log(`denial log write failed (${file}): ${String(e?.message ?? e).slice(0, 200)}`);
    }
  };
}
