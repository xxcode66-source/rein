//! # Spending-Limit Policy Contract (thin wrapper)
//!
//! Deploys OpenZeppelin's **native** `spending_limit` policy
//! (`stellar-accounts` 0.8.0,
//! `packages/accounts/src/policies/spending_limit.rs`) as its own contract,
//! so the REIN smart account can attach it to the agent's
//! `CallContract(token)` rule alongside the custom `rein-policy`
//! contract.
//!
//! Why a separate deployed contract instead of re-using the addresses from
//! the Smart Account Kit demo page? The kit's deployed testnet policy
//! addresses are third-party deployments whose code we did not build from
//! source. Judges clone this repo and build from source, so every contract
//! in the system must be buildable here. This wrapper contains no new
//! enforcement logic — it delegates every call to the OZ library — and
//! exists only to give that library code a deployable contract address.
//!
//! ## What it enforces
//!
//! A **rolling daily budget**: `spending_limit` stroops per
//! `period_ledgers` ledgers (17,280 ≈ 24h at ~5s per ledger). Spending is
//! tracked as a history of `(ledger, amount)` entries; entries older than
//! the window are evicted before evaluation, so the budget refills
//! continuously rather than resetting at a fixed UTC boundary.
//! Zero-amount transfers are always permitted; negative amounts are
//! rejected. History is capped at 815 entries (`MAX_HISTORY_ENTRIES`).
//!
//! ## What it does NOT enforce
//!
//! Per-transaction caps, merchant allowlists, and asset checks are the
//! custom `rein-policy` contract's job. Attach both policies to the same
//! rule: a payment must pass **both**.
//!
//! ## Management
//!
//! `set_spending_limit` (new limit only — the period is fixed at install)
//! requires authorization from the smart account — i.e. the owner's Default
//! rule — exactly like the REIN policy's management functions. The agent
//! cannot raise its own budget.

#![no_std]
use soroban_sdk::{auth::Context, contract, contractimpl, Address, Env, Vec};
use stellar_accounts::{
    policies::{spending_limit, Policy},
    smart_account::{ContextRule, Signer},
};

#[cfg(test)]
mod test;

/// The deployed spending-limit policy contract. See the module docs.
#[contract]
pub struct SpendingLimitPolicyContract;

#[contractimpl]
impl Policy for SpendingLimitPolicyContract {
    type AccountParams = spending_limit::SpendingLimitAccountParams;

    /// Enforce the native spending limit. See
    /// [`spending_limit::enforce`] in `stellar-accounts` 0.8.0.
    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        spending_limit::enforce(
            e,
            &context,
            &authenticated_signers,
            &context_rule,
            &smart_account,
        )
    }

    /// Install the native spending limit for a smart account. See
    /// [`spending_limit::install`].
    fn install(
        e: &Env,
        install_params: Self::AccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        spending_limit::install(e, &install_params, &context_rule, &smart_account)
    }

    /// Uninstall the native spending limit from a smart account. See
    /// [`spending_limit::uninstall`].
    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        spending_limit::uninstall(e, &context_rule, &smart_account)
    }
}

#[contractimpl]
impl SpendingLimitPolicyContract {
    /// Read the stored spending-limit data for a smart account's context
    /// rule (limit, period, history, cached total). Read-only; extends the
    /// entry's TTL like the OZ library function.
    pub fn get_spending_limit_data(
        e: Env,
        context_rule_id: u32,
        smart_account: Address,
    ) -> spending_limit::SpendingLimitData {
        spending_limit::get_spending_limit_data(&e, context_rule_id, &smart_account)
    }

    /// Set a new spending limit. Owner-only: requires authorization from
    /// the smart account (see [`spending_limit::set_spending_limit`]).
    /// Note the period is fixed at install time — only the limit itself
    /// can be changed afterwards.
    pub fn set_spending_limit(
        e: Env,
        new_limit: i128,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        spending_limit::set_spending_limit(&e, new_limit, &context_rule, &smart_account)
    }
}
