// ReinOwner — owner-side management of the REIN smart account (Phase 2).
//
// Only the owner (Default rule, id 0) can change policy: add/remove
// context rules, add/remove signers and policies. These calls are
// authorized by the smart account itself, via the same AuthPayload +
// delegated-entry flow as payments (scripts/smart-account-auth.mjs),
// with contextRuleIds null (= all contexts under the Default rule).
//
// Used by the Phase 2 runner for the revoke test (F): a second agent
// rule is added, exercised, then removed — the main agent rule (id 2)
// is never touched by these operations. Phase 5 adds the policy setters
// the dashboard uses (per-tx cap, daily budget, merchant allowlist).
// Every setter goes through the same account self-auth flow; callers
// verify the change by reading the policy data back on-chain.
// Testnet only.

import * as StellarSdk from '@stellar/stellar-sdk';
import { submitAsSmartAccountOwner } from './auth.mjs';

const { ScVal, ScMapEntry } = StellarSdk.xdr;
const sym = (s) => ScVal.scvSymbol(s);
const i128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'i128' });
const addr = (g) => new StellarSdk.Address(g).toScVal();

// ScVal builders copied from scripts/deploy.mjs (same contract, same
// struct encoding): a contracttype struct is a map with SYMBOL keys,
// sorted by key — the SDK's generic converter would use string keys,
// which is wrong for structs.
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

// Rule IDs are assigned sequentially by the account (NextId counter, never
// reused after a removal). Read the ID from the add_context_rule return
// value, never assume it.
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

export class ReinOwner {
  /**
   * @param {object} config - loadConfig() result (needs ownerSecret)
   * @param {object} [deps] - injectable for tests: { submit, log }
   */
  constructor(config, deps = {}) {
    if (!config.ownerSecret) {
      throw new Error('owner secret missing: set OWNER_SECRET_KEY or keep scripts/.deploy-identities.json');
    }
    this.cfg = config;
    this.server = new StellarSdk.rpc.Server(config.rpcUrl, { allowHttp: false });
    this.owner = StellarSdk.Keypair.fromSecret(config.ownerSecret);
    this.submit = deps.submit ?? submitAsSmartAccountOwner;
    this.log = deps.log ?? (() => {});
  }

  get ownerPublicKey() {
    return this.owner.publicKey();
  }

  accountClient() {
    return StellarSdk.contract.Client.from({
      contractId: this.cfg.accountId,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.owner.publicKey(),
    });
  }

  /**
   * Add a CallContract(token) context rule with both policies, for a new
   * agent signer. Mirrors scripts/deploy.mjs step 4.
   *
   * @param {object} opts
   * @param {string} opts.signerPublicKey - Delegated signer for the rule
   * @param {string} opts.name - human-readable rule name
   * @param {string} [opts.tokenContract] - defaults to testnet USDC
   * @param {bigint} [opts.perTxCap] - defaults to the main rule's cap
   * @param {string[]} [opts.merchants] - allowlist (public keys)
   * @param {bigint} [opts.dailyBudget] - defaults to the main rule's budget
   * @param {number} [opts.periodLedgers] - defaults to 17280
   * @param {boolean} [opts.attachSpendingLimit] - defaults to true. When
   *   false, ONLY rein-policy is attached: rein-policy now enforces the
   *   budget itself, and the native spending_limit policy must stay off
   *   x402 rules because it emits a `spending_limit_enforced` event
   *   during enforce, which facilitators reject in simulation.
   * @returns {Promise<{ ruleId: number, hash: string }>}
   */
  async addAgentRule({
    signerPublicKey,
    name,
    tokenContract = this.cfg.usdcContract,
    perTxCap = 10_000_000n,
    merchants,
    dailyBudget = 100_000_000n,
    periodLedgers = 17_280,
    attachSpendingLimit = true,
  }) {
    const account = await this.accountClient();
    const policies = new Map();
    policies.set(
      this.cfg.reinPolicyId,
      reinPolicyParamsScVal(perTxCap, merchants ?? [], dailyBudget, periodLedgers),
    );
    if (attachSpendingLimit) {
      policies.set(this.cfg.spendPolicyId, spendingLimitParamsScVal(dailyBudget, periodLedgers));
    }
    const assembled = await account.add_context_rule({
      context_type: { tag: 'CallContract', values: [tokenContract] },
      name,
      valid_until: null,
      signers: [{ tag: 'Delegated', values: [signerPublicKey] }],
      policies,
    });
    const { hash, getTransaction } = await this.submit({
      server: this.server,
      networkPassphrase: this.cfg.networkPassphrase,
      signerKeypair: this.owner,
      accountId: this.cfg.accountId,
      assembled,
      log: this.log,
    });
    return { ruleId: extractRuleId(getTransaction), hash };
  }

