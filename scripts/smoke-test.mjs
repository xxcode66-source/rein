// Live smoke test for REIN Phase 1 (testnet).
//
// The agent pays from the smart account through the CallContract(USDC) rule
// (id 2). The agent keypair signs the envelope AND the delegated auth entry
// (see scripts/smart-account-auth.mjs); the account's __check_auth enforces
// both policies at payment time.
//
// Cases:
//   A. approved: 0.5 USDC to the allowlisted merchant (within cap + budget)
//      -> must SUCCEED with a real tx hash.
//   C. over per-tx cap: 2 USDC to the merchant (cap is 1 USDC)
//      -> must be REJECTED (simulation error, no tx hash).
//   B. unknown merchant: 0.5 USDC to a fresh random address
//      -> must be REJECTED (simulation error, no tx hash).
//
// Usage: node scripts/smoke-test.mjs
// Prints a result summary; exits non-zero if any case behaves unexpectedly.
// Testnet only.
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';
import { submitAsSmartAccountOwner } from './smart-account-auth.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const RPC_URL = 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;
const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

const identities = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/.deploy-identities.json'), 'utf8'));
const state = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/.deploy-state.json'), 'utf8'));
const agent = StellarSdk.Keypair.fromSecret(identities.agent);
const merchant = StellarSdk.Keypair.fromSecret(identities.merchant);
const accountId = state.contracts.account;
const reinPolicyId = state.contracts.reinPolicy;
const spendPolicyId = state.contracts.spendPolicy;
const agentRuleId = state.agentRuleId;

const server = new StellarSdk.rpc.Server(RPC_URL, { allowHttp: false });
const bigReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

async function usdcBalance(address) {
  const client = await StellarSdk.contract.Client.from({
    contractId: USDC_CONTRACT,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    publicKey: agent.publicKey(),
  });
  const res = await (await client.balance({ id: address })).simulate();
  return BigInt(res.result);
}

async function spendData() {
  const client = await StellarSdk.contract.Client.from({
    contractId: spendPolicyId,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    publicKey: agent.publicKey(),
  });
  const res = await (await client.get_spending_limit_data({ context_rule_id: agentRuleId, smart_account: accountId })).simulate();
  return res.result;
}

async function agentPay(to, amountStroops) {
  const client = await StellarSdk.contract.Client.from({
    contractId: USDC_CONTRACT,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    publicKey: agent.publicKey(),
  });
  const assembled = await client.transfer({
    from: accountId,
    to,
    amount: BigInt(amountStroops),
  });
  return submitAsSmartAccountOwner({
    server,
    networkPassphrase: NETWORK_PASSPHRASE,
    signerKeypair: agent,
    accountId,
    assembled,
    contextRuleIds: [agentRuleId],
    log: (...a) => console.log('   ', ...a),
  });
}

const results = {};
console.log(`account: ${accountId} (rule ${agentRuleId}), agent: ${agent.publicKey()}`);
console.log(`account USDC before: ${Number(await usdcBalance(accountId)) / 1e7}`);

// The SAC balance()/transfer() for a classic account requires a trustline
// to the asset (otherwise balance() traps with Contract #13 and a transfer
// cannot credit it). The merchant is a demo stand-in wallet whose testnet
// key we hold, so create its trustline if missing.
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC_ASSET = new StellarSdk.Asset('USDC', USDC_ISSUER);
const merchantAcct = await (await fetch(`https://horizon-testnet.stellar.org/accounts/${merchant.publicKey()}`)).json();
const merchantHasTrustline = (merchantAcct.balances ?? []).some(
  (b) => b.asset_type === 'credit_alphanum4' && b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER,
);
if (!merchantHasTrustline) {
  console.log('merchant: creating USDC trustline...');
  const source = await server.getAccount(merchant.publicKey());
  const tx = new StellarSdk.TransactionBuilder(source, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(StellarSdk.Operation.changeTrust({ asset: USDC_ASSET, limit: '100000' }))
    .setTimeout(180)
    .build();
  tx.sign(merchant);
  const sent = await server.sendTransaction(tx);
  console.log(`merchant trustline tx: ${sent.hash}`);
  for (let i = 0; i < 30; i++) {
    const res = await server.getTransaction(sent.hash);
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) break;
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) throw new Error('merchant trustline tx FAILED');
    await new Promise((r) => setTimeout(r, 2000));
  }
}
console.log(`merchant USDC before: ${Number(await usdcBalance(merchant.publicKey())) / 1e7}`);

// A. Approved payment: 0.5 USDC to the allowlisted merchant.
console.log('\n== A. approved: 0.5 USDC -> merchant ==');
try {
  const { hash } = await agentPay(merchant.publicKey(), 5_000_000);
  results.approved = { outcome: 'SUCCESS', tx: hash };
  console.log(`A SUCCESS: ${hash}`);
} catch (e) {
  results.approved = { outcome: 'UNEXPECTED FAILURE', error: String(e.message ?? e) };
  console.log(`A UNEXPECTED FAILURE: ${e.message ?? e}`);
}
console.log(`account USDC after A: ${Number(await usdcBalance(accountId)) / 1e7}`);
console.log(`merchant USDC after A: ${Number(await usdcBalance(merchant.publicKey())) / 1e7}`);
console.log('spending-limit data after A:', JSON.stringify(await spendData(), bigReplacer));

// C. Over per-tx cap: 2 USDC to the merchant (cap 1 USDC).
console.log('\n== C. over cap: 2 USDC -> merchant (cap 1 USDC) ==');
try {
  const { hash } = await agentPay(merchant.publicKey(), 20_000_000);
  results.overCap = { outcome: 'UNEXPECTED SUCCESS', tx: hash };
  console.log(`C UNEXPECTED SUCCESS: ${hash}`);
} catch (e) {
  results.overCap = { outcome: 'REJECTED', error: String(e.message ?? e) };
  console.log(`C REJECTED as expected: ${String(e.message ?? e).slice(0, 500)}`);
}

// B. Unknown merchant: 0.5 USDC to a fresh random address.
const stranger = StellarSdk.Keypair.random().publicKey();
console.log(`\n== B. unknown merchant: 0.5 USDC -> ${stranger} ==`);
try {
  const { hash } = await agentPay(stranger, 5_000_000);
  results.unknownMerchant = { outcome: 'UNEXPECTED SUCCESS', tx: hash };
  console.log(`B UNEXPECTED SUCCESS: ${hash}`);
} catch (e) {
  results.unknownMerchant = { outcome: 'REJECTED', error: String(e.message ?? e) };
  console.log(`B REJECTED as expected: ${String(e.message ?? e).slice(0, 500)}`);
}

console.log(`\naccount USDC final: ${Number(await usdcBalance(accountId)) / 1e7}`);
console.log(`merchant USDC final: ${Number(await usdcBalance(merchant.publicKey())) / 1e7}`);
console.log('spending-limit data final:', JSON.stringify(await spendData(), bigReplacer));

fs.writeFileSync(
  path.join(REPO, 'scripts/.smoke-results.json'),
  JSON.stringify({ at: new Date().toISOString(), accountId, agentRuleId, results }, bigReplacer, 2) + '\n',
);
console.log('\n== SUMMARY ==');
console.log(JSON.stringify(results, null, 2));
const bad = Object.values(results).some((r) => r.outcome.startsWith('UNEXPECTED'));
if (bad) {
  console.log('SMOKE TEST: FAILED (unexpected outcome above)');
  process.exit(1);
}
console.log('SMOKE TEST: PASSED');
