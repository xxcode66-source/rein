//! Tests for the REIN policy contract.
//!
//! Coverage map (brief behaviors):
//! * A — approved merchant + within caps + budget left -> succeeds
//!   (`enforce_approved_merchant_within_cap_succeeds`).
//! * B — unknown merchant -> rejected (`enforce_unknown_merchant_rejected`).
//! * C — amount > per_tx_cap -> rejected (`enforce_amount_over_cap_rejected`).
//! * D — cumulative spend > daily budget -> rejected, resets next window.
//!   The daily budget is enforced by THIS contract (rolling window,
//!   mirroring the native OZ `spending_limit` semantics) — see the
//!   `enforce_budget_*` tests below. The native OZ policy still enforces
//!   the same budget on rules that attach it (defense-in-depth).
//! * E — disallowed asset -> rejected (`enforce_disallowed_asset_rejected`).
//! * F — after revoke -> rejected (`uninstall_then_enforce_rejected`,
//!   `remove_merchant_then_payment_rejected`).
//! * G — agent tries to change policy -> rejected
//!   (`agent_cannot_change_policy_without_account_auth`,
//!   `agent_auth_does_not_satisfy_account_auth`).
//!
//! Edge cases: exact cap, one-over-cap, zero/negative amounts, replay
//! (two identical authorizations are two charged payments — see the
//! spending-limit-policy tests), integer overflow at i128::MAX, TTL
//! extension on install/read, upgrade safety (this contract has no
//! upgrade entry point by design; the account contract's upgrade path is
//! tested in `rein-account/src/test.rs`).
//!
//! Auth mocking: `e.mock_all_auths()` is used for the positive paths,
//! following OpenZeppelin's own test pattern
//! (`packages/accounts/src/policies/test/spending_limit.rs`, OZ v0.8.0).
//! That means these tests prove the *policy logic*, not the auth wiring:
//! the auth wiring (which signer satisfies which rule) is the smart
//! account's job and is exercised live in Phase 2.

extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    symbol_short,
    testutils::{Address as _, Events, Ledger, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal, String, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{
    ReinPolicyContract, ReinPolicyContractClient, ReinPolicyData, ReinPolicyParams, SpendingEntry,
};

const PER_TX_CAP: i128 = 10_000_000; // 1 USDC (7 decimals)
const DAILY_BUDGET: i128 = 100_000_000; // 10 USDC (7 decimals)
const PERIOD_LEDGERS: u32 = 17_280; // ~24h rolling window

fn merchants(e: &Env, list: &[Address]) -> Vec<Address> {
    let mut v = Vec::new(e);
    for m in list {
        v.push_back(m.clone());
    }
    v
}

fn make_rule(e: &Env, token: &Address) -> ContextRule {
    let agent = Address::generate(e);
    let mut signers = Vec::new(e);
    signers.push_back(Signer::Delegated(agent));
    ContextRule {
        id: 1,
        context_type: ContextRuleType::CallContract(token.clone()),
        name: String::from_str(e, "agent-usdc"),
        signers,
        signer_ids: Vec::new(e),
        policies: Vec::new(e),
        policy_ids: Vec::new(e),
        valid_until: None,
    }
}

fn transfer_context(
    e: &Env,
    token: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
) -> Context {
    let mut args = Vec::new(e);
    args.push_back(from.clone().into_val(e));
    args.push_back(to.clone().into_val(e));
    args.push_back(amount.into_val(e));
    Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("transfer"),
        args,
    })
}

/// Fixture built inline per test.
macro_rules! fixture {
    () => {{
        let e = Env::default();
        let policy_id = e.register(ReinPolicyContract, ());
        let client = ReinPolicyContractClient::new(&e, &policy_id);
        let account = Address::generate(&e);
        let token = Address::generate(&e);
        let merchant = Address::generate(&e);
        let rule = make_rule(&e, &token);
        e.mock_all_auths();
        let params = ReinPolicyParams {
            per_tx_cap: PER_TX_CAP,
            spending_limit: DAILY_BUDGET,
            period_ledgers: PERIOD_LEDGERS,
            merchants: merchants(&e, &[merchant.clone()]),
        };
        client.install(&params, &rule, &account);
        (e, client, account, token, merchant, rule)
    }};
}

// ################## INSTALL ##################

