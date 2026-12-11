// Configuration for the REIN agent client (Phase 2).
//
// Precedence (highest first):
//   1. Environment variables (see .env.example at the repo root).
//   2. Repo-root `.env` file (minimal KEY=VALUE parser below; never committed).
//   3. Phase 1 deploy state: scripts/.deploy-state.json (contract IDs) and
//      scripts/.deploy-identities.json (testnet keypairs, mode 600).
//
// The agent key is untrusted by design: it can only spend within the
// on-chain policy. It is still a secret — never print it, never commit it.
// Testnet only.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEFAULTS = Object.freeze({
  rpcUrl: 'https://soroban-testnet.stellar.org',
  horizonUrl: 'https://horizon-testnet.stellar.org',
  networkPassphrase: 'Test SDF Network ; September 2015',
  usdcContract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
  usdcIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  usdcDecimals: 7,
  // Native XLM SAC on testnet (verified: Asset.native().contractId(TESTNET)).
  nativeSac: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
});

// Minimal .env parser: KEY=VALUE lines, ignores blanks and `#` comments.
// No variable expansion, no quotes handling beyond stripping one pair of
// surrounding double quotes. Values from the real environment win.
function loadDotEnv(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function pick(env, fileEnv, key, fallback = undefined) {
  if (env[key] !== undefined && env[key] !== '') return env[key];
  if (fileEnv[key] !== undefined && fileEnv[key] !== '') return fileEnv[key];
  return fallback;
}

/**
 * Load the agent client configuration.
 *
 * @param {object} [overrides] - values that win over every other source
 *   (used by tests and by the Phase 2 runner).
 * @returns {object} frozen config (secrets included — callers must not log it)
 * @throws {Error} when a required value is missing
 */
export function loadConfig(overrides = {}) {
  const fileEnv = loadDotEnv(path.join(REPO_ROOT, '.env'));
  const env = process.env;
  const state = readJson(path.join(REPO_ROOT, 'scripts', '.deploy-state.json'));
  const identities = readJson(path.join(REPO_ROOT, 'scripts', '.deploy-identities.json'));

  const accountId = pick(env, fileEnv, 'REIN_ACCOUNT_CONTRACT_ID', state?.contracts?.account);
  const reinPolicyId = pick(env, fileEnv, 'REIN_POLICY_CONTRACT_ID', state?.contracts?.reinPolicy);
  const spendPolicyId = pick(env, fileEnv, 'SPENDING_LIMIT_POLICY_CONTRACT_ID', state?.contracts?.spendPolicy);
  const agentRuleIdRaw = pick(env, fileEnv, 'REIN_AGENT_RULE_ID', state?.agentRuleId);
  const agentSecret = pick(env, fileEnv, 'AGENT_SECRET_KEY', identities?.agent);
  const ownerSecret = pick(env, fileEnv, 'OWNER_SECRET_KEY', identities?.owner);
  // The demo merchant's public key: env only. The deploy identities file
  // holds the merchant SECRET; callers that need the public key derive it
  // with the SDK (see client.mjs merchantPublicKey()).

  const cfg = {
    rpcUrl: pick(env, fileEnv, 'STELLAR_RPC_URL', DEFAULTS.rpcUrl),
    horizonUrl: pick(env, fileEnv, 'HORIZON_URL', DEFAULTS.horizonUrl),
    networkPassphrase: pick(env, fileEnv, 'STELLAR_NETWORK_PASSPHRASE', DEFAULTS.networkPassphrase),
    usdcContract: pick(env, fileEnv, 'USDC_CONTRACT', DEFAULTS.usdcContract),
    usdcIssuer: pick(env, fileEnv, 'USDC_ISSUER', DEFAULTS.usdcIssuer),
    usdcDecimals: Number(pick(env, fileEnv, 'USDC_DECIMALS', DEFAULTS.usdcDecimals)),
    nativeSac: DEFAULTS.nativeSac,
    accountId,
    reinPolicyId,
    spendPolicyId,
    agentRuleId: agentRuleIdRaw === undefined ? undefined : Number(agentRuleIdRaw),
    agentSecret,
    ownerSecret,
    // The demo merchant's public key: env wins, else the deploy identities
    // file holds only the secret, so callers derive it with the SDK.
    merchant: pick(env, fileEnv, 'REIN_MERCHANT'),
    ...overrides,
  };

  const missing = [];
  if (!cfg.accountId) missing.push('REIN_ACCOUNT_CONTRACT_ID');
  if (!cfg.reinPolicyId) missing.push('REIN_POLICY_CONTRACT_ID');
  if (!cfg.spendPolicyId) missing.push('SPENDING_LIMIT_POLICY_CONTRACT_ID');
  if (cfg.agentRuleId === undefined || Number.isNaN(cfg.agentRuleId)) missing.push('REIN_AGENT_RULE_ID');
  if (!cfg.agentSecret) missing.push('AGENT_SECRET_KEY');
  if (missing.length > 0) {
    throw new Error(
      `missing agent config: ${missing.join(', ')} — set them in .env / environment, or run scripts/deploy.mjs first`,
    );
  }
  // Testnet-only guard (Phase 6 security review): the passphrase is
  // env-overridable, and a stray mainnet passphrase + RPC URL would point
  // these testnet keys at mainnet. Refuse anything but the testnet
  // passphrase unless the operator explicitly opts out.
  if (
    cfg.networkPassphrase !== DEFAULTS.networkPassphrase &&
    pick(env, fileEnv, 'REIN_ALLOW_NON_TESTNET') !== '1'
  ) {
    throw new Error(
      `refusing non-testnet network passphrase "${cfg.networkPassphrase}" — REIN is testnet-only ` +
        '(set REIN_ALLOW_NON_TESTNET=1 only if you really mean it)',
    );
  }
  return Object.freeze(cfg);
}

/**
 * Load the x402 rule configuration (Phase 3/4).
 *
 * Resolution (highest first): env REIN_X402_RULE_ID /
 * REIN_POLICY_V2_CONTRACT_ID, repo-root .env, then
 * scripts/.deploy-state.json (`x402` block, else the legacy
 * `x402Rule5Id` + `contracts.reinPolicyV2` keys).
 *
 * The policy fallback `contracts.reinPolicy` is correct for a fresh
 * `scripts/deploy.mjs` run: it deploys the current rein-policy source,
 * which IS v2 (no event on the payment path). In the live repo the v2
 * contract is deployed separately as `contracts.reinPolicyV2`, which
 * wins over the v1 `contracts.reinPolicy`.
 *
 * @param {object} [overrides] - values that win over every other source
 * @returns {{ ruleId: number, reinPolicyId: string }}
 * @throws {Error} when a required value is missing
 */
export function loadX402Config(overrides = {}) {
  const fileEnv = loadDotEnv(path.join(REPO_ROOT, '.env'));
  const env = process.env;
  const state = readJson(path.join(REPO_ROOT, 'scripts', '.deploy-state.json'));

  const ruleIdRaw = pick(
    env,
    fileEnv,
    'REIN_X402_RULE_ID',
    state?.x402?.ruleId ?? state?.x402Rule5Id,
  );
  const reinPolicyId = pick(
    env,
    fileEnv,
    'REIN_POLICY_V2_CONTRACT_ID',
    state?.x402?.reinPolicyId ?? state?.contracts?.reinPolicyV2 ?? state?.contracts?.reinPolicy,
  );

  const cfg = {
    ruleId: ruleIdRaw === undefined ? undefined : Number(ruleIdRaw),
    reinPolicyId,
    ...overrides,
  };

  const missing = [];
  if (cfg.ruleId === undefined || Number.isNaN(cfg.ruleId)) missing.push('REIN_X402_RULE_ID');
  if (!cfg.reinPolicyId) missing.push('REIN_POLICY_V2_CONTRACT_ID');
  if (missing.length > 0) {
    throw new Error(
      `missing x402 config: ${missing.join(', ')} — run scripts/add-x402-rule.mjs first`,
    );
  }
  return Object.freeze(cfg);
}

/** Redacted view of a config, safe to log. */
export function redactConfig(cfg) {
  return {
    rpcUrl: cfg.rpcUrl,
    accountId: cfg.accountId,
    reinPolicyId: cfg.reinPolicyId,
    spendPolicyId: cfg.spendPolicyId,
    agentRuleId: cfg.agentRuleId,
    usdcContract: cfg.usdcContract,
    agentSecret: cfg.agentSecret ? '<set>' : '<missing>',
    ownerSecret: cfg.ownerSecret ? '<set>' : '<missing>',
  };
}
