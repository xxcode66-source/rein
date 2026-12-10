//! # REIN Policy Contract
//!
//! A custom OpenZeppelin smart-account [`Policy`] that enforces, on-chain
//! and at payment time:
//!
//! * a **per-transaction cap** — no single `transfer` may exceed `per_tx_cap`;
//! * a **merchant allowlist** — the `transfer` destination must be listed;
//! * an **asset check** — the called contract must be the token pinned by
//!   the rule's `CallContract(token)` type;
//! * a **daily budget** — cumulative `transfer` amounts within a rolling
//!   window of `period_ledgers` ledgers may not exceed `spending_limit`
//!   (same rolling-window semantics as the native OZ `spending_limit`
//!   policy: entries older than the window are evicted before the check).
//!
//! On the agent's main `CallContract(token)` rule it is attached alongside
//! the native OZ `spending_limit` policy (defense-in-depth: both policies
//! must pass for a payment to be authorized; a panic in either one fails
//! the smart account's `__check_auth`, so the transaction never executes).
//! On the x402 rule it is attached **alone**: the native policy emits a
//! `spending_limit_enforced` event during `enforce`, and x402 facilitators
//! reject any non-transfer contract event in simulation, so a rule meant
//! for facilitator settlement must not attach it. That is why the budget
//! lives in this contract as well — a single-policy rule still has a
//! daily budget.
//!
//! **No events on the payment path.** `enforce` publishes no contract
//! event: x402 facilitators validate simulation events and reject any
//! non-transfer contract event (`invalid_exact_stellar_payload_event_not_transfer`,
//! proven by the 2026-12-10 facilitator probe — the old
//! `rein_policy_enforced` event plus the native `spending_limit_enforced`
//! event both failed validation). Only the token's own `transfer` event
//! may appear in a payment simulation. Management functions
//! (`install`/`uninstall`/`set_*`/`add_merchant`/`remove_merchant`) still
//! publish their events — they never run on the payment path.
//!
//! ## Design notes
//!
//! * The policy follows the exact structure of OpenZeppelin's own example
//!   policy contract
//!   (`examples/multisig-smart-account/spending-limit-policy/src/contract.rs`
//!   in OpenZeppelin/stellar-contracts v0.8.0, MIT): `#[contractimpl] impl
//!   Policy for ...` delegating to free functions, plus a second
//!   `#[contractimpl]` block with owner-gated management functions. The
//!   enforcement logic itself (allowlist/cap/asset checks, events, error
//!   codes, TTL handling) is original to this project.
//! * `enforce` reads the transfer from the authorization context:
//!   `Context::Contract(ContractContext { contract, fn_name, args })` with
//!   `transfer(from, to, amount)` at `args[0..=2]`. This is the same shape
//!   the native `spending_limit` policy reads (OZ v0.8.0,
//!   `packages/accounts/src/policies/spending_limit.rs`).
//! * State lives in **persistent** storage, keyed by
//!   `(smart_account, context_rule_id)` — the same pattern as
//!   `spending_limit`. It is **never** Temporary storage (Temporary entries
//!   are deleted at TTL 0; Persistent entries are archived and restorable).
//!   Every read and every mutating call extends the entry's TTL.
//! * A zero-amount transfer is always permitted (mirrors `spending_limit`):
//!   it moves no funds, so it cannot violate any limit.
//! * Management functions (`set_per_tx_cap`, `add_merchant`,
//!   `remove_merchant`) require authorization from the smart account itself
//!   (`smart_account.require_auth()`). That authorization is only
//!   satisfiable through a rule matching a call *to the account* — the
//!   owner's Default rule. The agent's rule is `CallContract(token)` and
//!   does not match calls to the account, so the agent can never change its
//!   own limits (behavior G).
//! * This contract is intentionally **not upgradeable**: a policy change
//!   means installing a new policy version, never silently mutating the
//!   enforced code.

#![no_std]
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, Address, Env, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

#[cfg(test)]
mod test;

