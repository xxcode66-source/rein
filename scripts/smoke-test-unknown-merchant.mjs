// Case B (proper): unknown merchant WITH a USDC trustline, so the SAC's
// trustline check cannot mask the policy. The agent pays 0.5 USDC to a
// fresh address that is NOT on the allowlist; the rein-policy
// MerchantNotAllowed (3302) panic inside __check_auth must reject it.
// The stranger is funded via Friendbot (XLM) and given a USDC trustline
// first; both keys are throwaway testnet identities.
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';
import { submitAsSmartAccountOwner } from './smart-account-auth.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const RPC_URL = 'https://soroban-testnet.stellar.org';
const HORIZON_URL = 'https://horizon-testnet.stellar.org';
const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;
const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC_ASSET = new StellarSdk.Asset('USDC', USDC_ISSUER);

const identities = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/.deploy-identities.json'), 'utf8'));
const state = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/.deploy-state.json'), 'utf8'));
const agent = StellarSdk.Keypair.fromSecret(identities.agent);
const accountId = state.contracts.account;
const agentRuleId = state.agentRuleId;

const server = new StellarSdk.rpc.Server(RPC_URL, { allowHttp: false });

const stranger = StellarSdk.Keypair.random();
console.log(`stranger: ${stranger.publicKey()}`);
// Fund + trustline the stranger.
const fundRes = await fetch(`${HORIZON_URL}/friendbot?addr=${encodeURIComponent(stranger.publicKey())}`);
console.log('friendbot:', fundRes.status);
if (!fundRes.ok) throw new Error('friendbot failed for stranger');
const source = await server.getAccount(stranger.publicKey());
const tlTx = new StellarSdk.TransactionBuilder(source, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
  .addOperation(StellarSdk.Operation.changeTrust({ asset: USDC_ASSET, limit: '100000' }))
  .setTimeout(180)
  .build();
tlTx.sign(stranger);
const sent = await server.sendTransaction(tlTx);
console.log(`stranger trustline tx: ${sent.hash}`);
for (let i = 0; i < 30; i++) {
  const res = await server.getTransaction(sent.hash);
  if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) break;
  if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) throw new Error('stranger trustline FAILED');
  await new Promise((r) => setTimeout(r, 2000));
}

const client = await StellarSdk.contract.Client.from({
  contractId: USDC_CONTRACT,
  rpcUrl: RPC_URL,
  networkPassphrase: NETWORK_PASSPHRASE,
  publicKey: agent.publicKey(),
});
const assembled = await client.transfer({
  from: accountId,
  to: stranger.publicKey(),
  amount: 5_000_000n,
});
try {
  const { hash } = await submitAsSmartAccountOwner({
    server,
    networkPassphrase: NETWORK_PASSPHRASE,
    signerKeypair: agent,
    accountId,
    assembled,
    contextRuleIds: [agentRuleId],
    log: (...a) => console.log('   ', ...a),
  });
  console.log(`B UNEXPECTED SUCCESS: ${hash}`);
  process.exit(1);
} catch (e) {
  console.log(`B REJECTED: ${String(e.message ?? e).slice(0, 600)}`);
  console.log('B: unknown merchant rejected as expected (policy deny, no tx).');
}
