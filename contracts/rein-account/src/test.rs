//! Tests for the REIN account contract.
//!
//! Two layers:
//! 1. **Account management**: constructor creates the owner Default rule,
//!    agent rules can be added, management is auth-gated.
//! 2. **End-to-end `__check_auth`** (the strongest Phase 1 test): the real
//!    account contract with the REAL `rein-policy` and REAL
//!    `spending-limit-policy` contracts attached to the agent's
//!    `CallContract(USDC)` rule, driven through the SDK's
//!    `try_invoke_contract_check_auth` helper — the same entry point the
//!    Soroban host calls. This exercises behaviors A–F through the full
//!    authorization stack: rule selection, signer authentication, and both
//!    policies' `enforce()`.
//!
//! Auth mocking: `e.mock_all_auths()` is used, following OpenZeppelin's
//! own test pattern. It proves the *authorization logic* (which rule,
//! which policy, which error) — the live signature flow (real Ed25519
//! Delegated signer authorizing a real token transfer) is the Phase 1
//! testnet smoke test, not a unit test.

extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    symbol_short,
    testutils::{Address as _, Ledger},
    Address, Bytes, BytesN, Env, IntoVal, Map, String, Val, Vec,
};
use stellar_accounts::smart_account::{AuthPayload, ContextRuleType, Signer, SmartAccountError};

use rein_policy::{ReinPolicyContract, ReinPolicyParams};
use spending_limit_policy::{SpendingLimitPolicyContract, SpendingLimitPolicyContractClient};
use stellar_accounts::policies::spending_limit::SpendingLimitAccountParams;

use crate::{ReinAccountContract, ReinAccountContractClient};

const DAILY_BUDGET: i128 = 100_000_000; // 10 USDC (7 decimals)
const PER_TX_CAP: i128 = 10_000_000; // 1 USDC
const PERIOD_LEDGERS: u32 = 17_280; // ~24h

fn owner_signers(e: &Env, owner: &Address) -> Vec<Signer> {
    let mut s = Vec::new(e);
    s.push_back(Signer::Delegated(owner.clone()));
    s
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

/// Full end-to-end fixture: account with owner Default rule (id 0) and an
/// agent rule (id 1) carrying both real policies on the testnet-USDC-shaped
/// token address. Clients are built on demand from the stored addresses
/// (generated clients borrow the env, so they cannot be stored in this
/// struct).
struct E2E {
    e: Env,
    account_id: Address,
    spend_policy_id: Address,
    account: Address,
    token: Address,
    merchant: Address,
    agent: Address,
    agent_rule_id: u32,
}

fn e2e_fixture() -> E2E {
    let e = Env::default();
    e.mock_all_auths();
    // Use a realistic ledger height. The spending-limit policy evicts
    // entries at ledger <= current - period; at the test env's default
    // sequence (0) the cutoff is 0 and every entry is evicted on the next
    // call, so the budget would never accumulate. On a live network the
    // ledger is always far past the 17,280-ledger window.
    e.ledger().set_sequence_number(1_000_000);

    let rein_policy_id = e.register(ReinPolicyContract, ());
    let spend_policy_id = e.register(SpendingLimitPolicyContract, ());
    let owner = Address::generate(&e);
    let agent = Address::generate(&e);
    let token = Address::generate(&e);
    let merchant = Address::generate(&e);

    // Deploy the account: owner Default rule, no policies on it.
    let empty_policies: Map<Address, Val> = Map::new(&e);
    let account_id = e.register(
        ReinAccountContract,
        (owner_signers(&e, &owner), empty_policies),
    );
    let account_client = ReinAccountContractClient::new(&e, &account_id);

    // Agent rule: CallContract(token), agent signer, both policies.
    let mut agent_signers = Vec::new(&e);
    agent_signers.push_back(Signer::Delegated(agent.clone()));
    let rein_params = ReinPolicyParams {
        per_tx_cap: PER_TX_CAP,
        merchants: {
            let mut m = Vec::new(&e);
            m.push_back(merchant.clone());
            m
        },
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
    };
    let spend_params = SpendingLimitAccountParams {
        spending_limit: DAILY_BUDGET,
        period_ledgers: PERIOD_LEDGERS,
    };
    let mut policies: Map<Address, Val> = Map::new(&e);
    policies.set(rein_policy_id.clone(), rein_params.into_val(&e));
    policies.set(spend_policy_id.clone(), spend_params.into_val(&e));
    let rule = account_client.add_context_rule(
        &ContextRuleType::CallContract(token.clone()),
        &String::from_str(&e, "agent-usdc"),
        &None,
        &agent_signers,
        &policies,
    );

    E2E {
        e,
        account_id: account_id.clone(),
        spend_policy_id,
        account: account_id,
        token,
        merchant,
        agent,
        agent_rule_id: rule.id,
    }
}

impl E2E {
    fn account_client(&self) -> ReinAccountContractClient<'_> {
        ReinAccountContractClient::new(&self.e, &self.account_id)
    }

    fn spend_client(&self) -> SpendingLimitPolicyContractClient<'_> {
        SpendingLimitPolicyContractClient::new(&self.e, &self.spend_policy_id)
    }
    /// Runs the account's __check_auth for one transfer context, as the
    /// given signer under the given rule. Returns Ok(()) when the host
    /// would authorize the payment.
    fn check_auth(
        &self,
        signer: &Address,
        rule_id: u32,
        context: &Context,
    ) -> Result<(), Result<SmartAccountError, soroban_sdk::InvokeError>> {
        let mut signers: Map<Signer, Bytes> = Map::new(&self.e);
        signers.set(Signer::Delegated(signer.clone()), Bytes::new(&self.e));
        let mut rule_ids = Vec::new(&self.e);
        rule_ids.push_back(rule_id);
        let payload = AuthPayload {
            signers,
            context_rule_ids: rule_ids,
        };
        let mut contexts = Vec::new(&self.e);
        contexts.push_back(context.clone());
        let payload_hash = BytesN::from_array(&self.e, &[0u8; 32]);
        self.e.try_invoke_contract_check_auth::<SmartAccountError>(
            &self.account_id,
            &payload_hash,
            payload.into_val(&self.e),
            &contexts,
        )
    }

    fn transfer(&self, to: &Address, amount: i128) -> Context {
        transfer_context(&self.e, &self.token, &self.account, to, amount)
    }
}

