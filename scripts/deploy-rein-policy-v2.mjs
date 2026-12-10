// Deploy ONLY the new rein-policy (v2) to Stellar testnet — Node +
// @stellar/stellar-sdk 17.4.0. Same reason as scripts/deploy.mjs: the
// Stellar CLI cannot reach testnet RPC from this VM.
//
// What it does:
//   1. Uploads the rebuilt rein_policy.wasm (must run `stellar contract
//      build` in contracts/ first).
//   2. Deploys it as a NEW contract (contract code is immutable — the v1
//      contract CCH6TG4JIZ2D5JZLJYH3QABRDBXN36ZZWR4BDDWVQ3GWUDD24CPHXKJX
//      stays live on the main rule, untouched).
//   3. Records the new ID + tx hashes in scripts/.deploy-state.json
//      under `contracts.reinPolicyV2` / `wasmHashes.reinPolicyV2` /
//      `uploadTx.reinPolicyV2` / `deployTx.reinPolicyV2` — the v1 keys
//      are never overwritten, so the Phase 1/2 client keeps working.
//
// v2 changes (commit 9bab801): enforce publishes NO event on the payment
// path (x402 facilitators reject non-transfer contract events in
// simulation) and enforces the rolling daily budget itself, so an x402
// rule can attach ONLY rein-policy.
//
// Usage: node scripts/deploy-rein-policy-v2.mjs
// State: scripts/.deploy-state.json (gitignored). Re-running resumes
// from state; delete the reinPolicyV2 keys to redeploy from scratch.
//
// Testnet only. The identities file holds TESTNET secret keys — still
// treat it as secret (mode 600, gitignored).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as StellarSdk from '@stellar/stellar-sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

const RPC_URL = process.env.RPC_URL || 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;

const IDENTITIES_FILE = path.join(__dirname, '.deploy-identities.json');
const STATE_FILE = path.join(__dirname, '.deploy-state.json');
const WASM_DIR = path.join(REPO, 'contracts', 'target', 'wasm32v1-none', 'release');

const server = new StellarSdk.rpc.Server(RPC_URL, { allowHttp: false });

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function saveJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
}

async function waitForTx(hash, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const res = await server.getTransaction(hash);
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) return res;
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`transaction ${hash} FAILED: ${JSON.stringify(res.resultXdr || res)}`);
    }
    await sleep(2000);
  }
  throw new Error(`transaction ${hash} not confirmed after ${tries} polls`);
}

function signerFor(keypair) {
  return StellarSdk.contract.basicNodeSigner(keypair, NETWORK_PASSPHRASE);
}

async function main() {
  const identities = loadJson(IDENTITIES_FILE);
  if (!identities?.owner) {
    throw new Error('owner identity missing: run scripts/deploy.mjs first');
  }
  const owner = StellarSdk.Keypair.fromSecret(identities.owner);
  const ownerSigner = signerFor(owner);
  const baseOpts = {
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    publicKey: owner.publicKey(),
    signTransaction: ownerSigner.signTransaction,
    signAuthEntry: ownerSigner.signAuthEntry,
  };

  const state = loadJson(STATE_FILE) || {};
  state.wasmHashes = state.wasmHashes || {};
  state.uploadTx = state.uploadTx || {};
  state.contracts = state.contracts || {};
  state.deployTx = state.deployTx || {};
  state.steps = state.steps || {};

  const wasm = fs.readFileSync(path.join(WASM_DIR, 'rein_policy.wasm'));
  const hash = sha256Hex(wasm);
  state.wasmHashes.reinPolicyV2 = hash;

  if (!state.steps['upload-reinPolicyV2']) {
    log(`upload rein-policy v2: ${wasm.length} bytes, sha256 ${hash}`);
    const op = StellarSdk.Operation.invokeHostFunction({
      func: StellarSdk.xdr.HostFunction.hostFunctionTypeUploadContractWasm(wasm),
      auth: [],
    });
    const tx = await StellarSdk.contract.AssembledTransaction.buildWithOp(op, {
      ...baseOpts,
      simulate: true,
    });
    // Upload is misclassified as a "read call" by the SDK — force
    // signing/sending (same as scripts/deploy.mjs).
    const sent = await tx.signAndSend({ force: true });
    log(`upload rein-policy v2: tx ${sent.sendTransactionResponse.hash}`);
    await waitForTx(sent.sendTransactionResponse.hash);
    state.uploadTx.reinPolicyV2 = sent.sendTransactionResponse.hash;
    state.steps['upload-reinPolicyV2'] = true;
    saveJson(STATE_FILE, state);
  } else {
    log(`upload rein-policy v2: already done (hash ${hash})`);
  }

  let reinPolicyV2Id = state.contracts.reinPolicyV2;
  if (!reinPolicyV2Id) {
    log(`deploy rein-policy v2: wasm hash ${hash}`);
    const tx = await StellarSdk.contract.Client.deploy(undefined, {
      ...baseOpts,
      wasmHash: hash,
      salt: crypto.randomBytes(32),
    });
    const sent = await tx.signAndSend();
    log(`deploy rein-policy v2: tx ${sent.sendTransactionResponse.hash}`);
    const confirmed = await waitForTx(sent.sendTransactionResponse.hash);
    reinPolicyV2Id =
      sent.result?.options?.contractId ?? sent.result?.contractId ?? null;
    if (!reinPolicyV2Id && sent.getTransactionResponse?.returnValue) {
      reinPolicyV2Id = StellarSdk.Address.fromScVal(
        sent.getTransactionResponse.returnValue,
      ).toString();
    }
    if (!reinPolicyV2Id) {
      throw new Error(
        `deploy rein-policy v2: could not read contract ID from result: ${JSON.stringify(confirmed)}`,
      );
    }
    log(`deploy rein-policy v2: ${reinPolicyV2Id}`);
    state.contracts.reinPolicyV2 = reinPolicyV2Id;
    state.deployTx.reinPolicyV2 = sent.sendTransactionResponse.hash;
    state.steps['deploy-reinPolicyV2'] = true;
    saveJson(STATE_FILE, state);
  } else {
    log(`deploy rein-policy v2: already deployed at ${reinPolicyV2Id}`);
  }

  // Verify: the deploy tx is successful on Horizon. (Horizon's
  // /accounts endpoint returns 400 for a fresh contract address, so it
  // cannot be used to check a contract here. A stronger live check —
  // get_policy_data on the new contract returns Contract #3300
  // NotInstalled until a rule installs it — was run separately and
  // confirms the v2 code is live.)
  const txRes = await fetch(
    `https://horizon-testnet.stellar.org/transactions/${state.deployTx.reinPolicyV2}`,
  );
  if (!txRes.ok) throw new Error(`Horizon deploy-tx lookup failed: ${txRes.status}`);
  const txJson = await txRes.json();
  if (txJson.successful !== true) {
    throw new Error(`deploy tx not successful: ${JSON.stringify(txJson).slice(0, 300)}`);
  }
  log(`verify: deploy tx successful (ledger ${txJson.ledger})`);

  log('\n== REIN-POLICY V2 DEPLOY COMPLETE ==');
  log(`rein-policy v2: ${reinPolicyV2Id}`);
  log(`wasm sha256:    ${hash}`);
  log(`upload tx:      ${state.uploadTx.reinPolicyV2}`);
  log(`deploy tx:      ${state.deployTx.reinPolicyV2}`);
  log(`v1 (unchanged): ${state.contracts.reinPolicy}`);
  log('Next: add the x402 rule (rule 5) with ONLY this policy attached.');
}

main().catch((e) => {
  console.error('DEPLOY FAILED:', e);
  process.exit(1);
});
