// Config tests: the testnet-only guard (Phase 6 security review).
// Offline: every required value comes from overrides, so no deploy
// state files are needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, DEFAULTS } from '../src/config.mjs';

const BASE = {
  accountId: 'CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP',
  reinPolicyId: 'CCH6TG4JIZ2D5JZLJYH3QABRDBXN36ZZWR4BDDWVQ3GWUDD24CPHXKJX',
  spendPolicyId: 'CCRZ7MFWYVYD3GWFBIIKXBH4PJQXCGGMXAJ3FSFMVTFOVBRNGJFUITY7',
  agentRuleId: 2,
  agentSecret: 'SDUMMYDUMMYDUMMYDUMMYDUMMYDUMMYDUMMYDUMMYDUMMYDUMMYDUMM',
};

test('loadConfig accepts the testnet passphrase', () => {
  const cfg = loadConfig({ ...BASE, networkPassphrase: DEFAULTS.networkPassphrase });
  assert.equal(cfg.networkPassphrase, 'Test SDF Network ; September 2015');
});

test('loadConfig refuses a non-testnet passphrase', () => {
  assert.throws(
    () => loadConfig({ ...BASE, networkPassphrase: 'Public Global Stellar Network ; September 2015' }),
    /refusing non-testnet network passphrase/,
  );
});

test('REIN_ALLOW_NON_TESTNET=1 opts out of the guard explicitly', () => {
  process.env.REIN_ALLOW_NON_TESTNET = '1';
  try {
    const cfg = loadConfig({
      ...BASE,
      networkPassphrase: 'Public Global Stellar Network ; September 2015',
    });
    assert.match(cfg.networkPassphrase, /Public Global/);
  } finally {
    delete process.env.REIN_ALLOW_NON_TESTNET;
  }
});