// ################## ACCOUNT MANAGEMENT ##################

#[test]
fn constructor_creates_owner_default_rule() {
    let e = Env::default();
    e.mock_all_auths();
    let owner = Address::generate(&e);
    let empty_policies: Map<Address, Val> = Map::new(&e);
    let account_id = e.register(
        ReinAccountContract,
        (owner_signers(&e, &owner), empty_policies),
    );
    let client = ReinAccountContractClient::new(&e, &account_id);
    assert_eq!(client.get_context_rules_count(), 1);
    let rule = client.get_context_rule(&0);
    assert_eq!(rule.id, 0);
    assert!(matches!(rule.context_type, ContextRuleType::Default));
    assert_eq!(rule.signers.len(), 1);
    assert_eq!(rule.signers.get(0), Some(Signer::Delegated(owner)));
}

#[test]
fn add_agent_rule_gets_next_id() {
    let f = e2e_fixture();
    assert_eq!(f.agent_rule_id, 1);
    assert_eq!(f.account_client().get_context_rules_count(), 2);
    let rule = f.account_client().get_context_rule(&1);
    assert!(matches!(
        rule.context_type,
        ContextRuleType::CallContract(_)
    ));
    assert_eq!(rule.signers.len(), 1);
    assert_eq!(rule.policies.len(), 2);
}

#[test]
fn batch_add_signer_works_with_owner_auth() {
    let f = e2e_fixture();
    let extra = Address::generate(&f.e);
    let mut new_signers = Vec::new(&f.e);
    new_signers.push_back(Signer::Delegated(extra));
    f.account_client().batch_add_signer(&0, &new_signers);
    let rule = f.account_client().get_context_rule(&0);
    assert_eq!(rule.signers.len(), 2);
}

#[test]
#[should_panic]
fn batch_add_signer_requires_auth() {
    // Fresh env, no mock auths: management without the account's
    // authorization must fail.
    let e = Env::default();
    let owner = Address::generate(&e);
    let empty_policies: Map<Address, Val> = Map::new(&e);
    let account_id = e.register(
        ReinAccountContract,
        (owner_signers(&e, &owner), empty_policies),
    );
    let client = ReinAccountContractClient::new(&e, &account_id);
    let extra = Address::generate(&e);
    let mut new_signers = Vec::new(&e);
    new_signers.push_back(Signer::Delegated(extra));
    client.batch_add_signer(&0, &new_signers);
}

#[test]
#[should_panic]
fn upgrade_requires_auth() {
    // Fresh env, no mock auths: upgrade without the account's
    // authorization must fail. (The positive upgrade path — a new wasm
    // hash — is exercised live on testnet in Phase 1; it needs a real
    // deployed wasm hash, which the unit-test env cannot mint.)
    let e = Env::default();
    let owner = Address::generate(&e);
    let empty_policies: Map<Address, Val> = Map::new(&e);
    let account_id = e.register(
        ReinAccountContract,
        (owner_signers(&e, &owner), empty_policies),
    );
    let client = ReinAccountContractClient::new(&e, &account_id);
    let hash = BytesN::from_array(&e, &[1u8; 32]);
    client.upgrade(&hash, &owner);
}

// ################## END-TO-END __check_auth ##################

