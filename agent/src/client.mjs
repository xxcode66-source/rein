// ReinAgent — the reusable agent client (Phase 2).
//
// An AI agent (or a human driving it) pays from the REIN smart account
// with this client. The agent key is untrusted by design: it can only
// spend inside the on-chain policy (per-tx cap, merchant allowlist, asset
// allowlist, daily budget). The client never enforces limits itself —
// enforcement happens in the contracts at payment time; the client only
// builds the invocation, authorizes it through the smart-account flow,
// submits, and reports the real outcome.
//
// Testnet only. The agent secret comes from loadConfig() (env, .env, or
// the gitignored Phase 1 deploy identities) and is never logged.

import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';
import { loadConfig, REPO_ROOT } from './config.mjs';
import { parseUsdcAmount, formatUsdc } from './amounts.mjs';
import { classifyDenial } from './errors.mjs';
import { submitAsSmartAccountOwner } from './auth.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bigReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

export class PaymentDeniedError extends Error {
  /**
   * @param {string} kind - DenialKind from errors.mjs
   * @param {string} message
   */
  constructor(kind, message) {
    super(message);
    this.name = 'PaymentDeniedError';
    this.kind = kind;
  }
}

export class ReinAgent {
  /**
   * @param {object} [config] - loadConfig() result; defaults to loadConfig()
   * @param {object} [deps] - injectable for tests: { submit, buildTransfer, buildSetCap, log, onDenial }
   */
  constructor(config = loadConfig(), deps = {}) {
    this.cfg = config;
    this.server = new StellarSdk.rpc.Server(config.rpcUrl, { allowHttp: false });
    this.agent = StellarSdk.Keypair.fromSecret(config.agentSecret);
    this.submit = deps.submit ?? submitAsSmartAccountOwner;
    // Build steps are injectable so unit tests can run offline: the real
    // SDK Client fetches the contract spec from RPC when building a call.
    this.buildTransfer = deps.buildTransfer ?? this.defaultBuildTransfer.bind(this);
    this.buildSetCap = deps.buildSetCap ?? this.defaultBuildSetCap.bind(this);
    this.log = deps.log ?? (() => {});
    // Phase 5: optional denial-history sink (agent/src/history.mjs).
    // Denied payments have no tx hash, so this log is their only record.
    this.onDenial = deps.onDenial ?? null;
  }

  /** The agent's public key (the Delegated signer on the agent rule). */
  get agentPublicKey() {
    return this.agent.publicKey();
  }

