// REIN x402 client (Phase 3).
//
// Pays an x402 (402 Payment Required) endpoint from the REIN smart
// account. This is NOT the stock @x402/stellar client: that client builds
// the payment transaction with AssembledTransaction.build() and signs auth
// entries for a classic account. A REIN smart account needs the OZ
// AuthPayload + delegated-auth-entry flow (scripts/smart-account-auth.mjs),
// so this module builds the payment with that flow and speaks the x402 v2
// HTTP protocol around it:
//
//   1. GET the protected URL -> 402 with a base64-JSON PAYMENT-REQUIRED
//      header ({ x402Version: 2, accepts: [requirements...] }).
//   2. Build the payment transaction under the agent's context rule
//      (assembleSmartAccountTx, auth-entry expiration latestLedger + 12 —
//      the facilitator tolerates ~latest + 12, NOT + 100; see the Phase 3
//      probe notes in docs/PHASE3.md) and STRIP the envelope signatures:
//      the facilitator rebuilds the transaction with itself as source at
//      settle time, and rejects any payload carrying envelope signatures
//      (invalid_exact_stellar_payload_has_envelope_signatures — proven by
//      the 2026-12-10 probe against OZ Channels).
//   3. Send the payment payload in the base64-JSON PAYMENT-SIGNATURE
//      header. The merchant's resource server verifies it with the
//      facilitator and settles it, then serves the resource.
//
// The client never enforces limits itself — the contracts enforce the
// per-tx cap, merchant allowlist, asset allowlist and daily budget at
// payment time. A payment that violates a limit fails at the
// facilitator's /verify (no transaction hash) and is reported as a
// denial, exactly as in Phase 2.
//
// Testnet only. The agent secret comes from loadConfig() and is never
// logged.

import * as StellarSdk from '@stellar/stellar-sdk';
import { assembleSmartAccountTx } from './auth.mjs';

export const X402_VERSION = 2;
export const STELLAR_TESTNET_NETWORK = 'stellar:testnet';
export const X402_SCHEME_EXACT = 'exact';

/** Base64-encode a UTF-8 string (matches @x402/core safeBase64Encode). */
export function base64EncodeUtf8(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** Base64-decode to a UTF-8 string. Throws on invalid base64. */
export function base64DecodeUtf8(b64) {
  return Buffer.from(b64, 'base64').toString('utf8');
}

/**
 * Strip the envelope signatures from a signed transaction and return the
 * base64 XDR of the unsigned envelope. The auth entries (which carry the
 * smart-account authorization) are untouched.
 *
 * Why: an x402 facilitator rebuilds the settlement transaction with
 * itself as source, so the payload transaction must have signed auth
 * entries but NO envelope signatures. Proven 2026-12-10: OZ Channels
 * /verify rejects a signed envelope with
 * invalid_exact_stellar_payload_has_envelope_signatures, and accepts the
 * stripped form (it then fails on the policy-event check instead — see
 * docs/PHASE3.md).
 *
 * @param {StellarSdk.Transaction} tx - signed, assembled transaction
 * @returns {string} base64 XDR of the envelope with zero signatures
 */
export function stripEnvelopeSignatures(tx) {
  const envelope = StellarSdk.xdr.TransactionEnvelope.fromXDR(tx.toXdr(), 'base64');
  if (envelope.type === 'envelopeTypeTx') {
    envelope.v1.signatures = [];
  } else if (envelope.type === 'envelopeTypeTxFeeBump') {
    envelope.feeBump.signatures = [];
  } else {
    throw new Error(`stripEnvelopeSignatures: unexpected envelope type ${envelope.type}`);
  }
  return envelope.toXDR('base64');
}

/**
 * Pick the x402 v2 payment requirements for Stellar testnet / exact
 * scheme out of a decoded PAYMENT-REQUIRED body.
 *
 * @param {object} paymentRequired - { x402Version: 2, accepts: [...] }
 * @returns {object} the matching PaymentRequirements
 * @throws {Error} when no Stellar testnet exact requirement is offered
 */
export function pickStellarRequirements(paymentRequired) {
  if (!paymentRequired || typeof paymentRequired !== 'object') {
    throw new Error('pickStellarRequirements: payment-required body is not an object');
  }
  if (paymentRequired.x402Version !== X402_VERSION) {
    throw new Error(
      `pickStellarRequirements: unsupported x402Version ${paymentRequired.x402Version} (expected 2)`,
    );
  }
  const accepts = paymentRequired.accepts;
  if (!Array.isArray(accepts) || accepts.length === 0) {
    throw new Error('pickStellarRequirements: no accepts offered');
  }
  const match = accepts.find(
    (a) => a && a.scheme === X402_SCHEME_EXACT && a.network === STELLAR_TESTNET_NETWORK,
  );
  if (!match) {
    throw new Error(
      `pickStellarRequirements: no exact/${STELLAR_TESTNET_NETWORK} requirement offered (got: ${accepts
        .map((a) => `${a?.scheme}/${a?.network}`)
        .join(', ')})`,
    );
  }
  return match;
}

/** Decode a PAYMENT-REQUIRED header value (base64 JSON) and pick Stellar. */
export function decodePaymentRequiredHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new Error('decodePaymentRequiredHeader: missing PAYMENT-REQUIRED header');
  }
  let parsed;
  try {
    parsed = JSON.parse(base64DecodeUtf8(headerValue.trim()));
  } catch (e) {
    throw new Error(`decodePaymentRequiredHeader: header is not base64 JSON: ${String(e).slice(0, 200)}`);
  }
  return pickStellarRequirements(parsed);
}