/// Error codes for the REIN policy.
///
/// Range 3300–3309 was chosen to not collide with OpenZeppelin's ranges:
/// SmartAccount 3000–3018, WebAuthn verifier 3110–3119, SimpleThreshold
/// 3200–3203, WeightedThreshold 3210–3214, SpendingLimit 3220–3227.
#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
#[repr(u32)]
pub enum ReinPolicyError {
    /// No policy installed for (smart_account, context_rule).
    NotInstalled = 3300,
    /// The transfer amount exceeds the per-transaction cap.
    PerTxCapExceeded = 3301,
    /// The transfer destination is not in the merchant allowlist.
    MerchantNotAllowed = 3302,
    /// The called contract is not the token pinned by the rule.
    AssetNotAllowed = 3303,
    /// Wrong function, unparseable args, no authenticated signers, or the
    /// transfer is not out of the protected smart account.
    NotAllowed = 3304,
    /// The transfer amount is negative.
    LessThanZero = 3305,
    /// Install was attempted on a rule that is not `CallContract`.
    OnlyCallContractAllowed = 3306,
    /// The policy is already installed for (smart_account, context_rule).
    AlreadyInstalled = 3307,
    /// Install params invalid: per-tx cap <= 0 or empty merchant list.
    InvalidParams = 3308,
    /// Adding a merchant that is already listed, or removing one that is not.
    MerchantAlreadyListed = 3309,
    /// Removing a merchant that is not listed.
    MerchantNotListed = 3310,
    /// Cumulative spend in the rolling window would exceed spending_limit.
    SpendingLimitExceeded = 3311,
    /// The spend history has reached MAX_HISTORY_ENTRIES (815).
    HistoryCapacityExceeded = 3312,
}

/// Event emitted when the policy is installed.
#[contractevent]
#[derive(Clone, Debug)]
pub struct ReinPolicyInstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub per_tx_cap: i128,
    pub merchant_count: u32,
    pub spending_limit: i128,
    pub period_ledgers: u32,
}

/// Event emitted when the policy is uninstalled.
#[contractevent]
#[derive(Clone, Debug)]
pub struct ReinPolicyUninstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
}

/// Event emitted when the owner changes the per-transaction cap.
#[contractevent]
#[derive(Clone, Debug)]
pub struct ReinPolicyCapChanged {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub per_tx_cap: i128,
}

/// Event emitted when the owner changes the spending limit.
#[contractevent]
#[derive(Clone, Debug)]
pub struct ReinPolicyBudgetChanged {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub spending_limit: i128,
}

/// Event emitted when the owner adds a merchant to the allowlist.
#[contractevent]
#[derive(Clone, Debug)]
pub struct ReinPolicyMerchantAdded {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub merchant: Address,
}

/// Event emitted when the owner removes a merchant from the allowlist.
#[contractevent]
#[derive(Clone, Debug)]
pub struct ReinPolicyMerchantRemoved {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub merchant: Address,
}

/// Installation parameters for the REIN policy.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ReinPolicyParams {
    /// Maximum amount of a single transfer, in the token's smallest units.
    /// Must be > 0.
    pub per_tx_cap: i128,
    /// Allowlisted destination addresses. Must contain at least one entry:
    /// an empty allowlist would make the rule permanently unable to pay,
    /// which is a foot-gun at install time (lock the rule later, explicitly,
    /// by removing merchants).
    pub merchants: Vec<Address>,
    /// Maximum cumulative spend within one rolling window, in the token's
    /// smallest units. Must be > 0.
    pub spending_limit: i128,
    /// Rolling window length in ledgers (17,280 ≈ 24h at ~5s per ledger).
    /// Must be > 0.
    pub period_ledgers: u32,
}

/// One recorded spend: the amount and the ledger it happened on.
/// Same shape as OZ's `SpendingEntry` (spending_limit v0.8.0).
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct SpendingEntry {
    /// The amount spent in this transaction.
    pub amount: i128,
    /// The ledger sequence when this transaction occurred.
    pub ledger_sequence: u32,
}