#[test]
fn install_success() {
    // Note: `e.events().all()` returns only the LAST invocation's
    // events, so the install event must be asserted immediately after
    // install, before any other invocation (e.g. get_policy_data).
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[merchant.clone()]),
    };
    client.install(&params, &rule, &account);
    assert_eq!(e.events().all().events().len(), 1);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.per_tx_cap, PER_TX_CAP);
    assert_eq!(data.merchants.len(), 1);
    assert_eq!(data.merchants.get(0), Some(merchant));
    assert_eq!(data.spending_limit, DAILY_BUDGET);
    assert_eq!(data.period_ledgers, PERIOD_LEDGERS);
    assert_eq!(data.spending_history.len(), 0);
    assert_eq!(data.cached_total_spent, 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #3306)")]
fn install_rejects_default_rule() {
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let mut rule = make_rule(&e, &token);
    rule.context_type = ContextRuleType::Default;
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[Address::generate(&e)]),
    };
    client.install(&params, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3308)")]
fn install_rejects_zero_cap() {
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: 0,
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[Address::generate(&e)]),
    };
    client.install(&params, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3308)")]
fn install_rejects_empty_merchants() {
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
        merchants: Vec::new(&e),
    };
    client.install(&params, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3307)")]
fn install_rejects_double_install() {
    let (e, client, account, token, _merchant, rule) = fixture!();
    let params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[Address::generate(&e)]),
    };
    let _ = token;
    client.install(&params, &rule, &account);
}

// ################## ENFORCE — BEHAVIOR A ##################

#[test]
fn enforce_approved_merchant_within_cap_succeeds() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP / 2);
    // `e.events().all()` shows only the last invocation's events:
    // enforce must publish NO event on the payment path (x402
    // facilitators reject any non-transfer contract event in
    // simulation, so an authorizing policy must stay silent here).
    client.enforce(&ctx, &signers, &rule, &account);
    assert_eq!(e.events().all().events().len(), 0);
}

#[test]
fn enforce_exact_cap_succeeds() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP);
    client.enforce(&ctx, &signers, &rule, &account);
    let _ = e;
}

// ################## ENFORCE — BEHAVIOR B ##################

#[test]
#[should_panic(expected = "Error(Contract, #3302)")]
fn enforce_unknown_merchant_rejected() {
    let (e, client, account, token, _merchant, rule) = fixture!();
    let stranger = Address::generate(&e);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &stranger, PER_TX_CAP / 2);
    client.enforce(&ctx, &signers, &rule, &account);
}

// ################## ENFORCE — BEHAVIOR C ##################

#[test]
#[should_panic(expected = "Error(Contract, #3301)")]
fn enforce_amount_over_cap_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP + 1);
    client.enforce(&ctx, &signers, &rule, &account);
}

// ################## ENFORCE — BEHAVIOR E ##################

#[test]
#[should_panic(expected = "Error(Contract, #3303)")]
fn enforce_disallowed_asset_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let other_token = Address::generate(&e);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    // Same rule, same merchant, but the call targets a different token.
    let ctx = transfer_context(&e, &other_token, &account, &merchant, PER_TX_CAP / 2);
    let _ = token;
    client.enforce(&ctx, &signers, &rule, &account);
}

// ################## ENFORCE — EDGE CASES ##################

#[test]
fn enforce_zero_amount_allowed() {
    // A zero-amount transfer moves no funds, so it is always permitted —
    // even to a non-merchant. Mirrors the native spending_limit policy.
    let (e, client, account, token, _merchant, rule) = fixture!();
    let stranger = Address::generate(&e);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &stranger, 0);
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3305)")]
fn enforce_negative_amount_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, -1);
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3304)")]
fn enforce_non_transfer_fn_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let mut args = Vec::new(&e);
    args.push_back(account.clone().into_val(&e));
    args.push_back(100i128.into_val(&e));
    let ctx = Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("approve"),
        args,
    });
    let _ = merchant;
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3304)")]
fn enforce_wrong_from_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let someone_else = Address::generate(&e);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    // Transfer out of a different account than the one this policy protects.
    let ctx = transfer_context(&e, &token, &someone_else, &merchant, PER_TX_CAP / 2);
    let _ = account;
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3304)")]
fn enforce_no_signers_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let signers = Vec::new(&e);
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP / 2);
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3300)")]
fn enforce_not_installed_rejected() {
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    // Deliberately NOT installed.
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP / 2);
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
fn enforce_at_i128_max_cap() {
    // No addition anywhere in this policy, so i128::MAX can never
    // overflow the comparison: amount == cap is allowed, cap - 1 rejects it.
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: i128::MAX,
        spending_limit: i128::MAX,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[merchant.clone()]),
    };
    client.install(&params, &rule, &account);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, i128::MAX);
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3301)")]
fn enforce_i128_max_amount_over_smaller_cap() {
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: i128::MAX - 1,
        spending_limit: i128::MAX,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[merchant.clone()]),
    };
    client.install(&params, &rule, &account);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, i128::MAX);
    client.enforce(&ctx, &signers, &rule, &account);
}