  /** The demo merchant's public key, from env, deploy state, or identities. */
  merchantPublicKey() {
    if (this.cfg.merchant) return this.cfg.merchant;
    // Prefer the public key in deploy state over opening the identities
    // file (which also holds owner/agent secrets) — Phase 6 review.
    try {
      const state = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'scripts', '.deploy-state.json'), 'utf8'),
      );
      if (state.merchantPublicKey) return state.merchantPublicKey;
    } catch {
      // fall through to the identities file (pre-Phase-6 deployments)
    }
    try {
      const identities = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'scripts', '.deploy-identities.json'), 'utf8'),
      );
      if (identities.merchant) {
        return StellarSdk.Keypair.fromSecret(identities.merchant).publicKey();
      }
    } catch {
      // fall through to the error below
    }
    throw new Error('merchant public key unknown: set REIN_MERCHANT or keep scripts/.deploy-identities.json');
  }

  /**
   * Pay from the smart account.
   *
   * @param {object} opts
   * @param {string} opts.to - recipient G-address
   * @param {bigint|string|number} opts.amount - stroops (bigint) or decimal USDC string
   * @param {string} [opts.assetContract] - token contract to transfer (default: testnet USDC)
   * @returns {Promise<{ ok: true, hash: string, to: string, amountStroops: bigint, assetContract: string }>}
   * @throws {PaymentDeniedError} when the policy layer rejects the payment
   * @throws {Error} on invalid input or submission failure
   */
  async pay({ to, amount, assetContract = this.cfg.usdcContract }) {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(to)) {
      throw new Error(`invalid recipient address: ${to}`);
    }
    if (!StellarSdk.StrKey.isValidContract(assetContract)) {
      throw new Error(`invalid asset contract: ${assetContract}`);
    }
    const amountStroops = typeof amount === 'bigint' ? amount : parseUsdcAmount(amount);
    if (amountStroops <= 0n) throw new Error(`amount must be > 0, got ${amountStroops}`);

    const assembled = await this.buildTransfer({ assetContract, to, amountStroops });
    try {
      const { hash } = await this.submit({
        server: this.server,
        networkPassphrase: this.cfg.networkPassphrase,
        signerKeypair: this.agent,
        accountId: this.cfg.accountId,
        assembled,
        contextRuleIds: [this.cfg.agentRuleId],
        log: this.log,
      });
      return { ok: true, hash, to, amountStroops, assetContract };
    } catch (e) {
      const { kind, detail } = classifyDenial(e);
      this.onDenial?.({
        source: 'agent',
        stage: 'payment',
        ruleId: this.cfg.agentRuleId,
        amountStroops,
        to,
        merchant: to,
        assetContract,
        kind,
        reason: detail,
      });
      throw new PaymentDeniedError(kind, detail);
    }
  }

  /** Default transfer builder (hits the RPC for the contract spec). */
  async defaultBuildTransfer({ assetContract, to, amountStroops }) {
    const client = await StellarSdk.contract.Client.from({
      contractId: assetContract,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.agent.publicKey(),
    });
    return client.transfer({
      from: this.cfg.accountId,
      to,
      amount: amountStroops,
    });
  }

  /** Default set_per_tx_cap builder (hits the RPC for the contract spec). */
  async defaultBuildSetCap({ newCapStroops }) {
    // Read the rule back so the ContextRule struct arg is exactly what the
    // account stores (fields: context_type, id, name, policies, policy_ids,
    // signer_ids, signers, valid_until).
    const rule = await this.getContextRule(this.cfg.agentRuleId);
    const client = await StellarSdk.contract.Client.from({
      contractId: this.cfg.reinPolicyId,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.agent.publicKey(),
    });
    return client.set_per_tx_cap({
      new_cap: BigInt(newCapStroops),
      context_rule: rule,
      smart_account: this.cfg.accountId,
    });
  }

  /**
   * Attempt a policy change as the agent: raise the per-tx cap on the
   * agent's own rule. This MUST be rejected — policy management requires
   * authorization from the smart account itself (owner Default rule) and
   * the agent's rule only covers CallContract(USDC). Returns the denial
   * instead of throwing, so callers can record it as a test case.
   *
   * @param {bigint} newCapStroops - the cap the agent tries to set for itself
   * @returns {Promise<{ denied: boolean, error?: string, kind?: string, tx?: string }>}
   */
  async attemptRaiseOwnCap(newCapStroops) {
    const assembled = await this.buildSetCap({ newCapStroops });
    try {
      const { hash } = await this.submit({
        server: this.server,
        networkPassphrase: this.cfg.networkPassphrase,
        signerKeypair: this.agent,
        accountId: this.cfg.accountId,
        assembled,
        contextRuleIds: [this.cfg.agentRuleId],
        log: this.log,
      });
      // An accepted policy change by the agent would be a security failure.
      return { denied: false, tx: hash };
    } catch (e) {
      const { kind, detail } = classifyDenial(e);
      this.onDenial?.({
        source: 'agent',
        stage: 'policy-change',
        ruleId: this.cfg.agentRuleId,
        amountStroops: BigInt(newCapStroops),
        to: null,
        merchant: null,
        assetContract: this.cfg.reinPolicyId,
        kind,
        reason: `agent attempted to raise its own per-tx cap: ${detail}`,
      });
      return { denied: true, kind, error: detail };
    }
  }

  // ---------- read-only status helpers (no auth, no spend) ----------

  async usdcBalance(address) {
    const client = await StellarSdk.contract.Client.from({
      contractId: this.cfg.usdcContract,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.agent.publicKey(),
    });
    const res = await (await client.balance({ id: address })).simulate();
    return BigInt(res.result);
  }

  async xlmBalance(publicKey) {
    const res = await fetch(`${this.cfg.horizonUrl}/accounts/${publicKey}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Horizon lookup failed: ${res.status}`);
    const acct = await res.json();
    const native = (acct.balances ?? []).find((b) => b.asset_type === 'native');
    return native ? native.balance : null;
  }

  async spendData(ruleId = this.cfg.agentRuleId) {
    const client = await StellarSdk.contract.Client.from({
      contractId: this.cfg.spendPolicyId,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.agent.publicKey(),
    });
    const res = await (
      await client.get_spending_limit_data({ context_rule_id: ruleId, smart_account: this.cfg.accountId })
    ).simulate();
    return res.result;
  }

  async policyData(ruleId = this.cfg.agentRuleId) {
    const client = await StellarSdk.contract.Client.from({
      contractId: this.cfg.reinPolicyId,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.agent.publicKey(),
    });
    const res = await (
      await client.get_policy_data({ context_rule_id: ruleId, smart_account: this.cfg.accountId })
    ).simulate();
    return res.result;
  }

  async getContextRule(ruleId) {
    const client = await StellarSdk.contract.Client.from({
      contractId: this.cfg.accountId,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.agent.publicKey(),
    });
    const res = await (await client.get_context_rule({ context_rule_id: ruleId })).simulate();
    return res.result;
  }

  async getRulesCount() {
    const client = await StellarSdk.contract.Client.from({
      contractId: this.cfg.accountId,
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      publicKey: this.agent.publicKey(),
    });
    const res = await (await client.get_context_rules_count()).simulate();
    return Number(res.result);
  }

  async latestLedger() {
    const res = await this.server.getLatestLedger();
    return res.sequence;
  }

  /**
   * Full status snapshot: balances, policy data, spend data, rules.
   * Nothing here spends or changes state.
   */
  async status() {
    // spendData() resolves to null for rules that attach only rein-policy
    // v2 (rule 5): the native spending_limit policy is not installed there,
    // and its budget lives in rein-policy v2's own fields instead.
    // The merchant balance is informational and must not fail the whole
    // snapshot: the SAC balance() for a classic account with no trustline
    // traps with Contract #13, so a trustline-less merchant resolves to
    // null here (the demo bootstrap creates the merchant trustline in
    // fund-account.mjs; this only degrades the display, never a payment).
    const [accountUsdc, merchantUsdc, agentXlm, spend, policy, rulesCount, ledger] = await Promise.all([
      this.usdcBalance(this.cfg.accountId),
      this.usdcBalance(this.merchantPublicKey()).catch(() => null),
      this.xlmBalance(this.agent.publicKey()),
      this.spendData().catch(() => null),
      this.policyData(),
      this.getRulesCount(),
      this.latestLedger(),
    ]);
    // Budget source: native spending_limit when attached (rules 2/4),
    // else rein-policy v2's own fields (rule 5). spendData() resolves
    // (not rejects) to { error } when no native policy is installed.
    const budget = spend && !spend.error ? spend : policy;
    return {
      accountId: this.cfg.accountId,
      agent: this.agent.publicKey(),
      agentRuleId: this.cfg.agentRuleId,
      merchant: this.merchantPublicKey(),
      ledger,
      accountUsdcStroops: accountUsdc,
      accountUsdc: formatUsdc(accountUsdc),
      merchantUsdcStroops: merchantUsdc,
      merchantUsdc: merchantUsdc === null ? null : formatUsdc(merchantUsdc),
      agentXlm,
      perTxCapStroops: BigInt(policy.per_tx_cap),
      perTxCap: formatUsdc(policy.per_tx_cap),
      merchants: policy.merchants,
      spendingLimitStroops: BigInt(budget.spending_limit),
      spendingLimit: formatUsdc(budget.spending_limit),
      periodLedgers: Number(budget.period_ledgers),
      cachedTotalSpentStroops: BigInt(budget.cached_total_spent),
      cachedTotalSpent: formatUsdc(budget.cached_total_spent),
      spendHistory: budget.spending_history ?? [],
      rulesCount,
    };
  }

  /**
   * Create a fresh testnet wallet with a USDC trustline, for the
   * unknown-merchant case (B): the SAC rejects trustline-less recipients
   * with Contract #13 before any policy runs, so a true allowlist test
   * needs a trustlined stranger. The secret is used only in memory and
   * discarded; only the public key is returned.
   */
  async prepareStranger() {
    const stranger = StellarSdk.Keypair.random();
    const fund = await fetch(
      `https://friendbot.stellar.org/?addr=${encodeURIComponent(stranger.publicKey())}`,
    );
    if (!fund.ok) throw new Error(`Friendbot failed: ${fund.status} ${(await fund.text()).slice(0, 200)}`);
    const asset = new StellarSdk.Asset('USDC', this.cfg.usdcIssuer);
    const source = await this.server.getAccount(stranger.publicKey());
    const tx = new StellarSdk.TransactionBuilder(source, {
      fee: '100',
      networkPassphrase: this.cfg.networkPassphrase,
    })
      .addOperation(StellarSdk.Operation.changeTrust({ asset, limit: '100000' }))
      .setTimeout(180)
      .build();
    tx.sign(stranger);
    const sent = await this.server.sendTransaction(tx);
    if (sent.status !== 'PENDING') throw new Error(`trustline tx not PENDING: ${JSON.stringify(sent)}`);
    for (let i = 0; i < 30; i++) {
      const res = await this.server.getTransaction(sent.hash);
      if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) break;
      if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error('stranger trustline tx FAILED');
      }
      await sleep(2000);
    }
    return { publicKey: stranger.publicKey(), trustlineTx: sent.hash };
  }
}

export { formatUsdc, parseUsdcAmount };
export { bigReplacer };