/// Stored policy configuration for one (smart_account, context_rule).
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ReinPolicyData {
    /// Maximum amount of a single transfer, in the token's smallest units.
    pub per_tx_cap: i128,
    /// Allowlisted destination addresses.
    pub merchants: Vec<Address>,
    /// Maximum cumulative spend within one rolling window.
    pub spending_limit: i128,
    /// Rolling window length in ledgers.
    pub period_ledgers: u32,
    /// History of spends with their ledger sequences (bounded, see
    /// [`MAX_HISTORY_ENTRIES`]).
    pub spending_history: Vec<SpendingEntry>,
    /// Cached total of all amounts in `spending_history`.
    pub cached_total_spent: i128,
}

/// Storage keys for REIN policy data. Mirrors the OZ spending-limit key
/// shape: one entry per (smart_account, context_rule_id), so a single
/// deployed policy contract can serve many accounts and rules without
/// their state ever mixing.
#[contracttype]
pub enum ReinPolicyStorageKey {
    AccountContext(Address, u32),
}

// ################## CONSTANTS ##################

/// Ledgers in one day (at ~5s per ledger). Mirrors the OZ constant.
const DAY_IN_LEDGERS: u32 = 17280;
/// How far the entry's TTL is extended to on each touch (~30 days).
pub const REIN_POLICY_EXTEND_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;
/// Bump the TTL when it falls below this (~29 days).
pub const REIN_POLICY_TTL_THRESHOLD: u32 = REIN_POLICY_EXTEND_AMOUNT - DAY_IN_LEDGERS;

/// Maximum number of spend entries to keep in history. Same *principle*
/// as OZ 0.8.0 (`MAX_HISTORY_ENTRIES` = 815): the largest history that
/// still fits in a single ledger entry. OZ's 815 is derived for the
/// `SpendingLimitData` shape; this entry is wider (it also carries the
/// merchant allowlist), so its limit is lower. Measured on the test host:
/// the `ReinPolicyData` value serializes to 284 + 80 bytes per entry, and
/// the host counts ~140 bytes of entry key/framing on top, so an entry
/// with 814 spends is 65,544 bytes — 8 over the 65,536-byte
/// `contractDataEntrySizeBytes` limit — and the host rejects the write
/// with an untyped budget error before `HistoryCapacityExceeded` could
/// fire (proven by the `enforce_history_capacity_rejected` test, which
/// failed exactly that way at 814). With 813 entries the entry is
/// ~65,464 bytes and fits, so 813 is the largest enforceable cap here.
pub const MAX_HISTORY_ENTRIES: u32 = 813;

/// TTL parameters for policy entries, clamped to what the live network
/// allows.
///
/// The design target is OZ's 30-day extension (518,400 ledgers), but the
/// exact live `max_entry_ttl` was not verified (Stellar Lab states a
/// 6-month max extension; the OZ value sits well inside it). soroban-sdk
/// 28 exposes no contract-side `max_entry_ttl()` getter, so the cap is
/// derived from `max_live_until_ledger() - sequence()`: the largest TTL
/// the network will grant right now. Requesting more than the network
/// allows is an error on some hosts, so the extension is clamped rather
/// than hardcoded. If a host reports no usable bound (max live-until ==
/// current sequence), the OZ constant is used as-is.
///
/// Returns `(threshold, extend_to)` for `extend_ttl`.
fn ttl_params(e: &Env) -> (u32, u32) {
    let max_ttl = e
        .ledger()
        .max_live_until_ledger()
        .saturating_sub(e.ledger().sequence());
    let extend_to = if max_ttl == 0 {
        REIN_POLICY_EXTEND_AMOUNT
    } else {
        core::cmp::min(REIN_POLICY_EXTEND_AMOUNT, max_ttl)
    };
    let threshold = extend_to.saturating_sub(DAY_IN_LEDGERS);
    (threshold, extend_to)
}

