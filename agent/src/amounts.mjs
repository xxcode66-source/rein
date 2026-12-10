// Amount parsing/formatting for testnet USDC (7 decimals).
// All money in this repo is integer stroops (BigInt); decimal strings are
// only a user-facing representation. Parsing is strict: anything that is
// not a plain non-negative decimal with at most 7 fractional digits is
// rejected, so a typo can never become a different amount.

export const USDC_DECIMALS = 7;

/**
 * Parse a decimal USDC amount ("0.5", "1", "1.0000001") into stroops.
 *
 * @param {string|number|bigint} value
 * @param {number} [decimals=7]
 * @returns {bigint} stroops
 * @throws {Error} on empty, non-numeric, negative, zero, or too-precise input
 */
export function parseUsdcAmount(value, decimals = USDC_DECIMALS) {
  if (typeof value === 'bigint') {
    if (value <= 0n) throw new Error(`amount must be > 0, got ${value}`);
    return value;
  }
  const text = String(value ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`invalid amount ${JSON.stringify(String(value))}: expected a non-negative decimal like "0.5"`);
  }
  const [whole, frac = ''] = text.split('.');
  if (frac.length > decimals) {
    throw new Error(
      `invalid amount ${JSON.stringify(String(value))}: more than ${decimals} decimal places (USDC has ${decimals})`,
    );
  }
  const stroops = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
  if (stroops <= 0n) throw new Error(`amount must be > 0, got ${JSON.stringify(String(value))}`);
  return stroops;
}

/**
 * Format integer stroops as a decimal USDC string ("0.5", "10").
 *
 * @param {bigint|number} stroops
 * @param {number} [decimals=7]
 * @returns {string}
 */
export function formatUsdc(stroops, decimals = USDC_DECIMALS) {
  const n = BigInt(stroops);
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${frac ? `.${frac}` : ''}`;
}
