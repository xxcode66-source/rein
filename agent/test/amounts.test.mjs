// Unit tests for amount parsing/formatting (offline, pure).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUsdcAmount, formatUsdc } from '../src/amounts.mjs';

test('parseUsdcAmount: whole and decimal amounts', () => {
  assert.equal(parseUsdcAmount('1'), 10_000_000n);
  assert.equal(parseUsdcAmount('0.5'), 5_000_000n);
  assert.equal(parseUsdcAmount('0.0000001'), 1n);
  assert.equal(parseUsdcAmount('10'), 100_000_000n);
  assert.equal(parseUsdcAmount(2), 20_000_000n);
  assert.equal(parseUsdcAmount(5_000_000n), 5_000_000n);
});

test('parseUsdcAmount: rejects invalid input', () => {
  assert.throws(() => parseUsdcAmount('0'), /must be > 0/);
  assert.throws(() => parseUsdcAmount('0.0'), /must be > 0/);
  assert.throws(() => parseUsdcAmount('-0.5'), /invalid amount/);
  assert.throws(() => parseUsdcAmount('abc'), /invalid amount/);
  assert.throws(() => parseUsdcAmount(''), /invalid amount/);
  assert.throws(() => parseUsdcAmount('0.00000001'), /more than 7 decimal places/);
  assert.throws(() => parseUsdcAmount('1.5 USDC'), /invalid amount/);
  assert.throws(() => parseUsdcAmount('1,000'), /invalid amount/);
});

test('formatUsdc: round-trips parseUsdcAmount', () => {
  for (const s of ['0.5', '1', '10', '0.0000001', '123.456789']) {
    assert.equal(formatUsdc(parseUsdcAmount(s)), s);
  }
  assert.equal(formatUsdc(0n), '0');
  assert.equal(formatUsdc(100_000_000n), '10');
});