// ################## QUERY STATE ##################

/// Retrieves the REIN policy data for a smart account's context rule.
///
/// # Arguments
/// * `e` - Access to the Soroban environment.
/// * `context_rule_id` - The context rule ID for this policy.
/// * `smart_account` - The address of the smart account.
///
/// # Errors
/// * [`ReinPolicyError::NotInstalled`] - When no policy is installed for
///   the given smart account and context rule.
pub fn get_policy_data(e: &Env, context_rule_id: u32, smart_account: &Address) -> ReinPolicyData {
    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule_id);
    e.storage()
        .persistent()
        .get(&key)
        // Reading extends the TTL, so a policy that is used regularly never
        // silently expires. Mirrors `get_spending_limit_data` (OZ v0.8.0).
        .inspect(|_| {
            let (threshold, extend_to) = ttl_params(e);
            e.storage()
                .persistent()
                .extend_ttl(&key, threshold, extend_to);
        })
        .unwrap_or_else(|| panic_with_error!(e, ReinPolicyError::NotInstalled))
}

/// Extends the TTL of a policy entry (bump-if-below-threshold is handled by
/// the host: `extend_ttl` is a no-op when the TTL is already above the
/// threshold). Called on every mutating path so policy state never
/// silently expires while the rule is in use.
fn touch(e: &Env, key: &ReinPolicyStorageKey) {
    let (threshold, extend_to) = ttl_params(e);
    e.storage()
        .persistent()
        .extend_ttl(key, threshold, extend_to);
}

// ################## CHANGE STATE ##################

/// Removes spend entries outside the rolling window. Returns the total
/// amount removed, which the caller subtracts from `cached_total_spent`.
/// Mirrors OZ spending_limit v0.8.0 `cleanup_old_entries`: entries with
/// `ledger_sequence <= current_ledger - period_ledgers` are evicted
/// (the window is `(current - period, current]`).
fn cleanup_old_entries(
    spending_history: &mut Vec<SpendingEntry>,
    current_ledger: u32,
    period_ledgers: u32,
) -> i128 {
    let cutoff_ledger = current_ledger.saturating_sub(period_ledgers);
    let mut removed_total = 0i128;

    while let Some(entry) = spending_history.get(0) {
        if entry.ledger_sequence <= cutoff_ledger {
            removed_total += entry.amount;
            spending_history.pop_front();
        } else {
            break;
        }
    }

    removed_total
}

