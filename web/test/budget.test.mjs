import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentWindowSpend, budgetView, effectiveBudget } from '../src/budget.mjs';

const entry = (amount, ledger_sequence) => ({ amount: BigInt(amount), ledger_sequence });

test('currentWindowSpend: window is (latest-period, latest]', () => {
  const history = [entry(5_000_000, 100), entry(10_000_000, 200), entry(10_000_000, 300)];
  // latest 300, period 200: cutoff 100, entry at exactly 100 is evicted.
  const view = currentWindowSpend(history, 300, 200);
  assert.equal(view.spentStroops, 20_000_000n);
  assert.equal(view.inWindow.length, 2);
  // Oldest in-window entry (200) leaves when latest reaches 200+200=400.
  assert.equal(view.nextExpiryLedger, 400);
  assert.equal(view.nextExpiryAmountStroops, 10_000_000n);
});

test('currentWindowSpend: empty / fully aged-out history', () => {
  assert.equal(currentWindowSpend([], 1000, 17280).spentStroops, 0n);
  const aged = currentWindowSpend([entry(10_000_000, 100)], 100 + 17280, 17280);
  assert.equal(aged.spentStroops, 0n);
  assert.equal(aged.nextExpiryLedger, null);
});

test('budgetView: remaining, exhausted, cached aged-out flag', () => {
  const data = {
    spending_limit: 100_000_000n,
    period_ledgers: 17280,
    cached_total_spent: 100_000_000n,
    spending_history: [entry(50_000_000, 1000), entry(50_000_000, 2000)],
  };
  const live = budgetView(data, 3000);
  assert.equal(live.spentStroops, 100_000_000n);
  assert.equal(live.remainingStroops, 0n);
  assert.equal(live.exhausted, true);
  assert.equal(live.cachedIncludesAgedOut, false);

  // After the window rolls past both entries the cached total still says
  // 10 USDC (cleanup runs on next enforce) but current spend is 0.
  const rolled = budgetView(data, 2000 + 17280);
  assert.equal(rolled.spentStroops, 0n);
  assert.equal(rolled.remainingStroops, 100_000_000n);
  assert.equal(rolled.cachedTotalSpentStroops, 100_000_000n);
  assert.equal(rolled.cachedIncludesAgedOut, true);
});

test('budgetView: spend above a lowered limit clamps remaining at 0', () => {
  const view = budgetView(
    {
      spending_limit: 10_000_000n,
      period_ledgers: 17280,
      cached_total_spent: 30_000_000n,
      spending_history: [entry(30_000_000, 500)],
    },
    600,
  );
  assert.equal(view.remainingStroops, 0n);
  assert.equal(view.exhausted, true);
});

test('effectiveBudget: minimum remaining across attached budget policies', () => {
  const a = budgetView(
    { spending_limit: 100_000_000n, period_ledgers: 17280, cached_total_spent: 30_000_000n, spending_history: [entry(30_000_000, 500)] },
    600,
  );
  const b = budgetView(
    { spending_limit: 100_000_000n, period_ledgers: 17280, cached_total_spent: 90_000_000n, spending_history: [entry(90_000_000, 500)] },
    600,
  );
  const eff = effectiveBudget([a, b]);
  assert.equal(eff.remainingStroops, 10_000_000n);
  assert.equal(eff.spentStroops, 90_000_000n);
  assert.equal(effectiveBudget([]), null);
});