#[test]
fn check_auth_approved_payment_succeeds() {
    // Behavior A, through the full stack.
    let f = e2e_fixture();
    let ctx = f.transfer(&f.merchant.clone(), 500_000);
    let res = f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx);
    assert_eq!(res, Ok(()));
    // And the spend was actually recorded against the daily budget.
    let data = f
        .spend_client()
        .get_spending_limit_data(&f.agent_rule_id, &f.account);
    assert_eq!(data.cached_total_spent, 500_000);
}

#[test]
fn check_auth_unknown_merchant_rejected() {
    // Behavior B: rein-policy panics MerchantNotAllowed (#3302), which
    // fails the whole __check_auth invocation.
    let f = e2e_fixture();
    let stranger = Address::generate(&f.e);
    let ctx = f.transfer(&stranger, 500_000);
    let res = f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx);
    assert!(
        res.is_err(),
        "payment to unknown merchant must fail: {res:?}"
    );
}

#[test]
fn check_auth_over_cap_rejected() {
    // Behavior C: amount above the 1 USDC per-tx cap.
    let f = e2e_fixture();
    let ctx = f.transfer(&f.merchant.clone(), PER_TX_CAP + 1);
    let res = f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx);
    assert!(res.is_err(), "over-cap payment must fail: {res:?}");
}

#[test]
fn check_auth_over_budget_rejected() {
    // Behavior D: ten 1-USDC payments (each at the per-tx cap) exactly
    // fill the 10 USDC budget; the eleventh payment is over budget.
    // (A single payment can never exceed the budget without first
    // exceeding the per-tx cap — the budget is only reachable by many
    // small payments, which is exactly the agent-spending pattern.)
    let f = e2e_fixture();
    for _ in 0..10 {
        let ctx = f.transfer(&f.merchant.clone(), PER_TX_CAP);
        assert_eq!(
            f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx),
            Ok(())
        );
    }
    let ctx = f.transfer(&f.merchant.clone(), 1);
    let res = f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx);
    assert!(res.is_err(), "over-budget payment must fail: {res:?}");
}

#[test]
fn check_auth_budget_resets_next_window() {
    // Behavior D, second half: after the rolling window passes, the same
    // ten payments succeed again.
    let f = e2e_fixture();
    for _ in 0..10 {
        let ctx = f.transfer(&f.merchant.clone(), PER_TX_CAP);
        assert_eq!(
            f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx),
            Ok(())
        );
    }
    let start = f.e.ledger().sequence();
    f.e.ledger().set_sequence_number(start + PERIOD_LEDGERS);
    for _ in 0..10 {
        let ctx = f.transfer(&f.merchant.clone(), PER_TX_CAP);
        assert_eq!(
            f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx),
            Ok(())
        );
    }
}

#[test]
fn check_auth_disallowed_asset_rejected() {
    // Behavior E: the context targets a different token than the rule's
    // CallContract(token) — the rule cannot validate the context.
    let f = e2e_fixture();
    let other_token = Address::generate(&f.e);
    let ctx = transfer_context(&f.e, &other_token, &f.account, &f.merchant.clone(), 500_000);
    let res = f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx);
    assert!(res.is_err(), "disallowed-asset payment must fail: {res:?}");
}

#[test]
fn check_auth_after_revoke_rejected() {
    // Behavior F: the owner removes the agent rule; the same payment is
    // now rejected because no rule validates the context.
    let f = e2e_fixture();
    let ctx = f.transfer(&f.merchant.clone(), 500_000);
    assert_eq!(
        f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx),
        Ok(())
    );
    f.account_client().remove_context_rule(&f.agent_rule_id);
    let res = f.check_auth(&f.agent.clone(), f.agent_rule_id, &ctx);
    assert!(res.is_err(), "payment after revoke must fail: {res:?}");
}

#[test]
fn check_auth_wrong_signer_rejected() {
    // A signer that belongs to no selected rule cannot authorize.
    let f = e2e_fixture();
    let stranger = Address::generate(&f.e);
    let ctx = f.transfer(&f.merchant.clone(), 500_000);
    let res = f.check_auth(&stranger, f.agent_rule_id, &ctx);
    assert!(res.is_err(), "unauthorized signer must fail: {res:?}");
}

#[test]
fn check_auth_owner_default_rule_survives_agent_revoke() {
    // Behavior G, account level: after revoking the agent rule, the owner
    // can still manage the account through the Default rule.
    let f = e2e_fixture();
    f.account_client().remove_context_rule(&f.agent_rule_id);
    // remove_context_rule decrements the count (OZ storage.rs).
    assert_eq!(f.account_client().get_context_rules_count(), 1);
    let extra = Address::generate(&f.e);
    let mut new_signers = Vec::new(&f.e);
    new_signers.push_back(Signer::Delegated(extra));
    f.account_client().batch_add_signer(&0, &new_signers);
    let rule = f.account_client().get_context_rule(&0);
    assert_eq!(rule.signers.len(), 2);
}