/** Encode a payment payload for the PAYMENT-SIGNATURE header (base64 JSON). */
export function encodePaymentSignatureHeader(paymentPayload) {
  return base64EncodeUtf8(JSON.stringify(paymentPayload));
}

/**
 * Decode a PAYMENT-RESPONSE header value. Per the x402 spec it is base64
 * JSON ({ transaction, network, payer, ... }); accept raw JSON too.
 * Returns the parsed object, or null when the header is absent/unusable.
 */
export function decodePaymentResponseHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  try {
    return JSON.parse(base64DecodeUtf8(trimmed));
  } catch {
    /* not base64 JSON — try raw JSON */
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Build an x402 v2 payment payload from the REIN smart account.
 *
 * @param {ReinAgent} agent - Phase 2 agent client (has buildTransfer, server, agent keypair, cfg)
 * @param {object} opts
 * @param {string} opts.to - recipient G-address (must match requirements.payTo)
 * @param {bigint} opts.amountStroops - amount in the token's smallest units
 * @param {number} [opts.ruleId] - context rule to authorize under (default: agent.cfg.agentRuleId)
 * @param {object} [opts.requirements] - the merchant's PaymentRequirements to accept (default: built from to/amount)
 * @param {number} [opts.maxTimeoutSeconds] - requirements maxTimeoutSeconds (default 60)
 * @param {Function} [opts.log] - log sink
 * @returns {Promise<{ paymentPayload: object, paymentRequirements: object, minResourceFee: string }>}
 */
export async function buildX402Payment(
  agent,
  { to, amountStroops, ruleId, requirements, maxTimeoutSeconds = 60, log = () => {} } = {},
) {
  if (!agent || typeof agent.buildTransfer !== 'function') {
    throw new Error('buildX402Payment: agent must be a ReinAgent with buildTransfer()');
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(to)) {
    throw new Error(`buildX402Payment: invalid recipient address: ${to}`);
  }
  const amount = BigInt(amountStroops);
  if (amount <= 0n) throw new Error(`buildX402Payment: amount must be > 0, got ${amount}`);

  const paymentRequirements = requirements ?? {
    scheme: X402_SCHEME_EXACT,
    network: STELLAR_TESTNET_NETWORK,
    amount: amount.toString(),
    asset: agent.cfg.usdcContract,
    payTo: to,
    maxTimeoutSeconds,
    extra: { areFeesSponsored: true },
  };
  if (paymentRequirements.payTo !== to) {
    throw new Error(
      `buildX402Payment: requirements payTo ${paymentRequirements.payTo} != recipient ${to}`,
    );
  }
  if (BigInt(paymentRequirements.amount) !== amount) {
    throw new Error(
      `buildX402Payment: requirements amount ${paymentRequirements.amount} != ${amount} stroops`,
    );
  }

  const assembled = await agent.buildTransfer({
    assetContract: paymentRequirements.asset,
    to,
    amountStroops: amount,
  });
  // Auth-entry expiration latestLedger + 12: the facilitator tolerates
  // ~latest + maxTimeoutSeconds/5s ledgers, NOT + 100.
  const { tx, simulation } = await assembleSmartAccountTx({
    server: agent.server,
    networkPassphrase: agent.cfg.networkPassphrase,
    signerKeypair: agent.agent,
    accountId: agent.cfg.accountId,
    assembled,
    contextRuleIds: [ruleId ?? agent.cfg.agentRuleId],
    expirationLedgerOffset: 12,
    log,
  });
  const unsignedTxXdr = stripEnvelopeSignatures(tx);
  const paymentPayload = {
    x402Version: X402_VERSION,
    accepted: paymentRequirements,
    payload: { transaction: unsignedTxXdr },
  };
  return { paymentPayload, paymentRequirements, minResourceFee: simulation.minResourceFee };
}

/**
 * POST a JSON body to a facilitator endpoint and return the parsed result.
 * Throws on network failure; returns { status, json } on HTTP responses
 * (including 4xx/5xx — the facilitator answers denials with HTTP 200 and
 * an isValid:false body, but a 4xx is still evidence, not a crash).
 */
export async function facilitatorPost(url, body, { apiKey } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* keep raw text */
  }
  return { status: res.status, json, text: json ? undefined : text.slice(0, 2000) };
}

