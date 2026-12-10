//! Tests for the spending-limit policy contract.
//!
//! Coverage map (brief behaviors):
//! * D — cumulative spend > daily budget -> rejected; budget resets
//!   correctly next window (`enforce_over_budget_rejected`,
//!   `enforce_exact_remaining_budget_succeeds`,
//!   `enforce_window_rollover_resets_budget`).
//!
//! Edge cases: zero/negative amounts, replay (two identical
//! authorizations are both charged — the second is NOT free),
//! concurrent payments racing the budget (the second sees the first's
//! spend, because each invocation reads live state), integer overflow at
//! i128::MAX (fails closed — see the test comment), install validation.
//!
//! This contract is a thin wrapper around OpenZeppelin's native
//! `spending_limit` library (stellar-accounts 0.8.0). These tests pin the
//! behavior REIN relies on; they are not a re-test of OZ's own suite
//! (e.g. the 815-entry history cap is covered by OZ's tests, not here).

extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    symbol_short,
    testutils::{Address as _, Events, Ledger},
    Address, Env, IntoVal, String, Vec,
};
use stellar_accounts::{
    policies::spending_limit::SpendingLimitAccountParams,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

use crate::{SpendingLimitPolicyContract, SpendingLimitPolicyContractClient};

const DAILY_BUDGET: i128 = 1_000_000; // 0.1 USDC (7 decimals)
const PERIOD: u32 = 100; // short period so rollover tests run fast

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

fn signers(e: &Env) -> Vec<Signer> {
    let mut s = Vec::new(e);
    s.push_back(Signer::Delegated(Address::generate(e)));
    s
}

macro_rules! fixture {
    () => {{
        let e = Env::default();
        // Realistic ledger height: the policy evicts entries at ledger <=
        // current - period, and at the test env's default sequence (0)
        // the cutoff is 0, so every entry would be evicted on the next
        // call and the budget would never accumulate. On a live network
        // the ledger is always far past the window.
        e.ledger().set_sequence_number(10_000);
        let policy_id = e.register(SpendingLimitPolicyContract, ());
        let client = SpendingLimitPolicyContractClient::new(&e, &policy_id);
        let account = Address::generate(&e);
        let token = Address::generate(&e);
        let merchant = Address::generate(&e);
        let rule = make_rule(&e, &token);
        e.mock_all_auths();
        let params = SpendingLimitAccountParams {
            spending_limit: DAILY_BUDGET,
            period_ledgers: PERIOD,
        };
        client.install(&params, &rule, &account);
        (e, client, account, token, merchant, rule)
    }};
}

#[test]
fn install_success() {
    // Note: `e.events().all()` returns only the LAST invocation's
    // events, so the install event must be asserted immediately after
    // install, before any other invocation.
    let e = Env::default();
    let policy_id = e.register(SpendingLimitPolicyContract, ());
    let client = SpendingLimitPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = SpendingLimitAccountParams {
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD,
    };
    client.install(&params, &rule, &account);
    assert_eq!(e.events().all().events().len(), 1);
    let data = client.get_spending_limit_data(&1, &account);
    assert_eq!(data.spending_limit, DAILY_BUDGET);
    assert_eq!(data.period_ledgers, PERIOD);
    assert_eq!(data.spending_history.len(), 0);
    assert_eq!(data.cached_total_spent, 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #3222)")]
fn install_rejects_zero_limit() {
    let e = Env::default();
    let policy_id = e.register(SpendingLimitPolicyContract, ());
    let client = SpendingLimitPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = SpendingLimitAccountParams {
        spending_limit: 0,
        period_ledgers: PERIOD,
    };
    client.install(&params, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3222)")]
fn install_rejects_zero_period() {
    let e = Env::default();
    let policy_id = e.register(SpendingLimitPolicyContract, ());
    let client = SpendingLimitPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = SpendingLimitAccountParams {
        spending_limit: DAILY_BUDGET,
        period_ledgers: 0,
    };
    client.install(&params, &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3227)")]
fn install_rejects_default_rule() {
    let e = Env::default();
    let policy_id = e.register(SpendingLimitPolicyContract, ());
    let client = SpendingLimitPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let mut rule = make_rule(&e, &token);
    rule.context_type = ContextRuleType::Default;
    e.mock_all_auths();
    let params = SpendingLimitAccountParams {
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD,
    };
    client.install(&params, &rule, &account);
}

// ################## BEHAVIOR D — DAILY BUDGET ##################

#[test]
fn enforce_within_budget_succeeds() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let ctx = transfer_context(&e, &token, &account, &merchant, 600_000);
    client.enforce(&ctx, &signers(&e), &rule, &account);
    let data = client.get_spending_limit_data(&1, &account);
    assert_eq!(data.cached_total_spent, 600_000);
    assert_eq!(data.spending_history.len(), 1);
}

#[test]
fn enforce_exact_remaining_budget_succeeds() {
    // Spend 600k, then exactly the remaining 400k: both succeed.
    // A further 1 stroop is then over budget.
    let (e, client, account, token, merchant, rule) = fixture!();
    let ctx1 = transfer_context(&e, &token, &account, &merchant, 600_000);
    client.enforce(&ctx1, &signers(&e), &rule, &account);
    let ctx2 = transfer_context(&e, &token, &account, &merchant, 400_000);
    client.enforce(&ctx2, &signers(&e), &rule, &account);
    let data = client.get_spending_limit_data(&1, &account);
    assert_eq!(data.cached_total_spent, DAILY_BUDGET);
}

#[test]
#[should_panic(expected = "Error(Contract, #3221)")]
fn enforce_over_budget_rejected() {
    // Spend 600k, then try 500k: 1,100,000 > 1,000,000 budget.
    let (e, client, account, token, merchant, rule) = fixture!();
    let ctx1 = transfer_context(&e, &token, &account, &merchant, 600_000);
    client.enforce(&ctx1, &signers(&e), &rule, &account);
    let ctx2 = transfer_context(&e, &token, &account, &merchant, 500_000);
    client.enforce(&ctx2, &signers(&e), &rule, &account);
}

#[test]
fn enforce_window_rollover_resets_budget() {
    // The window is rolling, not fixed: once the ledger advances past the
    // period, old entries are evicted and the full budget is available
    // again — no owner action needed.
    let (e, client, account, token, merchant, rule) = fixture!();
    let ctx = transfer_context(&e, &token, &account, &merchant, 600_000);
    client.enforce(&ctx, &signers(&e), &rule, &account);
    // Advance past the period (entries at ledger <= current - period are
    // evicted).
    let start = e.ledger().sequence();
    e.ledger().set_sequence_number(start + PERIOD);
    let ctx2 = transfer_context(&e, &token, &account, &merchant, DAILY_BUDGET);
    client.enforce(&ctx2, &signers(&e), &rule, &account);
    let data = client.get_spending_limit_data(&1, &account);
    assert_eq!(data.cached_total_spent, DAILY_BUDGET);
}

#[test]
fn enforce_budget_still_enforced_after_rollover() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let start = e.ledger().sequence();
    e.ledger().set_sequence_number(start + PERIOD);
    let ctx = transfer_context(&e, &token, &account, &merchant, DAILY_BUDGET + 1);
    // Over the (refilled) budget even in a fresh window.
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.enforce(&ctx, &signers(&e), &rule, &account);
    }));
    assert!(
        res.is_err(),
        "over-budget transfer in a fresh window must fail"
    );
}