/// Enforces the REIN policy: per-transaction cap, merchant allowlist,
/// asset check, and rolling daily budget. Requires authorization from the
/// smart account. Panics (which fails the smart account's `__check_auth`)
/// when any condition is not met.
///
/// **This function publishes no contract event.** x402 facilitators
/// validate the events in a payment simulation and reject any
/// non-transfer contract event, so an authorizing policy must stay
/// silent on the payment path. The budget accounting is still persisted
/// (spend history + cached total in the same `ReinPolicyData` entry);
/// only the event is gone.
///
/// # Arguments
/// * `e` - Access to the Soroban environment.
/// * `context` - The authorization context (must be a `transfer` call).
/// * `authenticated_signers` - The list of authenticated signers (must be
///   non-empty).
/// * `context_rule` - The context rule this policy is attached to. Its
///   `CallContract(token)` type pins the only asset this policy governs.
/// * `smart_account` - The address of the smart account being authorized.
///
/// # Errors
/// * [`ReinPolicyError::NotAllowed`] - No authenticated signers, the
///   context is not a `transfer` call, args are unparseable, or the
///   transfer is not out of the protected smart account.
/// * [`ReinPolicyError::AssetNotAllowed`] - The called contract is not the
///   rule's token.
/// * [`ReinPolicyError::LessThanZero`] - Negative transfer amount.
/// * [`ReinPolicyError::PerTxCapExceeded`] - Amount exceeds the cap.
/// * [`ReinPolicyError::MerchantNotAllowed`] - Destination not allowlisted.
/// * [`ReinPolicyError::SpendingLimitExceeded`] - Cumulative spend in the
///   rolling window would exceed `spending_limit`.
/// * [`ReinPolicyError::HistoryCapacityExceeded`] - Spend history is full
///   (`MAX_HISTORY_ENTRIES`).
/// * [`ReinPolicyError::NotInstalled`] - No policy installed.
///
/// # Events
/// None. See the note above: no events on the payment path.
pub fn enforce(
    e: &Env,
    context: &Context,
    authenticated_signers: &Vec<Signer>,
    context_rule: &ContextRule,
    smart_account: &Address,
) {
    // Require authorization from the smart_account. This is what binds the
    // policy to the account: the policy only ever runs inside the account's
    // own authorization flow.
    smart_account.require_auth();

    if authenticated_signers.is_empty() {
        panic_with_error!(e, ReinPolicyError::NotAllowed)
    }

    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule.id);
    let mut data = get_policy_data(e, context_rule.id, smart_account);
    let current_ledger = e.ledger().sequence();

    // The rule must pin exactly one token contract; that token is the only
    // asset this policy governs. (install() already enforces this, but
    // re-checking here keeps enforce correct even if the rule were somehow
    // changed underneath the policy.)
    let token = match &context_rule.context_type {
        ContextRuleType::CallContract(token) => token.clone(),
        _ => panic_with_error!(e, ReinPolicyError::OnlyCallContractAllowed),
    };

    match context {
        Context::Contract(ContractContext {
            contract,
            fn_name,
            args,
            ..
        }) => {
            // Only `transfer` calls are governed by this policy. Any other
            // call under a rule carrying this policy is rejected — same
            // fail-closed rule as the native spending_limit policy.
            if fn_name != &symbol_short!("transfer") {
                panic_with_error!(e, ReinPolicyError::NotAllowed)
            }

            // Asset check: the contract being called must be the rule's
            // token. A disallowed asset has no matching agent rule in the
            // first place, but this check makes the rejection explicit and
            // robust against rule misconfiguration.
            if contract != &token {
                panic_with_error!(e, ReinPolicyError::AssetNotAllowed)
            }

            // transfer(from, to, amount)
            let from = args
                .get(0)
                .and_then(|v| Address::try_from_val(e, &v).ok())
                .unwrap_or_else(|| panic_with_error!(e, ReinPolicyError::NotAllowed));
            let to = args
                .get(1)
                .and_then(|v| Address::try_from_val(e, &v).ok())
                .unwrap_or_else(|| panic_with_error!(e, ReinPolicyError::NotAllowed));
            let amount = args
                .get(2)
                .and_then(|v| i128::try_from_val(e, &v).ok())
                .unwrap_or_else(|| panic_with_error!(e, ReinPolicyError::NotAllowed));

            // The policy only governs transfers *out of* the smart account
            // it protects. (The token contract would independently demand
            // auth from `from`, so this is defense-in-depth, made explicit.)
            if from != *smart_account {
                panic_with_error!(e, ReinPolicyError::NotAllowed)
            }

            if amount < 0 {
                panic_with_error!(e, ReinPolicyError::LessThanZero)
            }

            // A zero-amount transfer moves no funds and has no effect on
            // any limit, so it is always permitted. Without this guard a
            // zero transfer would be rejected whenever the cap was lowered
            // below an amount already spent — the same reasoning as the
            // native spending_limit policy.
            if amount == 0 {
                return;
            }

            if amount > data.per_tx_cap {
                panic_with_error!(e, ReinPolicyError::PerTxCapExceeded)
            }

            if !data.merchants.contains(to.clone()) {
                panic_with_error!(e, ReinPolicyError::MerchantNotAllowed)
            }

            // Rolling daily budget (mirrors OZ spending_limit v0.8.0):
            // evict entries older than the window BEFORE checking, so the
            // cached total matches the live window. Entries at ledger <=
            // current - period are outside the window.
            let removed_amount = cleanup_old_entries(
                &mut data.spending_history,
                current_ledger,
                data.period_ledgers,
            );
            data.cached_total_spent -= removed_amount;

            // checked_add: a cached total near i128::MAX plus a large
            // amount must reject as over-budget, never wrap or trap.
            let new_total = data
                .cached_total_spent
                .checked_add(amount)
                .unwrap_or(i128::MAX);
            if new_total > data.spending_limit {
                panic_with_error!(e, ReinPolicyError::SpendingLimitExceeded)
            }

            if data.spending_history.len() >= MAX_HISTORY_ENTRIES {
                panic_with_error!(e, ReinPolicyError::HistoryCapacityExceeded)
            }

            // Record the spend in the same ReinPolicyData entry (one entry
            // per (account, rule) — no second storage key that could drift
            // from the cap/allowlist state).
            let new_entry = SpendingEntry {
                amount,
                ledger_sequence: current_ledger,
            };
            data.spending_history.push_back(new_entry);
            data.cached_total_spent += amount;
            e.storage().persistent().set(&key, &data);
            touch(e, &key);

            // No event published here — see the doc comment above.
            let _ = to;
        }
        // CreateContract / CreateContractExternalRef / other contexts are
        // never governed by this policy.
        _ => {
            panic_with_error!(e, ReinPolicyError::NotAllowed)
        }
    }
}

