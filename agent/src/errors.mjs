// Denial classification for agent payments (Phase 2).
//
// Honest limitation, read first: when a payment is denied, the Soroban
// runtime aborts the authorization inside the smart account's
// `__check_auth` and the RPC reports the generic
// `HostError: Error(Auth, InvalidAction)` — the simulation error text
// does NOT say which policy panicked. So a live denial can only be
// classified as "the policy layer rejected this" from the error text
// alone. The specific policy (PerTxCapExceeded 3301, MerchantNotAllowed
// 3302, AssetNotAllowed 3303, SpendingLimitExceeded 3221) is attributed
// BY CONSTRUCTION in docs/PHASE2.md: each live case is built so only one
// policy can reject that input (e.g. the over-cap case is within budget
// and to an allowlisted merchant, so only the cap can fire). Unit tests
// (contracts/, 60 tests) prove each policy panics with its own code.
// `classifyDenial` therefore maps what the error text CAN prove, and
// never invents a specific policy code from a generic error.

/** Denial kinds provable from a simulation/submission error. */
export const DenialKind = Object.freeze({
  /** Policy layer rejected the payment (generic Auth InvalidAction). */
  POLICY_DENIED: 'POLICY_DENIED',
  /** USDC SAC rejected the transfer before any policy ran (recipient has no trustline). */
  SAC_TRUSTLINE: 'SAC_TRUSTLINE',
  /** The invoked contract does not exist / is not a token contract. */
  NO_SUCH_CONTRACT: 'NO_SUCH_CONTRACT',
  /** Anything else (network, malformed tx, ...). */
  OTHER: 'OTHER',
});

/**
 * Classify a payment failure from its error.
 *
 * @param {unknown} error
 * @returns {{ kind: string, detail: string }} kind from DenialKind
 */
export function classifyDenial(error) {
  const detail = String(error?.message ?? error ?? '');
  if (/Error\(Auth, InvalidAction\)/.test(detail)) {
    return { kind: DenialKind.POLICY_DENIED, detail };
  }
  // SAC trustline check: Contract #13 (see DEPLOYMENTS.md Phase 1 notes).
  if (/Contract, #13\b/.test(detail)) {
    return { kind: DenialKind.SAC_TRUSTLINE, detail };
  }
  if (/not found|No such contract|ContractNotFound|Error\(WasmVm, InvalidAction\)/.test(detail)) {
    return { kind: DenialKind.NO_SUCH_CONTRACT, detail };
  }
  return { kind: DenialKind.OTHER, detail };
}

/** True when the error is a policy denial (i.e. the limits did their job). */
export function isPolicyDenial(error) {
  return classifyDenial(error).kind === DenialKind.POLICY_DENIED;
}