// ################## EDGE CASES ##################

#[test]
fn enforce_zero_amount_always_allowed() {
    // Even with the budget fully spent, a zero transfer is permitted: it
    // moves no funds.
    let (e, client, account, token, merchant, rule) = fixture!();
    let ctx = transfer_context(&e, &token, &account, &merchant, DAILY_BUDGET);
    client.enforce(&ctx, &signers(&e), &rule, &account);
    let zero = transfer_context(&e, &token, &account, &merchant, 0);
    client.enforce(&zero, &signers(&e), &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3226)")]
fn enforce_negative_amount_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let ctx = transfer_context(&e, &token, &account, &merchant, -1);
    client.enforce(&ctx, &signers(&e), &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3223)")]
fn enforce_non_transfer_fn_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    let mut args = Vec::new(&e);
    args.push_back(account.clone().into_val(&e));
    args.push_back(100i128.into_val(&e));
    let ctx = Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("approve"),
        args,
    });
    let _ = merchant;
    client.enforce(&ctx, &signers(&e), &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3220)")]
fn enforce_not_installed_rejected() {
    let e = Env::default();
    let policy_id = e.register(SpendingLimitPolicyContract, ());
    let client = SpendingLimitPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let ctx = transfer_context(&e, &token, &account, &merchant, 100);
    client.enforce(&ctx, &signers(&e), &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3221)")]
fn replayed_authorization_is_charged_not_free() {
    // The same authorization context enforced twice is TWO payments, each
    // charged against the budget. Replay protection lives at the host
    // layer (auth nonce + signature expiration ledger); the policy's job
    // is to make sure a replayed transfer can never slip through for
    // free. 600k + 600k = 1.2M > 1M budget, so the second one fails.
    let (e, client, account, token, merchant, rule) = fixture!();
    let ctx = transfer_context(&e, &token, &account, &merchant, 600_000);
    client.enforce(&ctx, &signers(&e), &rule, &account);
    client.enforce(&ctx, &signers(&e), &rule, &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #3221)")]
fn second_payment_sees_first_payment() {
    // Two payments racing the budget: each invocation reads live state,
    // so the second one sees the first one's spend. Invocations are
    // atomic and ledger-ordered on-chain, which makes this sequential
    // model the correct one — there is no interleaving inside an
    // invocation.
    let (e, client, account, token, merchant, rule) = fixture!();
    let other_merchant = Address::generate(&e);
    let ctx1 = transfer_context(&e, &token, &account, &merchant, 600_000);
    client.enforce(&ctx1, &signers(&e), &rule, &account);
    let ctx2 = transfer_context(&e, &token, &account, &other_merchant, 600_000);
    client.enforce(&ctx2, &signers(&e), &rule, &account);
}

#[test]
#[should_panic]
fn extreme_values_fail_closed_on_overflow() {
    // KNOWN LIMITATION (upstream OZ code, not REIN's): `spending_limit`
    // computes `cached_total_spent + amount` with plain i128 addition.
    // With a limit near i128::MAX and a cached total near it, a further
    // large amount overflows the addition. In debug builds (cargo test)
    // and in REIN's release profile (overflow-checks = true) that panics
    // — fail-closed, the payment does not go through — but with an
    // arithmetic-overflow panic instead of `SpendingLimitExceeded`.
    // Realistic demo values (~1e8 stroops) are 30 orders of magnitude
    // away from this; the test pins the fail-closed behavior, not the
    // error code. See docs/ARCHITECTURE.md.
    let e = Env::default();
    // Realistic ledger height: at the default sequence 0, the first
    // entry is evicted on the next call and the overflow below never
    // triggers (same artifact as the fixture macro's comment).
    e.ledger().set_sequence_number(10_000);
    let policy_id = e.register(SpendingLimitPolicyContract, ());
    let client = SpendingLimitPolicyContractClient::new(&e, &policy_id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);
    let rule = make_rule(&e, &token);
    e.mock_all_auths();
    let params = SpendingLimitAccountParams {
        spending_limit: i128::MAX,
        period_ledgers: PERIOD,
    };
    client.install(&params, &rule, &account);
    let ctx1 = transfer_context(&e, &token, &account, &merchant, i128::MAX - 5);
    client.enforce(&ctx1, &signers(&e), &rule, &account);
    let ctx2 = transfer_context(&e, &token, &account, &merchant, 10);
    client.enforce(&ctx2, &signers(&e), &rule, &account);
}

#[test]
fn uninstall_then_enforce_rejected() {
    let (e, client, account, token, merchant, rule) = fixture!();
    client.uninstall(&rule, &account);
    let ctx = transfer_context(&e, &token, &account, &merchant, 100);
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.enforce(&ctx, &signers(&e), &rule, &account);
    }));
    assert!(res.is_err(), "enforce after uninstall must fail");
}
