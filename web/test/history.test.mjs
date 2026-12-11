import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowedRow, deniedRow, mergeHistory, historySummary } from '../src/history.mjs';
import { SEEDED_DENIALS } from '../src/seed-history.mjs';
import { appendDenialLog, readDenialLog, normalizeDenialEntry } from '../../agent/src/history.mjs';

test('allowedRow: real event shape, amount formatted, tx hash kept', () => {
  const row = allowedRow({
    txHash: 'fc584c85a725013482c654006fd6e2fa3440095b1a588bfe91bbf724515dbb4b',
    ledger: 6178609,
    ledgerClosedAt: '2026-12-10T15:31:35Z',
    from: 'CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP',
    to: 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7',
    asset: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    assetContract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    amountStroops: 5_000_000n,
  });
  assert.equal(row.outcome, 'ALLOWED');
  assert.equal(row.amount, '0.5');
  assert.equal(row.txHash.length, 64);
});

test('deniedRow: never carries a tx hash', () => {
  const row = deniedRow({
    at: '2026-12-11T09:00:00.000Z',
    source: 'agent',
    stage: 'payment',
    ruleId: 2,
    amountStroops: '20000000',
    to: 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7',
    reason: 'over cap',
    txHash: 'should-be-dropped',
  });
  assert.equal(row.txHash, null);
  assert.equal(row.amount, '2');
});

test('mergeHistory: newest first, exact duplicates collapsed', () => {
  const a = allowedRow({
    txHash: 'a'.repeat(64), ledger: 1, ledgerClosedAt: '2026-12-10T15:31:35Z',
    from: 'C'.padEnd(56, 'A'), to: 'G'.padEnd(56, 'B'), amountStroops: 5_000_000n,
  });
  const d = deniedRow({ at: '2026-12-10T16:00:00.000Z', source: 'agent', amountStroops: '1', reason: 'x' });
  const rows = mergeHistory({ allowed: [a, a], denied: [d, d] });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].outcome, 'DENIED');
  assert.equal(rows[1].outcome, 'ALLOWED');
  const summary = historySummary(rows);
  assert.equal(summary.allowed, 1);
  assert.equal(summary.denied, 1);
  assert.equal(summary.allowedTotal, '0.5');
});

test('seeded denials: all labelled, none with a tx hash', () => {
  assert.ok(SEEDED_DENIALS.length >= 8);
  for (const row of SEEDED_DENIALS) {
    assert.equal(row.outcome, 'DENIED');
    assert.equal(row.txHash, null);
    assert.match(row.source, /^seed: phase[123]/);
    assert.ok(row.reason.length > 10);
  }
});

test('denial log: append + read round-trip, malformed lines skipped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rein-denial-'));
  const file = path.join(dir, 'nested', 'denials.jsonl');
  const written = appendDenialLog(file, {
    source: 'agent', stage: 'payment', ruleId: 2, amountStroops: 20_000_000n,
    to: 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7',
    kind: 'POLICY_DENIED', reason: 'over cap', secret: 'must-not-persist',
  });
  assert.equal(written.amountStroops, '20000000');
  assert.equal(written.txHash, null);
  fs.appendFileSync(file, 'not json\n{"outcome":"ALLOWED"}\n');
  const { entries, skipped } = readDenialLog(file);
  assert.equal(entries.length, 1);
  assert.equal(skipped, 2);
  assert.equal(JSON.stringify(entries).includes('must-not-persist'), false);
  assert.deepEqual(readDenialLog(path.join(dir, 'missing.jsonl')), { entries: [], skipped: 0 });
});

test('normalizeDenialEntry: defaults + reason truncation', () => {
  const entry = normalizeDenialEntry({ reason: 'x'.repeat(5000) });
  assert.equal(entry.outcome, 'DENIED');
  assert.equal(entry.reason.length, 1000);
  assert.equal(entry.txHash, null);
});