/** Call a facilitator's /verify for a payment payload. */
export async function verifyPayment(facilitatorUrl, paymentPayload, paymentRequirements, opts = {}) {
  const body = { x402Version: X402_VERSION, paymentPayload, paymentRequirements };
  return facilitatorPost(`${facilitatorUrl.replace(/\/$/, '')}/verify`, body, opts);
}

/** Call a facilitator's /settle for a payment payload. */
export async function settlePayment(facilitatorUrl, paymentPayload, paymentRequirements, opts = {}) {
  const body = { x402Version: X402_VERSION, paymentPayload, paymentRequirements };
  return facilitatorPost(`${facilitatorUrl.replace(/\/$/, '')}/settle`, body, opts);
}

/**
 * fetchWithX402 — the wrapFetch-style x402 client flow for the REIN agent.
 *
 *   const res = await fetchWithX402('http://localhost:3000/api/premium', { agent, facilitatorUrl });
 *
 * 1. GET the URL. If it is not a 402, the response is returned as-is.
 * 2. On 402, decode PAYMENT-REQUIRED, build the smart-account payment,
 *    and re-request with the PAYMENT-SIGNATURE header. The merchant's
 *    resource server verifies the payload with its facilitator and
 *    settles it, then serves the resource.
 * 3. If the merchant still answers 402 (payment rejected at /verify —
 *    e.g. over the per-tx cap or to an unlisted merchant), the result is
 *    returned as a denial: { ok: false, stage: 'denied', ... } with the
 *    exact denial body and NO transaction hash. A denial is evidence,
 *    not an exception.
 *
 * @param {string} url - protected resource URL
 * @param {object} opts
 * @param {ReinAgent} opts.agent - Phase 2 agent client
 * @param {string} opts.facilitatorUrl - facilitator base URL (only used
 *   for the direct probe helpers; the merchant settles via its own
 *   facilitator — kept here for API symmetry and logging)
 * @param {number} [opts.ruleId] - context rule to pay under
 * @param {Function} [opts.fetchFn] - fetch implementation (default global fetch)
 * @param {Function} [opts.log] - log sink
 * @param {Function} [opts.onDenial] - denial-history sink (Phase 5; denied
 *   x402 attempts have no tx hash, so this log is their only record)
 * @returns {Promise<object>} { ok, status, body, ... } — see above
 */
