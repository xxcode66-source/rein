// Single source of truth for smart-account authorization lives in
// scripts/smart-account-auth.mjs (Phase 1): the OZ AuthPayload +
// delegated-auth-entry flow, envelope signed before simulation. This
// module re-exports it so the agent client and later phases import from
// one place. Do not fork it.
export { submitAsSmartAccountOwner, assembleSmartAccountTx } from '../../scripts/smart-account-auth.mjs';