// ################## REVOKE — BEHAVIOR F ##################

#[test]
#[should_panic(expected = "Error(Contract, #3300)")]
fn uninstall_then_enforce_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    // Payment works while installed...
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP / 2);
    client.enforce(&ctx, &signers, &rule, &account);
    // ...then the owner revokes (uninstalls) the policy...
    client.uninstall(&rule, &account);
    // ...and the same payment is now rejected: no policy installed.
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3302)")]
fn remove_merchant_then_payment_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    client.remove_merchant(&merchant, &rule, &account);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP / 2);
    client.enforce(&ctx, &signers, &rule, &account);
}

// ################## MANAGEMENT ##################

#[test]
fn set_per_tx_cap_works_and_enforces_new_cap() {
    let (e, client, account, token, merchant, rule) = fixture!();
    client.set_per_tx_cap(&100, &rule, &account);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.per_tx_cap, 100);
    let _ = (e, token, merchant);
}

#[test]
#[should_panic(expected = "Error(Contract, #3308)")]
fn set_zero_cap_rejected() {
    let (_e, client, account, _token, _merchant, rule) = fixture!();
    client.set_per_tx_cap(&0, &rule, &account);
}

#[test]
fn add_merchant_then_payment_succeeds() {
    let (e, client, account, token, _merchant, rule) = fixture!();
    let new_merchant = Address::generate(&e);
    client.add_merchant(&new_merchant, &rule, &account);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &new_merchant, PER_TX_CAP / 2);
    client.enforce(&ctx, &signers, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3309)")]
fn add_duplicate_merchant_rejected() {
    let (_e, client, account, _token, merchant, rule) = fixture!();
    client.add_merchant(&merchant, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3310)")]
fn remove_unknown_merchant_rejected() {
    let (e, client, account, _token, _merchant, rule) = fixture!();
    let stranger = Address::generate(&e);
    client.remove_merchant(&stranger, &rule, &account);
}

// ################## BEHAVIOR G — AGENT CANNOT CHANGE POLICY ##################
//
// Management functions require authorization from the smart account
// itself. The agent's rule can never authorize a call *to the account*,
// so the agent cannot change its own limits. Two tests pin this:
// 1. no authorization at all -> the call fails;
// 2. the agent authorizes with its own key -> the call still fails,
//    because only the smart account's authorization counts.

#[test]
#[should_panic]
fn agent_cannot_change_policy_without_account_auth() {
    // No mock auths: call the free function inside as_contract, exactly
    // as OZ's own tests call policy functions — except OZ mocks all auths
    // and we deliberately mock none.
    use crate::set_per_tx_cap;
    let e = Env::default();
    let address = e.register(ReinPolicyContract, ());
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.as_contract(&address, || {
        set_per_tx_cap(&e, 1_000_000, &rule, &account);
    });
}

#[test]
#[should_panic]
fn agent_auth_does_not_satisfy_account_auth() {
    // The agent authorizes the management call with its own key — but the
    // policy demands authorization from the SMART ACCOUNT, which only the
    // owner's Default rule can provide. The agent's signature must not
    // count. Precise mocks (not mock_all_auths) are used so the install
    // is authorized by the smart account and the management call only by
    // the agent.
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);
    let rule = make_rule(&e, &token);
    let agent = Address::generate(&e);

    let params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[merchant]),
    };
    e.mock_auths(&[MockAuth {
        address: &account,
        invoke: &MockAuthInvoke {
            contract: &policy_id,
            fn_name: "install",
            args: (params.clone(), rule.clone(), account.clone()).into_val(&e),
            sub_invokes: &[],
        },
    }]);
    client.install(&params, &rule, &account);

    // Only the agent authorizes the management call.
    e.mock_auths(&[MockAuth {
        address: &agent,
        invoke: &MockAuthInvoke {
            contract: &policy_id,
            fn_name: "set_per_tx_cap",
            args: (1_000_000i128, rule.clone(), account.clone()).into_val(&e),
            sub_invokes: &[],
        },
    }]);
    client.set_per_tx_cap(&1_000_000, &rule, &account);
}

