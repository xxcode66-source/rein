// Dashboard chain layer (Phase 5): every read and owner action against
// Stellar testnet, server-side only.
//
// Secrets never leave this process: the owner/agent keys come from
// loadConfig() (env, .env, or gitignored deploy identities) and the
// browser only receives public keys, contract IDs, balances, policy
// data, and tx hashes.
//
// Auth honesty: dashboard management actions are signed by the server
// with the gitignored TESTNET owner key. That is a MOCK/demo-only auth
// path — it is NOT passkey auth, and the UI/README label it as such.
// The passkey panel (web/src/passkey-client.mjs) uses Smart Account Kit
// in the browser to create/connect a passkey smart account; that wallet
// is separate from this REIN account, whose Default rule signer is the
// Delegated owner key above. Wiring a passkey signer into this account's
// Default rule is future work, stated plainly in docs/PHASE5.md.
//
// Policy layouts handled (both live on the demo account):
//   - main rule: rein-policy v1 (cap + allowlist only) + native
//     spending-limit policy (budget)
//   - x402 rule: rein-policy v2 alone (cap + allowlist + budget)
//   - fresh deployments: rein-policy v2 + native (both carry budget;
//     a budget change sets both so they cannot disagree)

import * as StellarSdk from '@stellar/stellar-sdk';
import { loadConfig, loadX402Config } from '../../agent/src/config.mjs';
import { ReinAgent, PaymentDeniedError } from '../../agent/src/client.mjs';
import { ReinOwner } from '../../agent/src/owner.mjs';
import { parseUsdcAmount, formatUsdc } from '../../agent/src/amounts.mjs';
import { denialLogger, readDenialLog } from '../../agent/src/history.mjs';
import { budgetView, effectiveBudget } from './budget.mjs';
import { allowedRow, deniedRow, mergeHistory, historySummary } from './history.mjs';
import { SEEDED_DENIALS } from './seed-history.mjs';

