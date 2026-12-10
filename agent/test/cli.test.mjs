// Unit tests for CLI argument parsing (offline, pure).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCliArgs } from '../src/cli.mjs';

test('parseCliArgs: pay with all flags', () => {
  const { command, opts } = parseCliArgs([
    'pay', '--to', 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7',
    '--amount', '0.5', '--json',
  ]);
  assert.equal(command, 'pay');
  assert.equal(opts.to, 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7');
  assert.equal(opts.amount, '0.5');
  assert.equal(opts.json, true);
});

test('parseCliArgs: status and prepare-stranger', () => {
  assert.equal(parseCliArgs(['status']).command, 'status');
  assert.equal(parseCliArgs(['prepare-stranger', '--json']).opts.json, true);
});

test('parseCliArgs: rejects unknown args and missing values', () => {
  assert.throws(() => parseCliArgs(['pay', '--bogus', 'x']), /unknown argument/);
  assert.throws(() => parseCliArgs(['pay', '--to']), /missing value/);
  assert.throws(() => parseCliArgs(['pay', '--amount', '--json']), /missing value/);
});
