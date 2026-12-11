// REIN Phase 1 deploy to Stellar testnet — Node + @stellar/stellar-sdk 17.4.0.
//
// WHY NODE, NOT THE STELLAR CLI: the Stellar CLI (30.0.1) cannot reach
// the network from this VM. Its HTTP client ignores the proxy env vars
// (HTTPS_PROXY etc.) and connects directly; direct egress is blocked, so
// every CLI network call fails with "client error (Connect)" — identical
// with the real proxy, a deliberately broken proxy, or no proxy vars at
// all. curl and Node fetch DO work through the egress proxy (verified
// 2026-12-10: RPC POST 200 in ~0.7s, protocolVersion 30). So the deploy
// uses the JS SDK, pinned exactly to the hackathon pin 17.4.0.
//
// Usage:
//   node scripts/deploy.mjs            # full deploy (fund + upload + deploy + wire)
//   node scripts/deploy.mjs --skip-fund
//
// State (gitignored, never committed):
//   scripts/.deploy-identities.json — owner/agent/merchant testnet keypairs
//   scripts/.deploy-state.json      — deployed contract IDs + tx hashes
// Run again to resume: completed steps are skipped from the state file.
// Delete .deploy-state.json to redeploy from scratch (new contract IDs).
//
// What it does:
//   1. Creates owner/agent/merchant testnet keypairs (or reuses them) and
//      funds each via Friendbot (10,000 XLM).
//   2. Uploads the three contract wasms (built by `stellar contract build`).
//   3. Deploys rein-policy, spending-limit-policy, rein-account (the
//      account is deployed with __constructor: owner Delegated signer on
//      the Default rule, no policies on it).
//   4. Adds the agent rule (CallContract testnet USDC, agent Delegated
//      signer, both policies: spending_limit 10 USDC / 17280 ledgers,
//      rein-policy per_tx_cap 1 USDC, merchant = demo merchant wallet).
//   5. Verifies by reading both policies' stored data back from the chain.
//   6. Prints everything and writes docs/DEPLOYMENTS.md.
//
// Testnet only. No mainnet, no real funds. The identities file holds
// TESTNET secret keys — still treat it as secret (mode 600, gitignored).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as StellarSdk from '@stellar/stellar-sdk';
import { submitAsSmartAccountOwner } from './smart-account-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

const RPC_URL = process.env.RPC_URL || 'https://soroban-testnet.stellar.org';
const HORIZON_URL = 'https://horizon-testnet.stellar.org';
const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;
const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

const DAILY_BUDGET = 100_000_000n; // 10 USDC, 7 decimals
const PER_TX_CAP = 10_000_000n; // 1 USDC
const PERIOD_LEDGERS = 17_280; // ~24h

const IDENTITIES_FILE = path.join(__dirname, '.deploy-identities.json');
const STATE_FILE = path.join(__dirname, '.deploy-state.json');
const WASM_DIR = path.join(REPO, 'contracts', 'target', 'wasm32v1-none', 'release');

const server = new StellarSdk.rpc.Server(RPC_URL, { allowHttp: false });

const log = (...a) => console.log(...a);
const bigReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- helpers ----------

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