export async function fetchWithX402(
  url,
  { agent, facilitatorUrl, ruleId, fetchFn = fetch, log = () => {}, onDenial = null } = {},
) {
  if (!agent) throw new Error('fetchWithX402: agent is required');
  const first = await fetchFn(url);
  if (first.status !== 402) {
    const body = await first.text();
    return { ok: first.ok, status: first.status, body, paid: false };
  }
  const header = first.headers.get('PAYMENT-REQUIRED') ?? first.headers.get('payment-required');
  let body402 = null;
  try {
    body402 = await first.clone().text();
  } catch {
    /* body may already be consumed; header is the source of truth */
  }
  let requirements;
  try {
    requirements = decodePaymentRequiredHeader(header);
  } catch (e) {
    return {
      ok: false,
      stage: 'no-requirements',
      status: 402,
      body: body402,
      error: String(e.message ?? e).slice(0, 500),
    };
  }
  log(`x402: ${requirements.network} ${requirements.amount} stroops to ${requirements.payTo} (facilitator: ${facilitatorUrl ?? 'merchant-side'})`);
  let built;
  try {
    built = await buildX402Payment(agent, {
      to: requirements.payTo,
      amountStroops: BigInt(requirements.amount),
      ruleId,
      requirements,
      maxTimeoutSeconds: requirements.maxTimeoutSeconds ?? 60,
      log,
    });
  } catch (e) {
    onDenial?.({
      source: 'x402-client',
      stage: 'build-failed',
      ruleId: ruleId ?? agent.cfg.agentRuleId,
      amountStroops: BigInt(requirements.amount),
      to: requirements.payTo,
      merchant: requirements.payTo,
      assetContract: requirements.asset,
      kind: 'POLICY_DENIED',
      reason: String(e?.message ?? e).slice(0, 1000),
    });
    return {
      ok: false,
      stage: 'build-failed',
      status: 402,
      requirements,
      error: String(e?.message ?? e).slice(0, 1000),
    };
  }
  const signature = encodePaymentSignatureHeader(built.paymentPayload);
  const paid = await fetchFn(url, { headers: { 'PAYMENT-SIGNATURE': signature, 'X-PAYMENT': signature } });
  const paidBody = await paid.text();
  if (paid.status === 402) {
    onDenial?.({
      source: 'x402-client',
      stage: 'denied',
      ruleId: ruleId ?? agent.cfg.agentRuleId,
      amountStroops: BigInt(requirements.amount),
      to: requirements.payTo,
      merchant: requirements.payTo,
      assetContract: requirements.asset,
      kind: 'POLICY_DENIED',
      reason: 'merchant returned 402 after PAYMENT-SIGNATURE (facilitator verify rejected the payment)',
    });
    return {
      ok: false,
      stage: 'denied',
      status: 402,
      requirements,
      body: paidBody.slice(0, 2000),
      minResourceFee: built.minResourceFee,
    };
  }
  let paymentResponse = decodePaymentResponseHeader(
    paid.headers.get('PAYMENT-RESPONSE') ?? paid.headers.get('payment-response'),
  );
  return {
    ok: paid.ok,
    status: paid.status,
    body: paidBody,
    paid: true,
    paymentResponse,
    minResourceFee: built.minResourceFee,
  };
}