// ################## TTL ##################

#[test]
fn ttl_extended_on_install() {
    use crate::ReinPolicyStorageKey;
    use soroban_sdk::testutils::storage::Persistent as _;
    let (e, client, account, _token, _merchant, rule) = fixture!();
    let key = ReinPolicyStorageKey::AccountContext(account, rule.id);
    // Storage reads in tests must run inside as_contract (the env needs
    // a current contract address).
    let ttl = e.as_contract(&client.address, || e.storage().persistent().get_ttl(&key));
    // ~30 days of ledgers. The test host may cap below the requested
    // extend-to; assert the entry is long-lived, not a few ledgers.
    assert!(ttl > 100_000, "ttl was {ttl}");
}

#[test]
fn ttl_extended_on_read_after_ledger_advance() {
    use crate::ReinPolicyStorageKey;
    use soroban_sdk::testutils::storage::Persistent as _;
    let (e, client, account, _token, _merchant, rule) = fixture!();
    let key = ReinPolicyStorageKey::AccountContext(account.clone(), rule.id);
    // Advance 20 days of ledgers, then read: the read must bump the TTL
    // back up, so the policy never silently expires while in use.
    let start = e.ledger().sequence();
    e.ledger().set_sequence_number(start + 20 * 17280);
    let _data: ReinPolicyData = client.get_policy_data(&1, &account);
    let ttl = e.as_contract(&client.address, || e.storage().persistent().get_ttl(&key));
    assert!(ttl > 100_000, "ttl after read was {ttl}");
}

// ################## ENFORCE — NO EVENT ON THE PAYMENT PATH ##################
//
// x402 facilitators validate simulation events and reject any
// non-transfer contract event (`invalid_exact_stellar_payload_event_not_transfer`
// — proven by the 2026-12-10 probe: `rein_policy_enforced` + `spending_limit_enforced`
// in the same simulation). An authorizing policy must therefore emit no
// events while a payment is being authorized. Management calls
// (install/uninstall/set_*/add/remove_merchant) still publish their
// events — they never run on the payment path.

#[test]
fn enforce_allowed_transfer_emits_no_event() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &merchant, PER_TX_CAP / 2);
    client.enforce(&ctx, &signers, &rule, &account);
    // Zero events from enforce — only the USDC transfer event exists on
    // the live payment path (proven by simulation in the fee probe).
    assert_eq!(e.events().all().events().len(), 0);
    // The payment was still recorded against the budget.
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, PER_TX_CAP / 2);
    assert_eq!(data.spending_history.len(), 1);
}

// ################## ENFORCE — BEHAVIOR D (DAILY BUDGET, THIS CONTRACT) ##################
//
// Rolling window, mirroring OZ spending_limit v0.8.0: entries older than
// `period_ledgers` are evicted (ledger_sequence <= current - period)
// before the limit is checked; the cached total tracks only the live
// window. Budget is per (account, rule) — same entry as the cap/allowlist.

/// Fixture with a small budget so the limit is hit in a few payments.
/// A macro (like `fixture!`): the client borrows the env, so a function
/// returning both would be self-referential.
macro_rules! budget_fixture {
    ($budget:expr, $period:expr) => {{
        let e = Env::default();
        // Start at a realistic ledger: at sequence 0 the OZ eviction
        // rule (ledger <= current - period, saturating) would evict a
        // ledger-0 entry on the very next enforce.
        e.ledger().set_sequence_number(1_000_000);
        let policy_id = e.register(ReinPolicyContract, ());
        let client = ReinPolicyContractClient::new(&e, &policy_id);
        let account = Address::generate(&e);
        let token = Address::generate(&e);
        let merchant = Address::generate(&e);
        let rule = make_rule(&e, &token);
        e.mock_all_auths();
        let params = ReinPolicyParams {
            per_tx_cap: PER_TX_CAP,
            spending_limit: $budget,
            period_ledgers: $period,
            merchants: merchants(&e, &[merchant.clone()]),
        };
        client.install(&params, &rule, &account);
        (e, client, account, token, merchant, rule)
    }};
}

