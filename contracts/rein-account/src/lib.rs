//! # REIN Account Contract (thin wrapper)
//!
//! The smart account itself: an OpenZeppelin smart account
//! (`stellar-accounts` 0.8.0) that holds the agent's funds and authorizes
//! every payment through its context rules and policies.
//!
//! This contract contains **no new enforcement logic**. It follows the
//! exact structure of OpenZeppelin's own example account contract
//! (`examples/multisig-smart-account/account/src/contract.rs` in
//! OpenZeppelin/stellar-contracts v0.8.0, MIT):
//!
//! * `__constructor(signers, policies)` creates the owner **Default** rule;
//! * `__check_auth` delegates to `smart_account::do_check_auth`, which
//!   validates contexts against rules, authenticates signers, and calls
//!   every attached policy's `enforce()`;
//! * `SmartAccount` and `ExecutionEntryPoint` trait impls expose rule /
//!   signer / policy management and contract execution;
//! * `Upgradeable` allows owner-gated code upgrades.
//!
//! ## REIN setup (done by the deploy script, Phase 1)
//!
//! 1. Deploy this account with the **owner** as a Delegated signer on the
//!    Default rule (rule id 0). The owner key is the trust root: keep it
//!    offline.
//! 2. Add the agent rule (rule id 1): `CallContract(<testnet USDC>)`,
//!    agent as a Delegated signer, policies =
//!    `{ <spending-limit-policy>: { spending_limit: 100_000_000,
//!    period_ledgers: 17280 }, <rein-policy>: { per_tx_cap: 10_000_000,
//!    merchants: [<merchant>] } }`.
//! 3. Fund the account with testnet USDC (trustline + transfer) and XLM
//!    for fees.
//!
//! ## Lockout warning
//!
//! The owner Default rule must stay valid forever. If no valid rule covers
//! calls to the account itself, management (adding rules, removing
//! policies, upgrading) can never be authorized again and the account is
//! locked permanently. Never remove the Default rule, never remove its
//! last signer, and never let its `valid_until` pass without a replacement
//! owner rule in place.
//!
//! ## Upgrade safety
//!
//! `upgrade` requires authorization from the account itself (the owner's
//! Default rule). The agent's rule is `CallContract(token)` and cannot
//! authorize a call to the account, so the agent can never upgrade the
//! account. The policy contracts are intentionally *not* upgradeable:
//! changing a policy means deploying a new policy version and attaching it
//! to a new rule.

#![no_std]
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    Address, BytesN, Env, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType,
    ExecutionEntryPoint, Signer, SmartAccount, SmartAccountError,
};
use stellar_contract_utils::upgradeable::{self as upgradeable, Upgradeable};

#[cfg(test)]
mod test;

/// The REIN smart account contract. See the module docs.
#[contract]
pub struct ReinAccountContract;

#[contractimpl]
impl ReinAccountContract {
    /// Creates the owner Default context rule with the provided signers
    /// and policies.
    ///
    /// # Auth
    /// None at construction time (the contract is being created). Every
    /// later management call requires authorization from the account
    /// itself, i.e. through this Default rule.
    ///
    /// # Arguments
    /// * `signers` - Signers that can authorize under the Default rule.
    ///   In Phase 1 this is the owner as a Delegated signer; passkey
    ///   (External) owner signers are Phase 5.
    /// * `policies` - Map of policy contract addresses to their
    ///   installation parameters for the Default rule. Normally empty:
    ///   the owner's own payments are not limited.
    pub fn __constructor(e: &Env, signers: Vec<Signer>, policies: Map<Address, Val>) {
        smart_account::add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "owner"),
            None,
            &signers,
            &policies,
        );
    }

    /// Adds signers to a context rule in one call.
    ///
    /// # Auth
    /// Requires authorization from the account itself (owner Default
    /// rule).
    pub fn batch_add_signer(e: &Env, context_rule_id: u32, signers: Vec<Signer>) {
        e.current_contract_address().require_auth();

        smart_account::batch_add_signer(e, context_rule_id, &signers);
    }
}

#[contractimpl]
impl CustomAccountInterface for ReinAccountContract {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    /// Verify authorization for the smart account.
    ///
    /// Called by the Soroban host whenever authorization is required
    /// (e.g. when the token contract calls `from.require_auth()` on a
    /// transfer out of this account). Validates each context against its
    /// rule, authenticates the signers, and enforces every attached
    /// policy. A policy panic fails the whole authorization, so the
    /// payment never executes.
    ///
    /// # Arguments
    /// * `signature_payload` - Hash of the data that was signed.
    /// * `signatures` - Map of signers to signature data, plus the
    ///   per-context rule IDs.
    /// * `auth_contexts` - Contexts being authorized.
    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for ReinAccountContract {}

#[contractimpl(contracttrait)]
impl ExecutionEntryPoint for ReinAccountContract {}

#[contractimpl]
impl Upgradeable for ReinAccountContract {
    /// Upgrade the account contract's code.
    ///
    /// # Auth
    /// Requires authorization from the account itself (owner Default
    /// rule). The agent cannot upgrade the account.
    fn upgrade(e: &Env, new_wasm_hash: BytesN<32>, _operator: Address) {
        e.current_contract_address().require_auth();
        upgradeable::upgrade(e, &new_wasm_hash);
    }
}
