# ARCHITECTURE — REIN (Agent Wallet with Real Limits)

## Actors

- **Owner** — human, passkey (WebAuthn) in the final product; a Delegated
  Ed25519 keypair in Phase 1/2 testnet demos (passkey wiring is Phase 5).
  The owner is the only actor that can change policy or revoke the agent.
- **Agent** — a restricted delegated signer (Ed25519 keypair, untrusted by
  design). It holds no funds and can only authorize `transfer` calls from
  the smart account, inside the policy.
- **Merchant** — an x402 / MPP endpoint (Phase 3). Receives USDC via the
  token contract's `transfer`.

## Components

```
Owner (passkey / Delegated key)
  └─ rein-account (C-address, OZ SmartAccount, stellar-accounts 0.8.0)
       ├─ Default rule: owner only, no policy — management only.
       │   add/remove rules, signers, policies; revoke; upgrade.
       │   MUST stay valid forever (see "Lockout" below).
       └─ Agent rule: CallContract(USDC SAC CBIELTK6…)
            ├─ Signer: agent Ed25519 key (External, Ed25519 verifier)
            │   — headless via Smart Account Kit signAuthEntryWithSigners (Phase 2)
            ├─ Policy 1 (native, deployed as spending-limit-policy):
            │   spending_limit { spending_limit: daily budget,
            │                    period_ledgers: 17280 } — ROLLING 24h window.
            │   Main rule only: it emits `spending_limit_enforced` in
            │   `enforce`, so it must stay off x402 rules (facilitators
            │   reject non-transfer events).
            └─ Policy 2 (custom, deployed as rein-policy v2):
                per-tx cap + merchant allowlist + asset check
                + rolling daily budget (v2 carries its own
                spending_limit/period_ledgers/history — the x402
                rule attaches ONLY this policy, no native one)
```

## Enforcement point (verified in Phase 0)

Enforcement happens in the Soroban runtime, inside the smart account's
`__check_auth`, at the moment a payment is authorized — not in the client
and not in the facilitator. Flow (`do_check_auth` in
`stellar-accounts 0.8.0`, `packages/accounts/src/smart_account/storage.rs`):

1. The client names `context_rule_ids` in `AuthPayload` (explicit selection
   prevents downgrade attacks).
2. The account validates each auth context against its rule and
   authenticates every signer (rejecting signers that belong to no selected
   rule).
3. **Then, for each matched rule, it calls every attached policy's
   `enforce()` in add order — all must succeed.** A panic in any policy
   fails the whole `__check_auth`, so the transaction never executes.

For x402 (Phase 3) the facilitator simulates the settlement transaction
before submitting; a policy denial surfaces there as a failed simulation /
`/verify` returning invalid, and **no on-chain transaction is created**.
Denied x402 attempts therefore have no tx hash — the dashboard records them
from facilitator/server responses, not from chain events.

## The custom policy: `rein-policy`

Implements `stellar_accounts::policies::Policy`
(`packages/accounts/src/policies/mod.rs`, OZ v0.8.0) with
`AccountParams = ReinPolicyParams`:

```rust
pub struct ReinPolicyParams {
    pub per_tx_cap: i128,          // max single transfer, smallest units
    pub merchants: Vec<Address>,   // allowlisted destination addresses
}
```

The policy contract follows the exact pattern of OZ's own example
(`examples/multisig-smart-account/spending-limit-policy/src/contract.rs`):
`#[contractimpl] impl Policy for ReinPolicyContract { enforce / install /
uninstall }` plus a second `#[contractimpl]` block with management
functions. The OZ example code is MIT-licensed; this contract is written
from the same public pattern with attribution in its file header.

### What `enforce` sees (verified from OZ v0.8.0 source, 2026-12-10)

`enforce` receives the full `soroban_sdk::auth::Context`. For a token
transfer it is `Context::Contract(ContractContext { contract, fn_name,
args, .. })` where `transfer(from, to, amount)` maps to
`args[0] = from`, `args[1] = to`, `args[2] = amount`. This is the same
shape the native `spending_limit` policy reads
(`packages/accounts/src/policies/spending_limit.rs`, `enforce()`), so the
merchant allowlist reads `args[1]` and the per-tx cap reads `args[2]`.

### `enforce` logic (panics = denial; a panic fails `__check_auth`)

1. `smart_account.require_auth()` — the policy only runs under the
   account's own authorization (mirrors all OZ policies).