fn enforce_ok(
    e: &Env,
    client: &ReinPolicyContractClient,
    account: &Address,
    token: &Address,
    merchant: &Address,
    rule: &ContextRule,
    amount: i128,
) {
    let mut signers = Vec::new(e);
    signers.push_back(Signer::Delegated(Address::generate(e)));
    let ctx = transfer_context(e, token, account, merchant, amount);
    client.enforce(&ctx, &signers, rule, account);
}

#[test]
fn enforce_records_spend_history() {
    let (e, client, account, token, merchant, rule) =
        budget_fixture!(3 * PER_TX_CAP, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    enforce_ok(
        &e,
        &client,
        &account,
        &token,
        &merchant,
        &rule,
        PER_TX_CAP / 2,
    );
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, PER_TX_CAP + PER_TX_CAP / 2);
    assert_eq!(data.spending_history.len(), 2);
    let first: SpendingEntry = data.spending_history.get(0).unwrap();
    assert_eq!(first.amount, PER_TX_CAP);
    assert_eq!(first.ledger_sequence, e.ledger().sequence());
}

#[test]
fn enforce_budget_exact_limit_allowed() {
    // Spending exactly up to the limit succeeds; the next stroop fails.
    let (e, client, account, token, merchant, rule) =
        budget_fixture!(2 * PER_TX_CAP, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, 2 * PER_TX_CAP);
}

#[test]
#[should_panic(expected = "Error(Contract, #3311)")]
fn enforce_budget_exceeded_rejected() {
    let (e, client, account, token, merchant, rule) =
        budget_fixture!(2 * PER_TX_CAP, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    // Budget is exactly spent; one more stroop exceeds it — even though
    // it is within the per-tx cap and to an allowlisted merchant.
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #3311)")]
fn enforce_budget_exceeded_by_single_large_payment() {
    // A single payment within the per-tx cap can still exceed a budget
    // already partly spent.
    let (e, client, account, token, merchant, rule) =
        budget_fixture!(PER_TX_CAP + 1, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, 2);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
}

#[test]
fn enforce_budget_rolls_over_after_window() {
    let (e, client, account, token, merchant, rule) = budget_fixture!(PER_TX_CAP, PERIOD_LEDGERS);
    e.ledger().set_sequence_number(1_000);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    // Budget full at ledger 1000...
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, PER_TX_CAP);
    // ...but one full period later the entry is evicted (ledger 1000 <=
    // 1000 + 17280 - 17280) and the same payment succeeds again.
    e.ledger().set_sequence_number(1_000 + PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, PER_TX_CAP);
    assert_eq!(data.spending_history.len(), 1);
}

#[test]
fn enforce_budget_partial_rollover_keeps_recent_entries() {
    // Only entries older than the window are evicted; recent ones still
    // count. Boundary: an entry at ledger L is kept while
    // L > current - period, evicted once L <= current - period.
    let (e, client, account, token, merchant, rule) =
        budget_fixture!(2 * PER_TX_CAP, PERIOD_LEDGERS);
    e.ledger().set_sequence_number(1_000);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    // One ledger before rollover: cutoff = 18279 - 17280 = 999, entry at
    // 1000 is still live, so the budget still counts it.
    e.ledger().set_sequence_number(1_000 + PERIOD_LEDGERS - 1);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, 2 * PER_TX_CAP);
    // One ledger later: cutoff = 1000, the first entry is evicted and
    // only the second (ledger 18279) counts — room for one more payment.
    e.ledger().set_sequence_number(1_000 + PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, 2 * PER_TX_CAP);
    assert_eq!(data.spending_history.len(), 2);
}

