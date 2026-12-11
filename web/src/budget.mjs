// Rolling-window budget math for the dashboard (Phase 5). Pure functions,
// unit-tested in web/test/budget.test.mjs.
//
// Semantics mirror the contracts exactly (rein-policy cleanup_old_entries
// and OZ spending_limit): the window at ledger L is (L - period, L] — an
// entry recorded at ledger E counts while E > L - period and is evicted
// once L >= E + period. Cleanup runs inside `enforce`, so the stored
// `cached_total_spent` can include entries that have already aged out;
// the dashboard therefore computes current-window spend from the history
// entries themselves and shows the cached total separately, labelled.

/**
 * Current-window spend from history entries.
 *
 * @param {Array<{amount: bigint|number|string, ledger_sequence: number}>} history
 * @param {number} latestLedger
 * @param {number} periodLedgers
 * @returns {{ spentStroops: bigint, inWindow: object[], nextExpiryLedger: number|null,
 *             nextExpiryAmountStroops: bigint|null }}
 *   nextExpiryLedger is the first ledger at which the oldest in-window
 *   entry leaves the window (headroom returns), or null when empty.
 */
export function currentWindowSpend(history, latestLedger, periodLedgers) {
  const cutoff = latestLedger - periodLedgers;
  const inWindow = (history ?? []).filter((e) => Number(e.ledger_sequence) > cutoff);
  let spent = 0n;
  for (const e of inWindow) spent += BigInt(e.amount);
  const oldest = inWindow.length
    ? inWindow.reduce((a, b) => (Number(a.ledger_sequence) <= Number(b.ledger_sequence) ? a : b))
    : null;
  return {
    spentStroops: spent,
    inWindow,
    nextExpiryLedger: oldest ? Number(oldest.ledger_sequence) + periodLedgers : null,
    nextExpiryAmountStroops: oldest ? BigInt(oldest.amount) : null,
  };
}

/**
 * Normalize one budget policy's stored data into dashboard numbers.
 *
 * @param {object} data - get_policy_data (rein v2) or
 *   get_spending_limit_data (native) result; both carry spending_limit,
 *   period_ledgers, spending_history, cached_total_spent
 * @param {number} latestLedger
 */
export function budgetView(data, latestLedger) {
  const limit = BigInt(data.spending_limit);
  const period = Number(data.period_ledgers);
  const cached = BigInt(data.cached_total_spent);
  const { spentStroops, nextExpiryLedger, nextExpiryAmountStroops } = currentWindowSpend(
    data.spending_history ?? [],
    latestLedger,
    period,
  );
  const remaining = limit > spentStroops ? limit - spentStroops : 0n;
  return {
    limitStroops: limit,
    periodLedgers: period,
    spentStroops,
    remainingStroops: remaining,
    cachedTotalSpentStroops: cached,
    // True when the stored cached total still counts aged-out entries
    // (cleanup only runs on the next enforce). Displayed, not hidden.
    cachedIncludesAgedOut: cached !== spentStroops,
    nextExpiryLedger,
    nextExpiryAmountStroops,
    exhausted: remaining === 0n,
  };
}

/**
 * Effective budget across every budget policy attached to a rule. A rule
 * can carry two (native + rein v2 on fresh deployments); a payment must
 * pass both, so effective remaining is the minimum. Returns null when
 * the rule has no budget policy.
 *
 * @param {Array<object>} views - budgetView() results
 */
export function effectiveBudget(views) {
  if (!views || views.length === 0) return null;
  let remaining = null;
  let limit = null;
  let spent = null;
  for (const v of views) {
    if (remaining === null || v.remainingStroops < remaining) remaining = v.remainingStroops;
    if (limit === null || v.limitStroops < limit) limit = v.limitStroops;
    if (spent === null || v.spentStroops > spent) spent = v.spentStroops;
  }
  return { limitStroops: limit, spentStroops: spent, remainingStroops: remaining, exhausted: remaining === 0n };
}