2. Empty `authenticated_signers` → `NotAllowed`.
3. Context must be `Contract`, `fn_name` must be `"transfer"` — any other
   call under this rule is rejected (`NotAllowed`). This mirrors
   `spending_limit` ("Any other call under a rule with this policy is
   rejected").
4. **Asset check:** `context.contract` must equal the token address of the
   rule's `CallContract(token)` type. The rule already pins one token; the
   policy re-checks it so a misconfigured rule cannot smuggle another asset
   through. Mismatch → `AssetNotAllowed`.
5. Parse `from`/`to`/`amount` from args; unparseable args → `NotAllowed`.
6. `from` must equal `smart_account` — the policy only governs transfers
   *out of* the account it protects. (The token contract would also demand
   auth from `from`, so this is defense-in-depth, made explicit.)
7. `amount < 0` → `LessThanZero`. `amount == 0` → allowed and returns
   immediately (mirrors `spending_limit`: a zero transfer moves no funds).
8. `amount > per_tx_cap` → `PerTxCapExceeded`.
9. `to` not in `merchants` → `MerchantNotAllowed`.
10. Otherwise: extend the policy entry's TTL, emit `ReinPolicyEnforced`,
    return Ok.

### `install` / `uninstall`

- `install`: `smart_account.require_auth()`; the rule must be
  `CallContract(_)` (else `OnlyCallContractAllowed`, mirroring
  `spending_limit`); `per_tx_cap > 0` and at least one merchant (else
  `InvalidParams` — an empty allowlist would make the rule permanently
  unable to pay, which is a foot-gun at install time; a locked state is
  achieved by removing merchants later, explicitly); reject double-install
  (`AlreadyInstalled`); store `ReinPolicyData` in **persistent** storage
  keyed `(smart_account, context_rule.id)`; emit `ReinPolicyInstalled`.
- `uninstall`: `smart_account.require_auth()`; require installed (else
  `NotInstalled`); remove storage; emit `ReinPolicyUninstalled`. Note the
  OZ account calls uninstall via `try_uninstall`, so a panic there rolls
  back the policy's event while the account's `PolicyRemoved` event still
  fires — that is correct behavior per the OZ docs.

### Owner-only management (called through the account's `execute()`,
### i.e. under the owner's Default rule — the agent can never call these)

- `set_per_tx_cap(context_rule, smart_account, new_cap)` —
  `require_auth(smart_account)`, `new_cap > 0`, emits `ReinPolicyCapChanged`.
- `add_merchant(context_rule, smart_account, merchant)` — adds if absent
  (duplicate → `MerchantAlreadyListed`), emits `ReinPolicyMerchantAdded`.
- `remove_merchant(context_rule, smart_account, merchant)` — absent →
  `MerchantNotListed`, emits `ReinPolicyMerchantRemoved`.
- `get_policy_data(context_rule_id, smart_account) -> ReinPolicyData` —
  read-only view; extends TTL on read (mirrors `get_spending_limit_data`).

Behavior G (agent tries to change policy) is enforced by construction:
management functions require authorization from the smart account itself,
which is only satisfiable through a rule matching a call *to the account*
(the owner's Default rule). The agent's rule is `CallContract(token)` and
does not match calls to the account, so the agent cannot authorize them.

## Storage and TTL (verified from OZ v0.8.0 source, 2026-12-10)

- All policy state lives in **persistent** storage, keyed
  `(smart_account, context_rule_id)` — the same pattern as
  `spending_limit` (`SpendingLimitStorageKey::AccountContext(Address, u32)`).
- **Never Temporary storage** for policy/spend state: Temporary entries are
  permanently deleted at TTL 0; Persistent/Instance entries are archived
  (restorable) instead.
- TTL constants (mirroring OZ, `DAY_IN_LEDGERS = 17280`):
  `EXTEND_AMOUNT = 30 * 17280 = 518_400` ledgers (~30 days),
  `THRESHOLD = EXTEND_AMOUNT - 17280 = 501_120` ledgers. Every mutating
  call and every read extends the entry's TTL (bump-if-below-threshold).
- The OZ library manages TTL for temporary/persistent items but
  **deliberately does not manage instance-storage TTL** — that is the
  developer's job. This policy contract holds no instance storage of its
  own, so there is nothing to miss.
- Failure mode if TTL lapses anyway: a transaction touching an archived
  entry without it in the restore list fails during apply, before contract
  execution — payments fail **closed** (funds safe, demo broken until a
  restore happens). Since Protocol 23, archived entries are auto-restored
  when accessed via `InvokeHostFunctionOp` if included in the transaction's
  restore list (normally populated by RPC simulation), but restoration does
  **not** extend TTL.

## Events

| Event | Topics | Data |
|---|---|---|
| `ReinPolicyEnforced` | `smart_account` | `context_rule_id`, `merchant` (to), `amount`, `per_tx_cap` |
| `ReinPolicyInstalled` | `smart_account` | `context_rule_id`, `per_tx_cap`, `merchant_count` |
| `ReinPolicyUninstalled` | `smart_account` | `context_rule_id` |
| `ReinPolicyCapChanged` | `smart_account` | `context_rule_id`, `per_tx_cap` |
| `ReinPolicyMerchantAdded` | `smart_account` | `context_rule_id`, `merchant` |
| `ReinPolicyMerchantRemoved` | `smart_account` | `context_rule_id`, `merchant` |

## Error codes

Our range is **3300–3309**, chosen to not collide with OZ's
(SmartAccount 3000–3018, WebAuthn 3110–3119, SimpleThreshold 3200–3203,
WeightedThreshold 3210–3214, SpendingLimit 3220–3227):

| Code | Name | Meaning |
|---|---|---|
| 3300 | `NotInstalled` | No policy installed for (account, rule) |
| 3301 | `PerTxCapExceeded` | `amount > per_tx_cap` |
| 3302 | `MerchantNotAllowed` | `to` not in the merchant allowlist |
| 3303 | `AssetNotAllowed` | called contract is not the rule's token |
| 3304 | `NotAllowed` | Wrong function / unparseable args / no signers / `from` mismatch |
| 3305 | `LessThanZero` | Negative amount |
| 3306 | `OnlyCallContractAllowed` | Install on a non-`CallContract` rule |
| 3307 | `AlreadyInstalled` | Double install |
| 3308 | `InvalidParams` | `per_tx_cap <= 0` or empty merchant list |
| 3309 | `MerchantAlreadyListed` / `MerchantNotListed` | Add-duplicate / remove-absent |

## Daily budget: rolling, not fixed UTC

The native `spending_limit` policy tracks cumulative `transfer` amounts in
a **rolling ledger window**: entries with ledger `<= current_ledger -
period_ledgers` are evicted before each new transfer is evaluated
(`spending_limit.rs`, `cleanup_old_entries`). With
`period_ledgers = 17280` (~1 day at ~5s/ledger) the budget frees up as the
window rolls — there is no midnight-UTC reset. A fixed UTC window would
need a second custom policy keyed on `ledger.timestamp / 86400` and would
fight the native policy's semantics, so Phase 1 uses the rolling window
and documents it. Protocol 30 millisecond timestamps do not change this:
`env.ledger().timestamp()` still returns whole seconds.

History cap (native policy): at most **815 entries** (`MAX_HISTORY_ENTRIES`);
beyond that, transfers fail with `HistoryCapacityExceeded` until older
entries fall out of the window. 815/day is far above demo volume; the cap
is documented, not worked around.

## Replay, concurrency, overflow

- **Replay:** Soroban auth entries carry a host-enforced nonce and a
  `signatureExpirationLedger`; the OZ account binds the signature payload
  to the account address and the selected `context_rule_ids`
  (`AuthDigestPreimage`). A captured agent signature cannot be replayed
  against another account, after expiry, or under a different rule. The
  policy itself does not keep a nonce — replay protection is the host's
  job, and the policy's own accounting counts every executed transfer
  against the budget, so even a (hypothetical) replayed transfer would be
  charged twice, never free.
- **Concurrent payments racing the budget:** each `transfer` is authorized
  and executed atomically in ledger order; `enforce` reads the current
  cached total, checks, then appends — all inside one invocation. Two
  concurrent payments that together exceed the budget: the second one
  executed sees the first one's entry and is rejected. There is no
  check-then-act race *across* invocations because each invocation is
  atomic.
- **Integer overflow:** amounts are `i128`; `cached_total_spent + amount`
  is checked against `spending_limit` before the addition is stored, and
  all arithmetic uses checked/saturating ops where a wrap could occur
  (`saturating_sub` for the eviction cutoff, mirroring OZ). A test pins
  `i128::MAX` behavior (see `contracts/rein-policy/src/test.rs`).
- **Upgrade safety:** the account contract is upgradeable (OZ
  `Upgradeable`); upgrades require auth from the account itself (owner
  Default rule). The policy contract is intentionally **not** upgradeable
  in Phase 1 — a policy change means installing a new policy version on a
  new rule, never silently mutating the enforced code. (Phase 6 security
  review revisits this.)

## Lockout warning (from OZ docs — read before touching rules)

Management functions (add/update/remove rules, signers, policies) require
authorization from the account itself, via a `Default` rule or a
`CallContract` rule for the account's own address. **Once no valid rule
covers calls to the account, nothing can authorize a management function
again and the account is locked permanently.** Always keep a valid owner
`Default` rule. Revoke means removing the *agent's* rule/signer/policy —
never the owner's Default rule.

## What this does NOT protect against (threat model — honest)

- A compromised **owner** passkey/key: the owner can change or remove all
  limits. That is by design (the owner is the trust root).
- A merchant that is allowlisted and then turns malicious: the policy
  cannot judge a merchant's honesty, only its identity. Remove it from the
  allowlist (owner action) and it is blocked from then on.
- Bugs in the OZ contracts / SDK / relayer (unaudited integration software
  — see README warning) or in the Stellar network itself.
- The facilitator / merchant server lying about what was delivered after a
  successful payment: payment settlement is on-chain and verifiable; the
  *goods* are not.
- Price/decimal confusion: the policy enforces amounts in the token's
  smallest units. The demo uses testnet USDC (7 decimals); a merchant
  quoting a different token's units would be a merchant-side error the
  policy cannot detect.
