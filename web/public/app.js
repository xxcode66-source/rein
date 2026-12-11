// REIN dashboard frontend (Phase 5). All data comes from the local
// server's live testnet reads; this file invents nothing. Management
// actions POST to the server, which signs with the demo-only owner key
// and verifies each change by reading policy data back on-chain.

const $ = (id) => document.getElementById(id);
let historyRows = [];
let historyFilter = 'ALL';

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
function short(addr) {
  if (!addr) return '—';
  return addr.length > 18 ? `${addr.slice(0, 10)}…${addr.slice(-6)}` : addr;
}
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'x-rein-dashboard': '1', ...(options.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `${path} failed: ${res.status}`);
  return body;
}
function showError(error) {
  const el = $('global-error');
  el.hidden = !error;
  el.textContent = error ? String(error.message ?? error) : '';
}
async function busy(button, fn) {
  const buttons = document.querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  try {
    showError(null);
    return await fn();
  } catch (e) {
    showError(e);
    throw e;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

function ruleCard(rule) {
  const budget = rule.effectiveBudget;
  const spentPct = budget && Number(budget.limit) > 0
    ? Math.min(100, (Number(budget.spent) / Number(budget.limit)) * 100)
    : 0;
  const badges = [
    rule.isMainRule ? '<span class="badge main">main agent rule</span>' : '',
    rule.isX402Rule ? '<span class="badge main">x402 rule</span>' : '',
    rule.isDemoRule ? '<span class="badge">dashboard demo</span>' : '',
    budget?.exhausted ? '<span class="badge exhausted">budget exhausted</span>' : '',
  ].join(' ');
  const budgetDetails = rule.budgets.map((b) => `
    <p class="small">${esc(b.label)} · limit ${esc(b.limit)} USDC / ${esc(b.periodLedgers)} ledgers ·
    spent ${esc(b.spent)} · remaining ${esc(b.remaining)} ·
    stored cached total ${esc(b.cachedTotalSpent)}${b.cachedIncludesAgedOut ? ' (includes aged-out entries; cleanup runs on next payment)' : ''}${b.nextExpiryLedger ? ` · next headroom at ledger ${esc(b.nextExpiryLedger)} (+${esc(b.nextExpiryAmount)} USDC)` : ''}</p>`).join('');
  const merchants = rule.reinPolicy
    ? `<ul class="merchants">${rule.reinPolicy.merchants.map((m) => `
        <li><span class="mono" title="${esc(m)}">${esc(short(m))}</span>
        <button type="button" data-remove-merchant="${esc(m)}" data-rule="${rule.id}">Remove</button></li>`).join('') || '<li class="small">Allowlist empty — rule locked until a merchant is added.</li>'}</ul>`
    : '';
  const controls = rule.reinPolicy ? `
    <div class="row">
      <input id="cap-${rule.id}" type="text" inputmode="decimal" placeholder="New cap (USDC)" aria-label="New per-transaction cap for rule ${rule.id}">
      <button type="button" data-set-cap="${rule.id}">Set cap</button>
      <input id="budget-${rule.id}" type="text" inputmode="decimal" placeholder="New budget (USDC)" aria-label="New daily budget for rule ${rule.id}">
      <button type="button" data-set-budget="${rule.id}">Set budget</button>
    </div>
    <div class="row">
      <input id="merchant-${rule.id}" type="text" placeholder="Merchant G-address" size="34" aria-label="Merchant to add for rule ${rule.id}">
      <button type="button" data-add-merchant="${rule.id}">Add merchant</button>
    </div>
    <pre class="output" id="rule-output-${rule.id}" hidden></pre>` : '';

  return `<article class="rule">
    <div class="rule-head"><h3>Rule ${rule.id} · ${esc(rule.name)}</h3><div>${badges}</div></div>
    <p class="small">${esc(rule.contextType)}${rule.token ? ` · token <span class="mono" title="${esc(rule.token)}">${esc(short(rule.token))}</span>` : ''}
    · signers ${rule.signers.map((s) => `${esc(s.type)} <span class="mono" title="${esc(s.value)}">${esc(short(s.value))}</span>`).join(', ') || 'none'}
    · policies ${rule.policies.map((p) => esc(p.label)).join(', ') || 'none'}</p>
    ${rule.reinPolicy || budget ? `<div class="kv">
      <div><label>Per-tx cap</label><strong>${rule.reinPolicy ? `${esc(rule.reinPolicy.perTxCap)} USDC` : '—'}</strong></div>
      <div><label>Daily budget</label><strong>${budget ? `${esc(budget.limit)} USDC` : '—'}</strong></div>
      <div><label>Spent (window)</label><strong>${budget ? `${esc(budget.spent)} USDC` : '—'}</strong></div>
      <div><label>Remaining</label><strong>${budget ? `${esc(budget.remaining)} USDC` : '—'}</strong></div>
    </div>
    <div class="bar ${budget?.exhausted ? 'exhausted' : ''}"><div style="width:${spentPct}%"></div></div>
    ${budgetDetails}` : '<p class="small">Owner Default rule — management only, no spending policy.</p>'}
    ${merchants}
    ${controls}
  </article>`;
}

function renderHistory() {
  const rows = historyRows.filter((r) => historyFilter === 'ALL' || r.outcome === historyFilter);
  $('history-body').innerHTML = rows.map((r) => `<tr>
    <td class="mono">${esc(r.at)}</td>
    <td class="outcome-${r.outcome.toLowerCase()}">${esc(r.outcome)}</td>
    <td>${r.amount === null ? '—' : `${esc(r.amount)} USDC`}</td>
    <td class="mono" title="${esc(r.merchant ?? '')}">${esc(short(r.merchant))}</td>
    <td>${r.ruleId === null ? '—' : esc(r.ruleId)}</td>
    <td>${esc(r.source)}</td>
    <td>${r.txHash
      ? `<a class="mono" target="_blank" rel="noreferrer" href="https://horizon-testnet.stellar.org/transactions/${esc(r.txHash)}">${esc(short(r.txHash))}</a><br><span class="small">ledger ${esc(r.ledger)}</span>`
      : `<span class="small">${esc(r.reason)}</span>`}</td>
  </tr>`).join('') || '<tr><td colspan="7">No rows for this filter.</td></tr>';
}

async function load() {
  const [status, history] = await Promise.all([api('/api/status'), api('/api/history')]);
  $('account-id').textContent = status.accountId;
  $('account-id').title = status.accountId;
  $('account-usdc').textContent = status.balances.accountUsdc === null ? '—' : `${status.balances.accountUsdc} USDC`;
  $('merchant-usdc').textContent = status.balances.merchantUsdc === null ? '—' : `${status.balances.merchantUsdc} USDC`;
  $('ledger').textContent = status.latestLedger;
  $('rules-count').textContent = status.rulesCount;
  $('history-summary').textContent = `${history.summary.allowed} allowed · ${history.summary.denied} denied`;
  $('auth-notice').textContent = `${status.auth.label} Owner ${short(status.auth.ownerPublicKey)} · agent ${short(status.auth.agentPublicKey)} · merchant ${short(status.auth.merchantPublicKey)}`;
  $('rules').innerHTML = status.rules.map(ruleCard).join('');
  historyRows = history.rows;
  renderHistory();
  wireRuleControls();
}

function ruleOutput(ruleId, value) {
  const el = $(`rule-output-${ruleId}`);
  if (!el) return;
  el.hidden = false;
  el.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function wireRuleControls() {
  document.querySelectorAll('[data-set-cap]').forEach((button) => {
    button.onclick = () => busy(button, async () => {
      const ruleId = button.dataset.setCap;
      const result = await api(`/api/rules/${ruleId}/cap`, {
        method: 'POST', body: JSON.stringify({ amount: $(`cap-${ruleId}`).value }),
      });
      ruleOutput(ruleId, result);
      await load();
      ruleOutput(ruleId, result);
    }).catch(() => {});
  });
  document.querySelectorAll('[data-set-budget]').forEach((button) => {
    button.onclick = () => busy(button, async () => {
      const ruleId = button.dataset.setBudget;
      const result = await api(`/api/rules/${ruleId}/budget`, {
        method: 'POST', body: JSON.stringify({ amount: $(`budget-${ruleId}`).value }),
      });
      await load();
      ruleOutput(ruleId, result);
    }).catch(() => {});
  });
  document.querySelectorAll('[data-add-merchant]').forEach((button) => {
    button.onclick = () => busy(button, async () => {
      const ruleId = button.dataset.addMerchant;
      const result = await api(`/api/rules/${ruleId}/merchants`, {
        method: 'POST', body: JSON.stringify({ merchant: $(`merchant-${ruleId}`).value.trim() }),
      });
      await load();
      ruleOutput(ruleId, result);
    }).catch(() => {});
  });
  document.querySelectorAll('[data-remove-merchant]').forEach((button) => {
    button.onclick = () => busy(button, async () => {
      const ruleId = button.dataset.rule;
      const merchant = button.dataset.removeMerchant;
      try {
        const result = await api(`/api/rules/${ruleId}/merchants`, {
          method: 'DELETE', body: JSON.stringify({ merchant }),
        });
        await load();
        ruleOutput(ruleId, result);
      } catch (e) {
        if (!String(e.message).includes('locks this rule')) throw e;
        if (!window.confirm(`${e.message}\n\nRemove it anyway?`)) return;
        const result = await api(`/api/rules/${ruleId}/merchants`, {
          method: 'DELETE', body: JSON.stringify({ merchant, confirmLock: true }),
        });
        await load();
        ruleOutput(ruleId, result);
      }
    }).catch(() => {});
  });
}

document.querySelectorAll('[data-filter]').forEach((button) => {
  button.onclick = () => {
    historyFilter = button.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b === button));
    renderHistory();
  };
});
$('refresh').onclick = (event) => busy(event.currentTarget, load).catch(() => {});

function demoLog(label, value) {
  $('demo-output').textContent = `${label}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`;
}
$('demo-create').onclick = (e) => busy(e.currentTarget, async () => {
  demoLog('Demo rule created:', await api('/api/demo/rule', { method: 'POST', body: '{}' }));
  await load();
}).catch((err) => demoLog('Create failed:', err.message));
$('demo-pay').onclick = (e) => busy(e.currentTarget, async () => {
  demoLog('Demo payment:', await api('/api/demo/pay', { method: 'POST', body: JSON.stringify({ amount: '0.1' }) }));
  await load();
}).catch((err) => demoLog('Pay failed:', err.message));
$('demo-revoke').onclick = (e) => busy(e.currentTarget, async () => {
  demoLog('Demo rule revoked:', await api('/api/demo/revoke', { method: 'POST', body: '{}' }));
  await load();
}).catch((err) => demoLog('Revoke failed:', err.message));
$('demo-pay-after').onclick = (e) => busy(e.currentTarget, async () => {
  demoLog('Payment after revoke (must be DENIED, no tx hash):', await api('/api/demo/pay', { method: 'POST', body: JSON.stringify({ amount: '0.1' }) }));
  await load();
}).catch((err) => demoLog('Pay-after-revoke failed:', err.message));

function passkeyLog(label, value) {
  $('passkey-output').textContent = `${label}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`;
}
if (window.ReinPasskey) {
  $('passkey-support').textContent = `WebAuthn support: ${JSON.stringify(window.ReinPasskey.webauthnSupport())}`;
} else {
  $('passkey-support').textContent = 'Passkey bundle failed to load (run npm run dashboard so it builds first).';
}
$('passkey-create').onclick = (e) => busy(e.currentTarget, async () => {
  passkeyLog('Passkey wallet created:', await window.ReinPasskey.createPasskeyWallet($('passkey-name').value));
}).catch((err) => passkeyLog('Passkey create failed (not faked):', err.message));
$('passkey-connect').onclick = (e) => busy(e.currentTarget, async () => {
  passkeyLog('Passkey wallet connected:', await window.ReinPasskey.connectPasskeyWallet());
}).catch((err) => passkeyLog('Passkey connect failed (not faked):', err.message));
$('passkey-disconnect').onclick = (e) => busy(e.currentTarget, async () => {
  await window.ReinPasskey.disconnectPasskeyWallet();
  passkeyLog('Disconnected.', '');
}).catch((err) => passkeyLog('Disconnect failed:', err.message));

load().catch(showError);