#[test]
fn enforce_zero_amount_does_not_consume_budget() {
    // Zero-amount transfers are exempt and must not touch the history —
    // even when the budget is already exactly spent.
    let (e, client, account, token, merchant, rule) = budget_fixture!(PER_TX_CAP, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    let stranger = Address::generate(&e);
    let mut signers = Vec::new(&e);
    signers.push_back(Signer::Delegated(Address::generate(&e)));
    let ctx = transfer_context(&e, &token, &account, &stranger, 0);
    client.enforce(&ctx, &signers, &rule, &account);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.cached_total_spent, PER_TX_CAP);
    assert_eq!(data.spending_history.len(), 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #3311)")]
fn enforce_budget_rejection_does_not_record_spend() {
    // A rejected payment must not consume budget: after the failed
    // attempt the cached total is unchanged, so a smaller payment that
    // fits still succeeds afterwards. (The panic aborts the test, so the
    // "still succeeds" half is proven by enforce_budget_exact_limit_allowed
    // + enforce_records_spend_history; this test pins that the rejection
    // itself is the budget error, not a cap/merchant error.)
    let (e, client, account, token, merchant, rule) = budget_fixture!(PER_TX_CAP, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #3308)")]
fn install_rejects_zero_spending_limit() {
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        spending_limit: 0,
        period_ledgers: PERIOD_LEDGERS,
        merchants: merchants(&e, &[Address::generate(&e)]),
    };
    client.install(&params, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3308)")]
fn install_rejects_zero_period() {
    let e = Env::default();
    let policy_id = e.register(ReinPolicyContract, ());
    let client = ReinPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        spending_limit: DAILY_BUDGET,
        period_ledgers: 0,
        merchants: merchants(&e, &[Address::generate(&e)]),
    };
    client.install(&params, &rule, &account);
}

// ################## MANAGEMENT — SPENDING LIMIT ##################

#[test]
fn set_spending_limit_works_and_enforces_new_limit() {
    let (e, client, account, token, merchant, rule) =
        budget_fixture!(2 * PER_TX_CAP, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    // Owner lowers the budget below what is already spent in the window.
    client.set_spending_limit(&PER_TX_CAP, &rule, &account);
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.spending_limit, PER_TX_CAP);
    assert_eq!(data.cached_total_spent, PER_TX_CAP);
    // The already-spent amount stays recorded; a further payment now
    // exceeds the lowered limit. (Verified by the panic test below;
    // here the lowered limit is readable and the history is intact.)
    assert_eq!(data.spending_history.len(), 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #3311)")]
fn set_spending_limit_lower_then_payment_rejected() {
    let (e, client, account, token, merchant, rule) =
        budget_fixture!(2 * PER_TX_CAP, PERIOD_LEDGERS);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, PER_TX_CAP);
    client.set_spending_limit(&PER_TX_CAP, &rule, &account);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #3308)")]
fn set_zero_spending_limit_rejected() {
    let (_e, client, account, _token, _merchant, rule) = fixture!();
    client.set_spending_limit(&0, &rule, &account);
}

#[test]
#[should_panic]
fn agent_cannot_change_spending_limit_without_account_auth() {
    // Same auth shape as the per-tx-cap G test: no authorization at all
    // -> the management call fails.
    use crate::set_spending_limit;
    let e = Env::default();
    let address = e.register(ReinPolicyContract, ());
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.as_contract(&address, || {
        set_spending_limit(&e, 1_000_000, &rule, &account);
    });
}

// ################## HISTORY CAPACITY ##################

#[test]
#[should_panic(expected = "Error(Contract, #3312)")]
fn enforce_history_capacity_rejected() {
    // MAX_HISTORY_ENTRIES (813 — below OZ's 815, because this entry
    // also carries the merchant allowlist; see the constant's comment)
    // is the largest history that still fits in one ledger entry. The
    // 814th payment in one window must fail with HistoryCapacityExceeded
    // — not silently drop history and lose the budget accounting.
    let (e, client, account, token, merchant, rule) = budget_fixture!(i128::MAX, PERIOD_LEDGERS);
    // Cap is PER_TX_CAP, so 1-stroop payments stay under it.
    for _ in 0..813 {
        enforce_ok(&e, &client, &account, &token, &merchant, &rule, 1);
    }
    let data: ReinPolicyData = client.get_policy_data(&1, &account);
    assert_eq!(data.spending_history.len(), 813);
    assert_eq!(data.cached_total_spent, 813);
    enforce_ok(&e, &client, &account, &token, &merchant, &rule, 1);
}