/// Installs the REIN policy on a smart account. Only `CallContract`
/// context rules are allowed, because the rule pins the single token this
/// policy governs. Requires authorization from the smart account.
///
/// # Errors
/// * [`ReinPolicyError::OnlyCallContractAllowed`] - Rule is not
///   `CallContract`.
/// * [`ReinPolicyError::InvalidParams`] - `per_tx_cap <= 0`, the merchant
///   list is empty, `spending_limit <= 0`, or `period_ledgers == 0`.
/// * [`ReinPolicyError::AlreadyInstalled`] - Policy already installed for
///   this (smart_account, context_rule).
///
/// # Events
/// * topics - `["rein_policy_installed", smart_account: Address]`
/// * data - `[context_rule_id: u32, per_tx_cap: i128, merchant_count: u32,
///   spending_limit: i128, period_ledgers: u32]`
pub fn install(
    e: &Env,
    params: &ReinPolicyParams,
    context_rule: &ContextRule,
    smart_account: &Address,
) {
    smart_account.require_auth();

    if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
        panic_with_error!(e, ReinPolicyError::OnlyCallContractAllowed)
    }

    if params.per_tx_cap <= 0
        || params.merchants.is_empty()
        || params.spending_limit <= 0
        || params.period_ledgers == 0
    {
        panic_with_error!(e, ReinPolicyError::InvalidParams)
    }

    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule.id);
    if e.storage().persistent().has(&key) {
        panic_with_error!(e, ReinPolicyError::AlreadyInstalled)
    }

    let merchant_count = params.merchants.len();
    let data = ReinPolicyData {
        per_tx_cap: params.per_tx_cap,
        merchants: params.merchants.clone(),
        spending_limit: params.spending_limit,
        period_ledgers: params.period_ledgers,
        spending_history: Vec::new(e),
        cached_total_spent: 0,
    };
    e.storage().persistent().set(&key, &data);
    touch(e, &key);

    ReinPolicyInstalled {
        smart_account: smart_account.clone(),
        context_rule_id: context_rule.id,
        per_tx_cap: params.per_tx_cap,
        merchant_count,
        spending_limit: params.spending_limit,
        period_ledgers: params.period_ledgers,
    }
    .publish(e);
}

