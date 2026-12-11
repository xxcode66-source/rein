// Public entry point for the REIN agent client (Phase 2).
//
//   import { ReinAgent, ReinOwner, parseUsdcAmount, formatUsdc } from './index.mjs';
//
// Testnet only.
export { ReinAgent, PaymentDeniedError } from './client.mjs';
export { ReinOwner } from './owner.mjs';
export { loadConfig, redactConfig, DEFAULTS } from './config.mjs';
export { parseUsdcAmount, formatUsdc, USDC_DECIMALS } from './amounts.mjs';
export { classifyDenial, isPolicyDenial, DenialKind } from './errors.mjs';
export { appendDenialLog, readDenialLog, normalizeDenialEntry, denialLogger } from './history.mjs';
export { submitAsSmartAccountOwner } from './auth.mjs';
export {
  stripEnvelopeSignatures,
  buildX402Payment,
  fetchWithX402,
  verifyPayment,
  settlePayment,
  pickStellarRequirements,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from './x402.mjs';
