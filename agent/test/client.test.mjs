// Unit tests for ReinAgent (offline: build + submit steps are injected
// fakes, because the real SDK Client fetches the contract spec from RPC
// when building a call). Tests cover: input validation, amount handling,
// success wiring, and denial mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as StellarSdk from '@stellar/stellar-sdk';
import { ReinAgent, PaymentDeniedError } from '../src/client.mjs';

const ACCOUNT = 'CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP';
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const MERCHANT = 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7';

function testConfig(overrides = {}) {
  return {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    networkPassphrase: StellarSdk.Networks.TESTNET,
    usdcContract: USDC,
    usdcIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    usdcDecimals: 7,
    nativeSac: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    accountId: ACCOUNT,
    reinPolicyId: 'CCH6TG4JIZ2D5JZLJYH3QABRDBXN36ZZWR4BDDWVQ3GWUDD24CPHXKJX',
    spendPolicyId: 'CCRZ7MFWYVYD3GWFBIIKXBH4PJQXCGGMXAJ3FSFMVTFOVBRNGJFUITY7',
    agentRuleId: 2,
    agentSecret: StellarSdk.Keypair.random().secret(),
    ownerSecret: StellarSdk.Keypair.random().secret(),
    merchant: MERCHANT,
    ...overrides,
  };
}

test('pay: success path returns the tx hash', async () => {
  const seen = {};
  const agent = new ReinAgent(testConfig(), {
    buildTransfer: async (args) => {
      seen.build = args;
      return { fakeAssembled: true };
    },
    submit: async (args) => {
      seen.submit = args;
      assert.equal(args.accountId, ACCOUNT);
      assert.deepEqual(args.contextRuleIds, [2]);
      return { hash: 'deadbeef'.repeat(8) };
    },
  });
  const res = await agent.pay({ to: MERCHANT, amount: '0.5' });
  assert.equal(res.ok, true);
  assert.equal(res.hash, 'deadbeef'.repeat(8));
  assert.equal(res.amountStroops, 5_000_000n);
  assert.equal(seen.build.assetContract, USDC);
  assert.equal(seen.build.to, MERCHANT);
});

test('pay: decimal string amounts convert to stroops (7 decimals)', async () => {
  let built;
  const agent = new ReinAgent(testConfig(), {
    buildTransfer: async (args) => {
      built = args;
      return {};
    },
    submit: async () => ({ hash: 'x'.repeat(64) }),
  });
  await agent.pay({ to: MERCHANT, amount: '1.0000001' });
  assert.equal(built.amountStroops, 10_000_001n);
});

test('pay: rejects invalid input before building anything', async () => {
  let built = false;
  const agent = new ReinAgent(testConfig(), {
    buildTransfer: async () => {
      built = true;
      return {};
    },
    submit: async () => ({ hash: 'x'.repeat(64) }),
  });
  await assert.rejects(agent.pay({ to: 'not-an-address', amount: '0.5' }), /invalid recipient/);
  await assert.rejects(agent.pay({ to: MERCHANT, amount: '0' }), /must be > 0/);
  await assert.rejects(agent.pay({ to: MERCHANT, amount: '-1' }), /invalid amount/);
  await assert.rejects(agent.pay({ to: MERCHANT, amount: '0.5', assetContract: 'not-a-contract' }), /invalid asset contract/);
  assert.equal(built, false);
});

test('pay: policy denial becomes PaymentDeniedError with the kind', async () => {
  const agent = new ReinAgent(testConfig(), {
    buildTransfer: async () => ({}),
    submit: async () => {
      throw new Error('simulation failed: HostError: Error(Auth, InvalidAction)');
    },
  });
  await assert.rejects(
    agent.pay({ to: MERCHANT, amount: '2' }),
    (e) => e instanceof PaymentDeniedError && e.kind === 'POLICY_DENIED',
  );
});

test('pay: non-policy failures are still PaymentDeniedError with kind OTHER', async () => {
  const agent = new ReinAgent(testConfig(), {
    buildTransfer: async () => ({}),
    submit: async () => {
      throw new Error('fetch failed');
    },
  });
  await assert.rejects(
    agent.pay({ to: MERCHANT, amount: '0.5' }),
    (e) => e instanceof PaymentDeniedError && e.kind === 'OTHER',
  );
});

test('attemptRaiseOwnCap: denial is returned, not thrown', async () => {
  const agent = new ReinAgent(testConfig(), {
    buildSetCap: async () => ({}),
    submit: async () => {
      throw new Error('simulation failed: HostError: Error(Auth, InvalidAction)');
    },
  });
  const res = await agent.attemptRaiseOwnCap(1_000_000_000n);
  assert.equal(res.denied, true);
  assert.equal(res.kind, 'POLICY_DENIED');
});

test('attemptRaiseOwnCap: an accepted change is reported as NOT denied', async () => {
  const agent = new ReinAgent(testConfig(), {
    buildSetCap: async () => ({}),
    submit: async () => ({ hash: 'y'.repeat(64) }),
  });
  const res = await agent.attemptRaiseOwnCap(1_000_000_000n);
  assert.equal(res.denied, false);
  assert.equal(res.tx, 'y'.repeat(64));
});

test('status: trustline-less merchant (SAC Contract #13) degrades to null, not a crash', async () => {
  // Regression test for the Phase 4 clean-clone run: a fresh deployment's
  // merchant had no USDC trustline, so the SAC balance() simulation threw
  // Contract #13 and status() crashed — demo-headroom then exited 1 and
  // demo.sh misread the crash as "budget exhausted". status() must still
  // resolve, with the merchant balance null.
  class StatusAgent extends ReinAgent {
    async usdcBalance(address) {
      if (address === MERCHANT) {
        throw new Error('Transaction simulation failed: "HostError: Error(Contract, #13)"');
      }
      return 10_000_000n;
    }
    async xlmBalance() { return '9999'; }
    async spendData() {
      return { spending_limit: '100000000', period_ledgers: 17280, cached_total_spent: '5000000', spending_history: [] };
    }
    async policyData() {
      return { per_tx_cap: '10000000', merchants: [MERCHANT], spending_limit: '100000000', period_ledgers: 17280, cached_total_spent: '5000000', spending_history: [] };
    }
    async getRulesCount() { return 2; }
    async latestLedger() { return 6180000; }
  }
  const agent = new StatusAgent(testConfig());
  const st = await agent.status();
  assert.equal(st.merchantUsdc, null);
  assert.equal(st.merchantUsdcStroops, null);
  assert.equal(st.accountUsdc, '1');
  assert.equal(st.cachedTotalSpent, '0.5');
  assert.equal(st.agentRuleId, 2);
  assert.equal(st.rulesCount, 2);
});