/// Uninstalls the REIN policy from a smart account, removing all stored
/// policy data for the account and context rule. Requires authorization
/// from the smart account.
///
/// # Errors
/// * [`ReinPolicyError::NotInstalled`] - No policy installed.
///
/// # Events
/// * topics - `["rein_policy_uninstalled", smart_account: Address]`
/// * data - `[context_rule_id: u32]`
pub fn uninstall(e: &Env, context_rule: &ContextRule, smart_account: &Address) {
    smart_account.require_auth();

    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule.id);
    if !e.storage().persistent().has(&key) {
        panic_with_error!(e, ReinPolicyError::NotInstalled)
    }

    e.storage().persistent().remove(&key);

    ReinPolicyUninstalled {
        smart_account: smart_account.clone(),
        context_rule_id: context_rule.id,
    }
    .publish(e);
}

/// Sets a new per-transaction cap. Owner-only: callable only through the
/// smart account itself (i.e. under the owner's Default rule), because it
/// requires authorization from the smart account and the agent's rule
/// cannot authorize calls to the account.
///
/// # Errors
/// * [`ReinPolicyError::InvalidParams`] - `new_cap <= 0`.
/// * [`ReinPolicyError::NotInstalled`] - No policy installed.
pub fn set_per_tx_cap(e: &Env, new_cap: i128, context_rule: &ContextRule, smart_account: &Address) {
    smart_account.require_auth();

    if new_cap <= 0 {
        panic_with_error!(e, ReinPolicyError::InvalidParams)
    }

    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule.id);
    let mut data = get_policy_data(e, context_rule.id, smart_account);
    data.per_tx_cap = new_cap;
    e.storage().persistent().set(&key, &data);
    touch(e, &key);

    ReinPolicyCapChanged {
        smart_account: smart_account.clone(),
        context_rule_id: context_rule.id,
        per_tx_cap: new_cap,
    }
    .publish(e);
}

/// Sets a new spending limit. Owner-only: callable only through the
/// smart account itself (i.e. under the owner's Default rule), because it
/// requires authorization from the smart account and the agent's rule
/// cannot authorize calls to the account. The rolling period is fixed at
/// install time — only the limit itself can be changed (mirrors the
/// native spending_limit policy). Lowering the limit below what is already
/// spent in the window blocks further payments until the window rolls;
/// it does not erase the recorded history.
///
/// # Errors
/// * [`ReinPolicyError::InvalidParams`] - `new_limit <= 0`.
/// * [`ReinPolicyError::NotInstalled`] - No policy installed.
///
/// # Events
/// * topics - `["rein_policy_budget_changed", smart_account: Address]`
/// * data - `[context_rule_id: u32, spending_limit: i128]`
pub fn set_spending_limit(
    e: &Env,
    new_limit: i128,
    context_rule: &ContextRule,
    smart_account: &Address,
) {
    smart_account.require_auth();

    if new_limit <= 0 {
        panic_with_error!(e, ReinPolicyError::InvalidParams)
    }

    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule.id);
    let mut data = get_policy_data(e, context_rule.id, smart_account);
    data.spending_limit = new_limit;
    e.storage().persistent().set(&key, &data);
    touch(e, &key);

    ReinPolicyBudgetChanged {
        smart_account: smart_account.clone(),
        context_rule_id: context_rule.id,
        spending_limit: new_limit,
    }
    .publish(e);
}

/// Adds a merchant to the allowlist. Owner-only (see `set_per_tx_cap`).
///
/// # Errors
/// * [`ReinPolicyError::MerchantAlreadyListed`] - Merchant already listed.
/// * [`ReinPolicyError::NotInstalled`] - No policy installed.
pub fn add_merchant(
    e: &Env,
    merchant: Address,
    context_rule: &ContextRule,
    smart_account: &Address,
) {
    smart_account.require_auth();

    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule.id);
    let mut data = get_policy_data(e, context_rule.id, smart_account);
    if data.merchants.contains(merchant.clone()) {
        panic_with_error!(e, ReinPolicyError::MerchantAlreadyListed)
    }
    data.merchants.push_back(merchant.clone());
    e.storage().persistent().set(&key, &data);
    touch(e, &key);

    ReinPolicyMerchantAdded {
        smart_account: smart_account.clone(),
        context_rule_id: context_rule.id,
        merchant,
    }
    .publish(e);
}