// Smart Account Kit testnet deployment (public values, env-overridable).
// Source: stellar/smart-account-kit repo, demo/src/config.ts +
// docs/deployments-stellar-accounts-0.8-2026-10-25.md (read 2026-12-11):
// v0.8.0 account WASM hash, shared testnet WebAuthn verifier, and the
// fee-sponsoring relayer proxy the kit demo defaults to.
export const PASSKEY_DEFAULTS = Object.freeze({
  accountWasmHash: 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1',
  webauthnVerifierAddress: 'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F',
  relayerUrl: 'https://smart-account-relayer-proxy.sdf-ecosystem.workers.dev',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isErrorResult = (v) => Boolean(v && typeof v === 'object' && v.error);
const errText = (v) => String(v?.error?.message ?? v?.error ?? 'unknown error');

function serializeBudget(view, policyId, label) {
  if (!view) return null;
  return {
    policyId,
    label,
    limitStroops: view.limitStroops.toString(),
    limit: formatUsdc(view.limitStroops),
    periodLedgers: view.periodLedgers,
    spentStroops: view.spentStroops.toString(),
    spent: formatUsdc(view.spentStroops),
    remainingStroops: view.remainingStroops.toString(),
    remaining: formatUsdc(view.remainingStroops),
    cachedTotalSpentStroops: view.cachedTotalSpentStroops.toString(),
    cachedTotalSpent: formatUsdc(view.cachedTotalSpentStroops),
    cachedIncludesAgedOut: view.cachedIncludesAgedOut,
    nextExpiryLedger: view.nextExpiryLedger,
    nextExpiryAmount: view.nextExpiryAmountStroops === null ? null : formatUsdc(view.nextExpiryAmountStroops),
    exhausted: view.exhausted,
  };
}

export class DashboardChain {
  /**
   * @param {object} opts
   * @param {string} opts.denialLogPath - JSONL denial log (gitignored)
   * @param {object} [opts.env] - environment (default process.env)
   */
  constructor({ denialLogPath, env = process.env } = {}) {
    this.env = env;
    this.cfg = loadConfig();
    try {
      this.x402 = loadX402Config();
    } catch {
      this.x402 = null; // dashboard still works for the main rule
    }
    this.denialLogPath = denialLogPath;
    this.onDenial = denialLogger(denialLogPath);
    this.agent = new ReinAgent(this.cfg, { onDenial: this.onDenial });
    this.owner = new ReinOwner(this.cfg);
    this.server = new StellarSdk.rpc.Server(this.cfg.rpcUrl, { allowHttp: false });
    this.clients = new Map();
    // Dedicated demo rule for the revoke flow. The signer secret exists
    // only in this process's memory and is never sent to the browser.
    this.demo = null;
    this.historyCache = null;
  }

  passkeyConfig() {
    return {
      rpcUrl: this.cfg.rpcUrl,
      networkPassphrase: this.cfg.networkPassphrase,
      accountWasmHash: this.env.REIN_PASSKEY_ACCOUNT_WASM_HASH ?? PASSKEY_DEFAULTS.accountWasmHash,
      webauthnVerifierAddress:
        this.env.REIN_PASSKEY_WEBAUTHN_VERIFIER ?? PASSKEY_DEFAULTS.webauthnVerifierAddress,
      relayerUrl: this.env.REIN_PASSKEY_RELAYER_URL ?? PASSKEY_DEFAULTS.relayerUrl,
      reinAccountId: this.cfg.accountId,
    };
  }

  authStatus() {
    return {
      mode: 'demo-owner-key',
      label:
        'MOCK/demo-only auth: management is signed server-side with the gitignored testnet owner key, not a passkey. The passkey panel creates/connects a separate Smart Account Kit wallet.',
      ownerPublicKey: this.owner.ownerPublicKey,
      agentPublicKey: this.agent.agentPublicKey,
      merchantPublicKey: this.agent.merchantPublicKey(),
    };
  }

  async client(contractId) {
    if (!this.clients.has(contractId)) {
      this.clients.set(
        contractId,
        StellarSdk.contract.Client.from({
          contractId,
          rpcUrl: this.cfg.rpcUrl,
          networkPassphrase: this.cfg.networkPassphrase,
          publicKey: this.agent.agentPublicKey,
        }),
      );
    }
    return this.clients.get(contractId);
  }

  async simulate(contractId, method, args) {
    const client = await this.client(contractId);
    if (typeof client[method] !== 'function') {
      return { error: { message: `contract ${contractId} has no method ${method}` } };
    }
    const res = await (await client[method](args)).simulate();
    return res.result;
  }

  async latestLedger() {
    return (await this.server.getLatestLedger()).sequence;
  }

  async usdcBalance(address) {
    const result = await this.simulate(this.cfg.usdcContract, 'balance', { id: address });
    if (isErrorResult(result)) return null;
    return BigInt(result);
  }

  async xlmBalance(publicKey) {
    const res = await fetch(`${this.cfg.horizonUrl}/accounts/${publicKey}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Horizon lookup failed: ${res.status}`);
    const acct = await res.json();
    return (acct.balances ?? []).find((b) => b.asset_type === 'native')?.balance ?? null;
  }

  policyLabel(policyId) {
    if (policyId === this.cfg.spendPolicyId) return 'native spending-limit';
    if (this.x402 && policyId === this.x402.reinPolicyId) return 'rein-policy v2';
    if (policyId === this.cfg.reinPolicyId) return 'rein-policy v1';
    return 'unknown policy';
  }

  /** Read one rule + its policy data, normalized for the dashboard. */
  async readRule(ruleId, latestLedger) {
    const rule = await this.simulate(this.cfg.accountId, 'get_context_rule', {
      context_rule_id: ruleId,
    });
    if (isErrorResult(rule)) return null;

    const contextType = rule.context_type?.tag ?? 'Unknown';
    const token = contextType === 'CallContract' ? rule.context_type.values?.[0] ?? null : null;
    const signers = (rule.signers ?? []).map((s) => ({
      type: s.tag,
      value: s.values?.[0] ?? null,
    }));

    let reinPolicy = null;
    const budgets = [];
    for (const policyId of rule.policies ?? []) {
      const label = this.policyLabel(policyId);
      if (policyId === this.cfg.spendPolicyId) {
        const data = await this.simulate(policyId, 'get_spending_limit_data', {
          context_rule_id: ruleId,
          smart_account: this.cfg.accountId,
        });
        if (!isErrorResult(data)) budgets.push(serializeBudget(budgetView(data, latestLedger), policyId, label));
        continue;
      }
      const data = await this.simulate(policyId, 'get_policy_data', {
        context_rule_id: ruleId,
        smart_account: this.cfg.accountId,
      });
      if (isErrorResult(data) || data.per_tx_cap === undefined) continue;
      const hasBudget = data.spending_limit !== undefined;
      reinPolicy = {
        policyId,
        label,
        perTxCapStroops: BigInt(data.per_tx_cap).toString(),
        perTxCap: formatUsdc(data.per_tx_cap),
        merchants: data.merchants ?? [],
        hasBudget,
      };
      if (hasBudget) budgets.push(serializeBudget(budgetView(data, latestLedger), policyId, label));
    }

    const eff = effectiveBudget(
      budgets.map((b) => ({
        limitStroops: BigInt(b.limitStroops),
        spentStroops: BigInt(b.spentStroops),
        remainingStroops: BigInt(b.remainingStroops),
      })),
    );

    return {
      id: Number(rule.id),
      name: rule.name,
      contextType,
      token,
      signers,
      validUntil: rule.valid_until ?? null,
      policies: (rule.policies ?? []).map((policyId) => ({ policyId, label: this.policyLabel(policyId) })),
      reinPolicy,
      budgets,
      effectiveBudget: eff
        ? {
            limit: formatUsdc(eff.limitStroops),
            limitStroops: eff.limitStroops.toString(),
            spent: formatUsdc(eff.spentStroops),
            spentStroops: eff.spentStroops.toString(),
            remaining: formatUsdc(eff.remainingStroops),
            remainingStroops: eff.remainingStroops.toString(),
            exhausted: eff.exhausted,
          }
        : null,
      isMainRule: ruleId === this.cfg.agentRuleId,
      isX402Rule: Boolean(this.x402 && ruleId === this.x402.ruleId),
      isDemoRule: Boolean(this.demo && ruleId === this.demo.ruleId),
    };
  }

  async readRules(latestLedger) {
    const countResult = await this.simulate(this.cfg.accountId, 'get_context_rules_count', {});
    const count = isErrorResult(countResult) ? null : Number(countResult);
    // Rule IDs are never reused, so existing IDs are not contiguous.
    // Probe a bounded range; missing IDs return an error result.
    const probeMax = Number(
      this.env.REIN_RULE_PROBE_MAX ??
        Math.max(16, (this.x402?.ruleId ?? 0) + 8, (this.demo?.ruleId ?? 0) + 4),
    );
    const ids = Array.from({ length: probeMax + 1 }, (_, i) => i);
    const rules = [];
    for (let i = 0; i < ids.length; i += 8) {
      const batch = await Promise.all(ids.slice(i, i + 8).map((id) => this.readRule(id, latestLedger)));
      rules.push(...batch.filter(Boolean));
    }
    return { count, probeMax, rules };
  }

  /** Full live snapshot for the dashboard header + rules table. */
  async snapshot() {
    const latestLedger = await this.latestLedger();
    const [accountUsdc, merchantUsdc, ownerXlm, agentXlm, rulesInfo] = await Promise.all([
      this.usdcBalance(this.cfg.accountId),
      this.usdcBalance(this.agent.merchantPublicKey()),
      this.xlmBalance(this.owner.ownerPublicKey),
      this.xlmBalance(this.agent.agentPublicKey),
      this.readRules(latestLedger),
    ]);
    return {
      at: new Date().toISOString(),
      network: 'stellar:testnet',
      rpcUrl: this.cfg.rpcUrl,
      horizonUrl: this.cfg.horizonUrl,
      latestLedger,
      accountId: this.cfg.accountId,
      usdcContract: this.cfg.usdcContract,
      balances: {
        accountUsdc: accountUsdc === null ? null : formatUsdc(accountUsdc),
        accountUsdcStroops: accountUsdc?.toString() ?? null,
        merchantUsdc: merchantUsdc === null ? null : formatUsdc(merchantUsdc),
        merchantUsdcStroops: merchantUsdc?.toString() ?? null,
        ownerXlm,
        agentXlm,
      },
      auth: this.authStatus(),
      mainRuleId: this.cfg.agentRuleId,
      x402RuleId: this.x402?.ruleId ?? null,
      rulesCount: rulesInfo.count,
      rulesProbeMax: rulesInfo.probeMax,
      rules: rulesInfo.rules,
      demo: this.demo
        ? {
            ruleId: this.demo.ruleId,
            signerPublicKey: this.demo.signerPublicKey,
            createdTx: this.demo.createdTx,
            revoked: this.demo.revoked,
            revokeTx: this.demo.revokeTx ?? null,
          }
        : null,
    };
  }

  /** Allowed (RPC transfer events) + denied (seed + JSONL log) history. */
  async history() {
    // getEvents scans are slow (~seconds); cache briefly. demoPay
    // invalidates so a just-settled/denied demo payment shows at once.
    if (this.historyCache && Date.now() - this.historyCache.atMs < 30_000) {
      return this.historyCache.value;
    }
    const latestLedger = await this.latestLedger();
    const startLedger = Number(
      this.env.REIN_HISTORY_START_LEDGER ?? Math.max(1, latestLedger - 15_000),
    );
    const topics = [
      [
        StellarSdk.xdr.ScVal.scvSymbol('transfer').toXDR('base64'),
        new StellarSdk.Address(this.cfg.accountId).toScVal().toXDR('base64'),
        '*',
        '*',
      ],
    ];
    const filters = [{ type: 'contract', contractIds: [this.cfg.usdcContract], topics }];
    // Chunked scan: one getEvents over ~20k ledgers intermittently hits
    // the RPC processing limit ([-32001], observed live 2026-12-11), so
    // scan in 4,000-ledger ranges and paginate inside each range.
    const events = [];
    for (let chunkStart = startLedger; chunkStart <= latestLedger; chunkStart += 4000) {
      const chunkEnd = Math.min(chunkStart + 3999, latestLedger);
      let cursor = null;
      for (let page = 0; page < 20; page += 1) {
        const req = cursor
          ? { cursor, filters, limit: 100 }
          : { startLedger: chunkStart, endLedger: chunkEnd, filters, limit: 100 };
        const res = await this.server.getEvents(req);
        const inChunk = res.events.filter((e) => e.ledger <= chunkEnd);
        events.push(...inChunk);
        if (!res.cursor || res.events.length === 0 || inChunk.length < res.events.length) break;
        if (res.events.length < 100) break;
        cursor = res.cursor;
      }
    }
    const allowed = events.map((e) =>
      allowedRow({
        txHash: e.txHash,
        ledger: e.ledger,
        ledgerClosedAt: e.ledgerClosedAt,
        from: StellarSdk.scValToNative(e.topic[1]),
        to: StellarSdk.scValToNative(e.topic[2]),
        asset: StellarSdk.scValToNative(e.topic[3]),
        assetContract: this.cfg.usdcContract,
        amountStroops: StellarSdk.scValToNative(e.value),
      }),
    );
    const log = readDenialLog(this.denialLogPath);
    const denied = [...SEEDED_DENIALS, ...log.entries].map(deniedRow);
    const rows = mergeHistory({ allowed, denied });
    const value = {
      at: new Date().toISOString(),
      latestLedger,
      historyStartLedger: startLedger,
      denialLogPath: this.denialLogPath,
      denialLogSkippedLines: log.skipped,
      summary: historySummary(rows),
      rows,
    };
    this.historyCache = { atMs: Date.now(), value };
    return value;
  }

  async requireRule(ruleId) {
    const latestLedger = await this.latestLedger();
    const rule = await this.readRule(Number(ruleId), latestLedger);
    if (!rule) throw Object.assign(new Error(`context rule ${ruleId} does not exist`), { status: 404 });
    return rule;
  }

  /** Owner sets the per-tx cap; verified by reading the policy back. */
  async setCap(ruleId, amountText) {
    const newCap = parseUsdcAmount(amountText);
    const before = await this.requireRule(ruleId);
    if (!before.reinPolicy) throw new Error(`rule ${ruleId} has no rein-policy (no per-tx cap to set)`);
    const { hash } = await this.owner.setPerTxCap({
      ruleId: before.id,
      policyId: before.reinPolicy.policyId,
      newCapStroops: newCap,
    });
    const after = await this.requireRule(ruleId);
    return {
      action: 'set-per-tx-cap',
      ruleId: before.id,
      txHash: hash,
      before: before.reinPolicy.perTxCap,
      after: after.reinPolicy.perTxCap,
      verified: after.reinPolicy.perTxCapStroops === newCap.toString(),
      rule: after,
    };
  }

  /** Owner sets the daily budget on every budget policy on the rule. */
  async setBudget(ruleId, amountText) {
    const newLimit = parseUsdcAmount(amountText);
    const before = await this.requireRule(ruleId);
    if (before.budgets.length === 0) throw new Error(`rule ${ruleId} has no budget policy`);
    const txHashes = [];
    for (const budget of before.budgets) {
      const { hash } = await this.owner.setSpendingLimit({
        ruleId: before.id,
        policyId: budget.policyId,
        newLimitStroops: newLimit,
      });
      txHashes.push({ policyId: budget.policyId, label: budget.label, txHash: hash });
    }
    const after = await this.requireRule(ruleId);
    return {
      action: 'set-daily-budget',
      ruleId: before.id,
      txHashes,
      before: before.effectiveBudget?.limit ?? null,
      after: after.effectiveBudget?.limit ?? null,
      verified: after.budgets.every((b) => b.limitStroops === newLimit.toString()),
      rule: after,
    };
  }

  async addMerchant(ruleId, merchant) {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(merchant)) {
      throw Object.assign(new Error(`invalid merchant G-address: ${merchant}`), { status: 400 });
    }
    const before = await this.requireRule(ruleId);
    if (!before.reinPolicy) throw new Error(`rule ${ruleId} has no rein-policy allowlist`);
    const { hash } = await this.owner.addMerchant({
      ruleId: before.id,
      policyId: before.reinPolicy.policyId,
      merchant,
    });
    const after = await this.requireRule(ruleId);
    return {
      action: 'add-merchant',
      ruleId: before.id,
      txHash: hash,
      merchant,
      before: before.reinPolicy.merchants,
      after: after.reinPolicy.merchants,
      verified: after.reinPolicy.merchants.includes(merchant),
      rule: after,
    };
  }

  async removeMerchant(ruleId, merchant, { confirmLock = false } = {}) {
    const before = await this.requireRule(ruleId);
    if (!before.reinPolicy) throw new Error(`rule ${ruleId} has no rein-policy allowlist`);
    if (before.reinPolicy.merchants.length <= 1 && before.reinPolicy.merchants.includes(merchant) && !confirmLock) {
      throw Object.assign(
        new Error(
          'removing the last merchant locks this rule (no payment can pass the allowlist) until another merchant is added; resend with confirmLock=true to proceed',
        ),
        { status: 409, code: 'LAST_MERCHANT_LOCK' },
      );
    }
    const { hash } = await this.owner.removeMerchant({
      ruleId: before.id,
      policyId: before.reinPolicy.policyId,
      merchant,
    });
    const after = await this.requireRule(ruleId);
    return {
      action: 'remove-merchant',
      ruleId: before.id,
      txHash: hash,
      merchant,
      before: before.reinPolicy.merchants,
      after: after.reinPolicy.merchants,
      verified: !after.reinPolicy.merchants.includes(merchant),
      rule: after,
    };
  }

  /**
   * Create the dedicated demo agent rule for the revoke flow: fresh
   * signer (secret in memory only), cap 0.5 USDC, budget 1 USDC,
   * allowlist = demo merchant. Main/x402 rules are never touched.
   */
  async createDemoRule() {
    if (this.demo && !this.demo.revoked) {
      throw Object.assign(new Error(`demo rule ${this.demo.ruleId} already active; revoke it first`), {
        status: 409,
      });
    }
    const signer = StellarSdk.Keypair.random();
    const fund = await fetch(
      `https://friendbot.stellar.org/?addr=${encodeURIComponent(signer.publicKey())}`,
    );
    if (!fund.ok) throw new Error(`Friendbot failed: ${fund.status}`);
    for (let i = 0; i < 30; i += 1) {
      const xlm = await this.xlmBalance(signer.publicKey()).catch(() => null);
      if (xlm !== null) break;
      await sleep(2000);
    }
    const useV2 = Boolean(this.x402);
    const owner = useV2
      ? new ReinOwner({ ...this.cfg, reinPolicyId: this.x402.reinPolicyId })
      : this.owner;
    const { ruleId, hash } = await owner.addAgentRule({
      signerPublicKey: signer.publicKey(),
      name: 'dashboard-demo',
      perTxCap: parseUsdcAmount('0.5'),
      merchants: [this.agent.merchantPublicKey()],
      dailyBudget: parseUsdcAmount('1'),
      periodLedgers: 17_280,
      attachSpendingLimit: !useV2,
    });
    this.demo = {
      ruleId,
      signerPublicKey: signer.publicKey(),
      signerSecret: signer.secret(),
      reinPolicyId: useV2 ? this.x402.reinPolicyId : this.cfg.reinPolicyId,
      createdTx: hash,
      revoked: false,
      revokeTx: null,
    };
    const rule = await this.requireRule(ruleId);
    return { action: 'create-demo-rule', ruleId, txHash: hash, signerPublicKey: signer.publicKey(), rule };
  }

  /** Pay the demo merchant under the demo rule (allowed before revoke,
   *  denied after — the denial is logged, with no tx hash). */
  async demoPay(amountText = '0.1') {
    if (!this.demo) throw Object.assign(new Error('no demo rule; create one first'), { status: 409 });
    this.historyCache = null;
    const demoAgent = new ReinAgent(
      {
        ...this.cfg,
        agentSecret: this.demo.signerSecret,
        agentRuleId: this.demo.ruleId,
        reinPolicyId: this.demo.reinPolicyId,
      },
      { onDenial: this.onDenial },
    );
    try {
      const result = await demoAgent.pay({
        to: this.agent.merchantPublicKey(),
        amount: amountText,
      });
      return {
        action: 'demo-pay',
        outcome: 'ALLOWED',
        ruleId: this.demo.ruleId,
        amount: formatUsdc(result.amountStroops),
        to: result.to,
        txHash: result.hash,
      };
    } catch (e) {
      if (e instanceof PaymentDeniedError) {
        return {
          action: 'demo-pay',
          outcome: 'DENIED',
          ruleId: this.demo.ruleId,
          amount: amountText,
          to: this.agent.merchantPublicKey(),
          txHash: null,
          kind: e.kind,
          reason: e.message,
        };
      }
      throw e;
    }
  }

  /**
   * Revoke the dedicated demo rule. Refuses the owner Default rule and
   * the configured main/x402 rules — the dashboard can never permanently
   * revoke the account's working agent rules.
   */
  async revokeDemoRule() {
    if (!this.demo) throw Object.assign(new Error('no demo rule; create one first'), { status: 409 });
    if (this.demo.revoked) throw Object.assign(new Error('demo rule already revoked'), { status: 409 });
    const protectedIds = [0, this.cfg.agentRuleId, this.x402?.ruleId].filter((v) => v !== undefined && v !== null);
    if (protectedIds.includes(this.demo.ruleId)) {
      throw new Error(`refusing to revoke protected rule ${this.demo.ruleId}`);
    }
    const before = await this.snapshot();
    const { hash } = await this.owner.removeAgentRule(this.demo.ruleId);
    this.demo.revoked = true;
    this.demo.revokeTx = hash;
    const after = await this.snapshot();
    return {
      action: 'revoke-demo-rule',
      ruleId: this.demo.ruleId,
      txHash: hash,
      before: {
        rulesCount: before.rulesCount,
        rulePresent: before.rules.some((r) => r.id === this.demo.ruleId),
      },
      after: {
        rulesCount: after.rulesCount,
        rulePresent: after.rules.some((r) => r.id === this.demo.ruleId),
        mainRulePresent: after.rules.some((r) => r.id === this.cfg.agentRuleId),
        x402RulePresent: this.x402 ? after.rules.some((r) => r.id === this.x402.ruleId) : null,
      },
      verified: !after.rules.some((r) => r.id === this.demo.ruleId),
    };
  }
}

export { errText, isErrorResult };