  /** Read a context rule exactly as stored (management calls need the struct). */
  async getContextRule(ruleId) {
    const account = await this.accountClient();
    const res = await (await account.get_context_rule({ context_rule_id: ruleId })).simulate();
    return res.result;
  }

  /** Contract client for a policy contract, sourced by the owner key. */
  async policyClient(policyId) {
    return StellarSdk.contract.Client.from({
      contractId: policyId,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.owner.publicKey(),
    });
  }

  /** Submit one owner management call through account self-auth. */
  async submitManagement(assembled) {
    const { hash } = await this.submit({
      server: this.server,
      networkPassphrase: this.cfg.networkPassphrase,
      signerKeypair: this.owner,
      accountId: this.cfg.accountId,
      assembled,
      log: this.log,
    });
    return { hash };
  }

  /**
   * Set the per-transaction cap on a rule's rein-policy (v1 or v2 — both
   * expose set_per_tx_cap). Owner-only on-chain.
   *
   * @param {object} opts
   * @param {number} opts.ruleId
   * @param {string} opts.policyId - the rein-policy contract on the rule
   * @param {bigint} opts.newCapStroops - must be > 0 (contract enforces)
   * @returns {Promise<{ hash: string }>}
   */
  async setPerTxCap({ ruleId, policyId, newCapStroops }) {
    const [rule, policy] = await Promise.all([
      this.getContextRule(ruleId),
      this.policyClient(policyId),
    ]);
    const assembled = await policy.set_per_tx_cap({
      new_cap: BigInt(newCapStroops),
      context_rule: rule,
      smart_account: this.cfg.accountId,
    });
    return this.submitManagement(assembled);
  }

  /**
   * Set the rolling daily budget on one budget policy. Which contract
   * holds the budget depends on the rule: the native spending-limit
   * policy (main rule), rein-policy v2 (x402 rule), or both (fresh
   * deployments attach both) — the caller sets each attached budget
   * policy so they can never disagree. Period is fixed at install.
   *
   * @param {object} opts
   * @param {number} opts.ruleId
   * @param {string} opts.policyId - native spending-limit or rein-policy v2
   * @param {bigint} opts.newLimitStroops - must be > 0 (contract enforces)
   * @returns {Promise<{ hash: string }>}
   */
  async setSpendingLimit({ ruleId, policyId, newLimitStroops }) {
    const [rule, policy] = await Promise.all([
      this.getContextRule(ruleId),
      this.policyClient(policyId),
    ]);
    const assembled = await policy.set_spending_limit({
      new_limit: BigInt(newLimitStroops),
      context_rule: rule,
      smart_account: this.cfg.accountId,
    });
    return this.submitManagement(assembled);
  }

  /** Add a merchant to a rule's rein-policy allowlist. Owner-only. */
  async addMerchant({ ruleId, policyId, merchant }) {
    const [rule, policy] = await Promise.all([
      this.getContextRule(ruleId),
      this.policyClient(policyId),
    ]);
    const assembled = await policy.add_merchant({
      merchant,
      context_rule: rule,
      smart_account: this.cfg.accountId,
    });
    return this.submitManagement(assembled);
  }

  /**
   * Remove a merchant from a rule's rein-policy allowlist. Owner-only.
   * Removing the last merchant locks the rule (no payment can pass the
   * allowlist) until another merchant is added — the contract allows it,
   * the dashboard warns before doing it.
   */
  async removeMerchant({ ruleId, policyId, merchant }) {
    const [rule, policy] = await Promise.all([
      this.getContextRule(ruleId),
      this.policyClient(policyId),
    ]);
    const assembled = await policy.remove_merchant({
      merchant,
      context_rule: rule,
      smart_account: this.cfg.accountId,
    });
    return this.submitManagement(assembled);
  }

  /**
   * Remove a context rule (revoke). The account uninstalls all policies
   * on the rule and cleans up its stored data (signers, policies,
   * metadata). The rule ID is never reused.
   *
   * @param {number} ruleId
   * @returns {Promise<{ hash: string }>}
   */
  async removeAgentRule(ruleId) {
    const account = await this.accountClient();
    const assembled = await account.remove_context_rule({ context_rule_id: ruleId });
    const { hash } = await this.submit({
      server: this.server,
      networkPassphrase: this.cfg.networkPassphrase,
      signerKeypair: this.owner,
      accountId: this.cfg.accountId,
      assembled,
      log: this.log,
    });
    return { hash };
  }
}
