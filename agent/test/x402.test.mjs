// Unit tests for the x402 client (offline, pure — no network, no keys).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as StellarSdk from '@stellar/stellar-sdk';
import {
  stripEnvelopeSignatures,
  pickStellarRequirements,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  base64EncodeUtf8,
  base64DecodeUtf8,
  buildX402Payment,
} from '../src/x402.mjs';

const MERCHANT = 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7';
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

function signedDummyTx() {
  const kp = StellarSdk.Keypair.random();
  const acct = new StellarSdk.Account(kp.publicKey(), '1');
  const tx = new StellarSdk.TransactionBuilder(acct, {
    fee: '100',
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(
      StellarSdk.Operation.payment({
        destination: kp.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(30)
    .build();
  tx.sign(kp);
  return tx;
}

test('stripEnvelopeSignatures: removes envelope signatures, keeps ops + source', () => {
  const tx = signedDummyTx();
  assert.equal(tx.signatures.length, 1);
  const unsignedXdr = stripEnvelopeSignatures(tx);
  const check = new StellarSdk.Transaction(unsignedXdr, StellarSdk.Networks.TESTNET);
  assert.equal(check.signatures.length, 0);
  assert.equal(check.source, tx.source);
  assert.equal(check.operations.length, 1);
  assert.equal(check.operations[0].type, 'payment');
});

test('stripEnvelopeSignatures: rejects garbage XDR with a clear error', () => {
  // A malformed envelope must throw rather than silently returning a
  // signed payload to a facilitator.
  assert.throws(() => stripEnvelopeSignatures({ toXdr: () => 'AAAA' }), /incomplete XDR|malformed/i);
});

test('base64 helpers round-trip UTF-8 JSON', () => {
  const obj = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'stellar:testnet' }] };
  const encoded = base64EncodeUtf8(JSON.stringify(obj));
  assert.equal(JSON.parse(base64DecodeUtf8(encoded)).x402Version, 2);
});

test('pickStellarRequirements: picks exact/stellar:testnet, rejects others', () => {
  const body = {
    x402Version: 2,
    accepts: [
      { scheme: 'exact', network: 'eip155:84532', amount: '100', asset: '0x0', payTo: '0x0' },
      { scheme: 'exact', network: 'stellar:testnet', amount: '5000000', asset: USDC, payTo: MERCHANT },
    ],
  };
  const picked = pickStellarRequirements(body);
  assert.equal(picked.network, 'stellar:testnet');
  assert.equal(picked.payTo, MERCHANT);
  assert.throws(
    () => pickStellarRequirements({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:1' }] }),
    /no exact\/stellar:testnet/,
  );
  assert.throws(() => pickStellarRequirements({ x402Version: 1, accepts: [] }), /unsupported x402Version/);
  assert.throws(() => pickStellarRequirements({ x402Version: 2, accepts: [] }), /no accepts/);
});

test('decodePaymentRequiredHeader + encodePaymentSignatureHeader round-trip', () => {
  const required = {
    x402Version: 2,
    accepts: [{ scheme: 'exact', network: 'stellar:testnet', amount: '5000000', asset: USDC, payTo: MERCHANT }],
  };
  const header = base64EncodeUtf8(JSON.stringify(required));
  assert.equal(decodePaymentRequiredHeader(header).amount, '5000000');
  const payload = { x402Version: 2, accepted: required.accepts[0], payload: { transaction: 'AAAA' } };
  const sig = encodePaymentSignatureHeader(payload);
  assert.equal(JSON.parse(base64DecodeUtf8(sig)).payload.transaction, 'AAAA');
  assert.throws(() => decodePaymentRequiredHeader('not-valid-base64!!!'), /not base64 JSON/);
  assert.throws(() => decodePaymentRequiredHeader(''), /missing PAYMENT-REQUIRED/);
});

test('decodePaymentResponseHeader: base64 JSON (spec form) and raw JSON', () => {
  // Regression: the first e2e runs warned "no usable PAYMENT-RESPONSE
  // header" even though the merchant settled — fetchWithX402 tried to
  // JSON.parse the base64 value directly. The header is base64 JSON.
  const settle = {
    transaction: 'eca03f0719538a022ae111765d3c6570b54227046455b231cfaf4bfcbdb8a0f7',
    network: 'stellar:testnet',
    payer: 'CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP',
  };
  const asBase64 = base64EncodeUtf8(JSON.stringify(settle));
  assert.equal(decodePaymentResponseHeader(asBase64).transaction, settle.transaction);
  assert.equal(decodePaymentResponseHeader(JSON.stringify(settle)).transaction, settle.transaction);
  assert.equal(decodePaymentResponseHeader(null), null);
  assert.equal(decodePaymentResponseHeader(''), null);
  assert.equal(decodePaymentResponseHeader('not json at all'), null);
});

test('buildX402Payment: validates inputs before touching the network', async () => {
  const fakeAgent = {
    cfg: { usdcContract: USDC, networkPassphrase: StellarSdk.Networks.TESTNET, accountId: 'CBSI23FBHGMJASQHFQCFBPEOJTNUMGPXQR6WTXWY63BZZ7VSJH362AYP', agentRuleId: 4 },
    buildTransfer: async () => { throw new Error('must not be called for invalid input'); },
    server: null,
    agent: null,
  };
  await assert.rejects(
    () => buildX402Payment(fakeAgent, { to: 'bogus', amountStroops: 5_000_000n }),
    /invalid recipient/,
  );
  await assert.rejects(
    () => buildX402Payment(fakeAgent, { to: MERCHANT, amountStroops: 0n }),
    /amount must be > 0/,
  );
  await assert.rejects(
    () => buildX402Payment(fakeAgent, {
      to: MERCHANT,
      amountStroops: 5_000_000n,
      requirements: { scheme: 'exact', network: 'stellar:testnet', amount: '5000000', asset: USDC, payTo: 'GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7'.replace('7', '8') },
    }),
    /payTo .* != recipient/,
  );
  await assert.rejects(
    () => buildX402Payment(null, { to: MERCHANT, amountStroops: 5_000_000n }),
    /agent must be a ReinAgent/,
  );
});