async function friendbotFund(publicKey) {
  const res = await fetch(
    `https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`,
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function horizonAccount(publicKey) {
  const res = await fetch(`${HORIZON_URL}/accounts/${publicKey}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Horizon lookup failed: ${res.status}`);
  return res.json();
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

// Rule IDs are assigned sequentially by the account (NextId counter, never
// reused after a removal), so the agent rule's ID is NOT necessarily 1.
// Read it from the add_context_rule return value (a ContextRule struct map).
function extractRuleId(getTransaction) {
  const retval = getTransaction?.returnValue;
  if (!retval || retval.type !== 'scvMap') {
    throw new Error(`cannot read rule ID from return value: ${JSON.stringify(retval)}`);
  }
  for (const entry of retval.map ?? []) {
    if (entry.key?.type === 'scvSymbol' && entry.key.sym.toString() === 'id') {
      return entry.val.u32;
    }
  }
  throw new Error(`rule ID not found in return value: ${JSON.stringify(retval)}`);
}

function signerFor(keypair) {
  // NOTE (2026-12-10): in @stellar/stellar-sdk 17.4.0 `basicNodeSigner`
  // lives under the `contract` namespace, not top-level, and
  // AssembledTransaction.signAndSend() needs BOTH signTransaction (for
  // the envelope) and signAuthEntry (for __check_auth entries).
  return StellarSdk.contract.basicNodeSigner(keypair, NETWORK_PASSPHRASE);
}

// ---------- ScVal builders (explicit xdr; structs need symbol keys) ----------

const { ScVal, ScMapEntry } = StellarSdk.xdr;
const sym = (s) => ScVal.scvSymbol(s);
const i128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'i128' });
const addr = (g) => new StellarSdk.Address(g).toScVal();

// A contracttype struct is a map with SYMBOL keys, sorted by key (the
// SDK's generic converter would use string keys — wrong for structs).
function structScVal(entries) {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return ScVal.scvMap(sorted.map(([k, v]) => new ScMapEntry({ key: sym(k), val: v })));
}

function reinPolicyParamsScVal(perTxCap, merchants, spendingLimit, periodLedgers) {
  return structScVal([
    ['merchants', ScVal.scvVec(merchants.map(addr))],
    ['per_tx_cap', i128(perTxCap)],
    ['period_ledgers', ScVal.scvU32(periodLedgers)],
    ['spending_limit', i128(spendingLimit)],
  ]);
}

function spendingLimitParamsScVal(limit, periodLedgers) {
  return structScVal([
    ['period_ledgers', ScVal.scvU32(periodLedgers)],
    ['spending_limit', i128(limit)],
  ]);
}

// ---------- main ----------

async function main() {
  const skipFund = process.argv.includes('--skip-fund');
  const state = loadJson(STATE_FILE) || {};
  state.steps = state.steps || {};

  // 1. Identities
  let identities = loadJson(IDENTITIES_FILE);
  if (!identities) {
    identities = {
      owner: StellarSdk.Keypair.random().secret(),
      agent: StellarSdk.Keypair.random().secret(),
      merchant: StellarSdk.Keypair.random().secret(),
    };
    saveJson(IDENTITIES_FILE, identities);
    log('created fresh testnet identities (saved to .deploy-identities.json, mode 600)');
  }
  const owner = StellarSdk.Keypair.fromSecret(identities.owner);
  const agent = StellarSdk.Keypair.fromSecret(identities.agent);
  const merchant = StellarSdk.Keypair.fromSecret(identities.merchant);
  log(`owner:    ${owner.publicKey()}`);
  log(`agent:    ${agent.publicKey()}`);
  log(`merchant: ${merchant.publicKey()} (demo stand-in merchant wallet)`);
  // Public keys in deploy state (Phase 6 security review): consumers
  // that only need the merchant's PUBLIC key (merchant server, agent
  // status) read it from here instead of opening the identities file
  // that also holds the owner/agent secrets.
  state.merchantPublicKey = merchant.publicKey();
  state.agentPublicKey = agent.publicKey();
  state.ownerPublicKey = owner.publicKey();
  saveJson(STATE_FILE, state);

  if (!skipFund) {
    for (const [name, kp] of [['owner', owner], ['agent', agent], ['merchant', merchant]]) {
      const acct = await horizonAccount(kp.publicKey());
      if (acct) {
        log(`${name}: already funded (${acct.balances?.[0]?.balance ?? '?'} XLM)`);
      } else {
        log(`${name}: funding via Friendbot...`);
        await friendbotFund(kp.publicKey());
        log(`${name}: funded (10,000 XLM)`);
      }
    }
  }

  const ownerSigner = signerFor(owner);
  const baseOpts = {
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    publicKey: owner.publicKey(),
    signTransaction: ownerSigner.signTransaction,
    signAuthEntry: ownerSigner.signAuthEntry,
  };

  // 2. Upload wasms
  const wasms = {
    reinPolicy: fs.readFileSync(path.join(WASM_DIR, 'rein_policy.wasm')),
    spendPolicy: fs.readFileSync(path.join(WASM_DIR, 'spending_limit_policy.wasm')),
    account: fs.readFileSync(path.join(WASM_DIR, 'rein_account.wasm')),
  };
  state.wasmHashes = state.wasmHashes || {};
  state.uploadTx = state.uploadTx || {};
  for (const [key, wasm] of Object.entries(wasms)) {
    const hash = sha256Hex(wasm);
    state.wasmHashes[key] = hash;
    if (state.steps[`upload-${key}`]) {
      log(`upload ${key}: already done (hash ${hash})`);
      continue;
    }
    log(`upload ${key}: ${wasm.length} bytes, sha256 ${hash}`);
    const op = StellarSdk.Operation.invokeHostFunction({
      func: StellarSdk.xdr.HostFunction.hostFunctionTypeUploadContractWasm(wasm),
      auth: [],
    });
    const tx = await StellarSdk.contract.AssembledTransaction.buildWithOp(op, {
      ...baseOpts,
      simulate: true,
    });
    // Upload is misclassified as a "read call" by the SDK (no auths and an
    // empty read-write footprint in simulation), so force signing/sending.
    const sent = await tx.signAndSend({ force: true });
    log(`upload ${key}: tx ${sent.sendTransactionResponse.hash}`);
    await waitForTx(sent.sendTransactionResponse.hash);
    state.uploadTx[key] = sent.sendTransactionResponse.hash;
    state.steps[`upload-${key}`] = true;
    saveJson(STATE_FILE, state);
  }

  // 3. Deploy contracts
  state.contracts = state.contracts || {};
  state.deployTx = state.deployTx || {};
  async function deployContract(key, wasm, constructorArgs) {
    if (state.contracts[key]) {
      log(`deploy ${key}: already deployed at ${state.contracts[key]}`);
      return state.contracts[key];
    }
    const hash = state.wasmHashes[key];
    log(`deploy ${key}: wasm hash ${hash}`);
    const tx = await StellarSdk.contract.Client.deploy(constructorArgs, {
      ...baseOpts,
      wasmHash: hash,
      salt: crypto.randomBytes(32),
    });
    const sent = await tx.signAndSend();
    log(`deploy ${key}: tx ${sent.sendTransactionResponse.hash}`);
    const confirmed = await waitForTx(sent.sendTransactionResponse.hash);
    // SDK 17.4.0: deploy's parseResultXdr returns a Client instance whose
    // options carry the contractId; fall back to the raw returnValue.
    let contractId = sent.result?.options?.contractId ?? sent.result?.contractId ?? null;
    if (!contractId && sent.getTransactionResponse?.returnValue) {
      contractId = StellarSdk.Address.fromScVal(sent.getTransactionResponse.returnValue).toString();
    }
    if (!contractId) {
      throw new Error(`deploy ${key}: could not read contract ID from result: ${JSON.stringify(confirmed)}`);
    }
    log(`deploy ${key}: ${contractId}`);
    state.contracts[key] = contractId;
    state.deployTx[key] = sent.sendTransactionResponse.hash;
    state.steps[`deploy-${key}`] = true;
    saveJson(STATE_FILE, state);
    return contractId;
  }

  const reinPolicyId = await deployContract('reinPolicy', wasms.reinPolicy, undefined);
  const spendPolicyId = await deployContract('spendPolicy', wasms.spendPolicy, undefined);
  // __constructor(signers, policies): owner Delegated signer, empty policies.
  // SDK 17.4.0 Client/deploy takes constructor args as a NAMED-ARG object
  // (funcArgsToScVals reads fields by parameter name), not a positional array.
  const accountId = await deployContract('account', wasms.account, {
    signers: [{ tag: 'Delegated', values: [owner.publicKey()] }],
    policies: new Map(),
  });

  // 4. Add the agent rule (owner management call on the account).
  if (!state.steps['agent-rule']) {
    log('add agent rule: CallContract(USDC), agent signer, both policies');
    const account = await StellarSdk.contract.Client.from({
      contractId: accountId,
      ...baseOpts,
    });
    const policies = new Map();
    policies.set(reinPolicyId, reinPolicyParamsScVal(PER_TX_CAP, [merchant.publicKey()], DAILY_BUDGET, PERIOD_LEDGERS));
    policies.set(spendPolicyId, spendingLimitParamsScVal(DAILY_BUDGET, PERIOD_LEDGERS));
    // Account-management calls are authorized by the smart account itself
    // (owner Default rule, Delegated owner signer). The plain SDK Client
    // flow cannot do that (see scripts/smart-account-auth.mjs): the envelope
    // must be signed before simulation, the entry signature must be an OZ
    // AuthPayload, and the owner needs a separate delegated auth entry.
    const tx = await account.add_context_rule({
      context_type: { tag: 'CallContract', values: [USDC_CONTRACT] },
      name: 'agent-usdc',
      valid_until: null,
      signers: [{ tag: 'Delegated', values: [agent.publicKey()] }],
      policies,
    });
    const { hash, getTransaction } = await submitAsSmartAccountOwner({
      server,
      networkPassphrase: NETWORK_PASSPHRASE,
      signerKeypair: owner,
      accountId,
      assembled: tx,
      log,
    });
    log(`add agent rule: tx ${hash}`);
    state.agentRuleTx = hash;
    state.agentRuleId = extractRuleId(getTransaction);
    log(`add agent rule: id ${state.agentRuleId}`);
    state.steps['agent-rule'] = true;
    saveJson(STATE_FILE, state);
  } else {
    log(`add agent rule: already done (tx ${state.agentRuleTx})`);
  }

  // 5. Verify: read both policies' stored data back from the chain.
  log('verify: reading policy data back from the chain...');
  const reinClient = await StellarSdk.contract.Client.from({
    contractId: reinPolicyId,
    ...baseOpts,
  });
  const spendClient = await StellarSdk.contract.Client.from({
    contractId: spendPolicyId,
    ...baseOpts,
  });
  // Rule IDs: 0 = owner Default, state.agentRuleId = agent rule (parsed from
  // the add_context_rule return value; NOT assumed to be 1 — ids are never
  // reused after a removal).
  const agentRuleId = state.agentRuleId;
  if (agentRuleId === undefined) {
    throw new Error('agent rule ID unknown (state.agentRuleId missing); re-run the deploy to add the rule');
  }
  const reinData = await (await reinClient.get_policy_data({ context_rule_id: agentRuleId, smart_account: accountId })).simulate();
  log(`rein-policy get_policy_data(${agentRuleId}):`, JSON.stringify(reinData.result, bigReplacer));
  const spendData = await (await spendClient.get_spending_limit_data({ context_rule_id: agentRuleId, smart_account: accountId })).simulate();
  log(`spending-limit get_spending_limit_data(${agentRuleId}):`, JSON.stringify(spendData.result, bigReplacer));
  const accountClient = await StellarSdk.contract.Client.from({
    contractId: accountId,
    ...baseOpts,
  });
  const ruleCount = await (await accountClient.get_context_rules_count()).simulate();
  log('account get_context_rules_count():', JSON.stringify(ruleCount.result));

  state.verified = true;
  state.accountId = accountId;
  saveJson(STATE_FILE, state);

  log('\n== DEPLOY COMPLETE ==');
  log(`rein-policy:           ${reinPolicyId}`);
  log(`spending-limit-policy: ${spendPolicyId}`);
  log(`rein-account:          ${accountId}`);
  log(`owner:                 ${owner.publicKey()}`);
  log(`agent:                 ${agent.publicKey()}`);
  log(`merchant:              ${merchant.publicKey()}`);
  log(`state: scripts/.deploy-state.json`);
  log('Next: run scripts/write-deployments.mjs to record docs/DEPLOYMENTS.md,');
  log('then fund the account with testnet USDC and run the live smoke test.');
}

main().catch((e) => {
  console.error('DEPLOY FAILED:', e);
  process.exit(1);
});