/// Removes a merchant from the allowlist. Owner-only (see
/// `set_per_tx_cap`). Removing the last merchant locks the rule: every
/// later payment is rejected until a merchant is added again. That is an
/// explicit, reversible owner action — not an accident.
///
/// # Errors
/// * [`ReinPolicyError::MerchantNotListed`] - Merchant not in the list.
/// * [`ReinPolicyError::NotInstalled`] - No policy installed.
pub fn remove_merchant(
    e: &Env,
    merchant: Address,
    context_rule: &ContextRule,
    smart_account: &Address,
) {
    smart_account.require_auth();

    let key = ReinPolicyStorageKey::AccountContext(smart_account.clone(), context_rule.id);
    let mut data = get_policy_data(e, context_rule.id, smart_account);
    let mut index: Option<u32> = None;
    for (i, m) in data.merchants.iter().enumerate() {
        if m == merchant {
            index = Some(i as u32);
            break;
        }
    }
    let index = match index {
        Some(i) => i,
        None => panic_with_error!(e, ReinPolicyError::MerchantNotListed),
    };
    data.merchants.remove(index);
    e.storage().persistent().set(&key, &data);
    touch(e, &key);

    ReinPolicyMerchantRemoved {
        smart_account: smart_account.clone(),
        context_rule_id: context_rule.id,
        merchant,
    }
    .publish(e);
}

// ################## CONTRACT ##################

/// The REIN policy contract. Deploy once; it serves any number of smart
/// accounts and context rules, with state segregated per
/// (smart_account, context_rule_id).
#[contract]
pub struct ReinPolicyContract;

#[contractimpl]
impl Policy for ReinPolicyContract {
    type AccountParams = ReinPolicyParams;

    /// Enforce the REIN policy (per-tx cap, merchant allowlist, asset
    /// check). See [`enforce`] for the full contract.
    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        enforce(
            e,
            &context,
            &authenticated_signers,
            &context_rule,
            &smart_account,
        )
    }

    /// Install the REIN policy for a smart account. See [`install`].
    fn install(
        e: &Env,
        install_params: Self::AccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        install(e, &install_params, &context_rule, &smart_account)
    }

    /// Uninstall the REIN policy from a smart account. See [`uninstall`].
    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        uninstall(e, &context_rule, &smart_account)
    }
}

#[contractimpl]
impl ReinPolicyContract {
    /// Read the stored policy data for a smart account's context rule.
    ///
    /// # Auth
    /// No authorization required (read-only view; it does extend the
    /// entry's TTL, which is a host-level storage operation, not a
    /// state-changing authorization).
    pub fn get_policy_data(e: Env, context_rule_id: u32, smart_account: Address) -> ReinPolicyData {
        get_policy_data(&e, context_rule_id, &smart_account)
    }

    /// Set a new per-transaction cap. Owner-only: requires authorization
    /// from the smart account (see [`set_per_tx_cap`]).
    pub fn set_per_tx_cap(
        e: Env,
        new_cap: i128,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        set_per_tx_cap(&e, new_cap, &context_rule, &smart_account)
    }

    /// Set a new spending limit. Owner-only: requires authorization
    /// from the smart account (see [`set_spending_limit`]).
    pub fn set_spending_limit(
        e: Env,
        new_limit: i128,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        set_spending_limit(&e, new_limit, &context_rule, &smart_account)
    }

    /// Add a merchant to the allowlist. Owner-only (see [`add_merchant`]).
    pub fn add_merchant(
        e: Env,
        merchant: Address,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        add_merchant(&e, merchant, &context_rule, &smart_account)
    }

    /// Remove a merchant from the allowlist. Owner-only (see
    /// [`remove_merchant`]).
    pub fn remove_merchant(
        e: Env,
        merchant: Address,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        remove_merchant(&e, merchant, &context_rule, &smart_account)
    }
}
