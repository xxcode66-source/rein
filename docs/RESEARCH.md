# RESEARCH.md — Agent Wallet with Real Limits (Stellar Hacks: Full Orbit)

**Date:** 2026-12-10 (Phase 0, research only)
**Mode:** Scratch only. No project code committed. No push before Dec 14, 2026.
**Scratch dir:** `~/workspace/stellar-agent-wallet-scratch/`
**Push target (user, 2026-12-10 21:18 WIB):** https://github.com/xxcode66-source/rein
— verified 2026-12-10 via GitHub API: public, empty (`size: 0`, no commits,
`ls-remote` returns nothing), `default_branch: main`, `created_at:
2026-12-10T14:17:52Z`, no license yet. Push auth caveat: the VM `gh` CLI is
logged in as Irgirival only; there is no login for @xxcode66-source (memory,
2026-12-05/06). Expect a PAT flow like the xxcode2/TOMBSTONE pushes — user
supplies it transiently, it is never saved, and it should be revoked after.
**Status file:** `STATUS.md` in this scratch dir.

## Verdict: CONDITIONAL GO

Technically feasible — the policy **can** enforce merchant allowlist + caps
on an agent signer — but Gate 0 has two decisions that only the owner can
make, and one blocker to clear before Dec 14:

1. **Novelty is the biggest risk, not feasibility.** The core idea is already
   shipped at least three times on Stellar mainnet (Eunomia, A-Identity,
   AgentWallet — see §7), plus LumenBro Agents and the JEV Policies PoC
   proving the exact OZ-smart-account + x402 combination on testnet. Innovation
   is 25/100. Our differentiator has to be the **OpenZeppelin smart-account /
   policy architecture itself** (passkey C-address account, agent as a
   restricted delegated signer, custom merchant-allowlist + per-tx-cap policy),
   plus honest prior-art citation in the README. Claiming novelty for
   "contract-enforced agent spending limits" would be false.
2. **Hackathon existence NOT VERIFIED.** No DoraHacks "Stellar Hacks: Full
   Orbit" listing was found in three searches (Stream D). Dates (Dec 14–29),
   scoring (30/25/25/20), rules and the "already built a lot" list in the
   brief are all **not verified** from an official page. Do not start Phase 1
   commits on Dec 14 until the official DoraHacks URL is in hand.
3. **Biggest technical risk (Phase 3): hosted x402 facilitator fee ceiling.**
   A smart-account `__check_auth` needs ~310k–5.73M stroops (JEV finding);
   the default facilitator bid is 50,000. Whether the hosted OZ Channels
   facilitator raises its ceiling for contract-account payers is **not
   verified**. Mitigations exist (pre-pay TTL rent, self-host the OZ plugin
   with a raised ceiling, or MPP charge where our server sets the fee) — but
   this must be tested live in Phase 2/3, not assumed.

If the owner accepts (1) and clears (2), the project is a GO on the
architecture in §8. If not, the fallback is Price Guard (§10) — no work on
it has started.

---

## 1. Can a spending-limit / allowlist policy attach to an agent signer?

**Yes — via OpenZeppelin Contracts for Stellar + Smart Account Kit. Exact
interface verified from docs, not memory.**

### 1.1 Framework

> "Smart Accounts are contract based wallets made for flexible and
> programmable authorization. This framework takes a context-centric approach,
> separating three distinct concerns: who is allowed to sign (signers), what
> they are allowed to do (scope/context rules), and how those permissions are
> enforced (policies). The initial release includes policies for multisig and
> spending limits."
— https://developers.stellar.org/docs/tools/openzeppelin-contracts, L80–83

> "The `accounts` package provides a comprehensive smart account framework,
> enabling programmable authorization."
— https://docs.openzeppelin.com/stellar-contracts/accounts/smart-account, L7–8

> "Smart Account Kit: deploys and drives OpenZeppelin Smart Account contracts,
> where authorization runs through context rules, signers, and policies.
> Reach for it when you want thresholds, spending limits, or other
> policy-driven rules. Supports passkey (WebAuthn), Ed25519, and policy
> signers."
— https://developers.stellar.org/docs/build/guides/contract-accounts/smart-wallets, L65–67

- Repo: https://github.com/OpenZeppelin/stellar-contracts
- Smart-account crate: **`stellar-accounts`** (v0.8.0 in the docs' pin set).
  Other crates in the same set are also `=0.8.0`.
  Source: https://docs.openzeppelin.com/stellar-contracts/get-started, L83–96
- Kit repo: https://github.com/stellar/smart-account-kit — "TypeScript SDK for
  OpenZeppelin Stellar smart accounts with passkeys, multi-signers,
  authorization policies, and fee-sponsored transactions." Apache-2.0.
  Install (README L329–344): `pnpm add smart-account-kit
  @stellar/stellar-sdk@^17.4.0`, Node >= 22.12.0. npm version **not verified**
  from the README (secondary source claims v0.8.0 — verify with
  `npm view smart-account-kit version` in Phase 1).

### 1.2 The `Policy` trait (exact)

Source: https://docs.openzeppelin.com/stellar-contracts/accounts/policies, L15–71

```rust
pub trait Policy {
    type AccountParams: FromVal<Env, Val>;
    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    );
    fn install(
        e: &Env,
        install_params: Self::AccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    );
    fn uninstall(
        e: &Env,
        context_rule: ContextRule,
        smart_account: Address,
    );
}
```

Rules: `enforce()` both validates and applies state changes and **must panic
on failure** (authorization then fails, tx reverts). A rule may have **up to
5 policies, executed in add order, all must succeed**. Stateful policies must
segregate storage by both smart-account address AND context-rule ID, and must
call `require_auth` from the smart account in install/enforce/uninstall.
Management fns on the account: `add_policy(context_rule_id, policy,
install_param)`, `remove_policy(context_rule_id, policy_id)`, plus
`add_context_rule`, `add_signer`, `remove_context_rule`, `remove_signer`,
`update_context_rule_valid_until`, etc.
(source: same page L157–191; docs.rs `stellar-accounts` all-items list L162–214)

Context rules (https://docs.openzeppelin.com/stellar-contracts/accounts/context-rules):
types `Default`, `CallContract(Address)`, `CreateContract(BytesN<32>)`,
`CreateContractExternalRef(Address, String)`; each rule has a unique ID, name
(max **20 bytes**), optional `valid_until` **ledger sequence** expiry, max
**15 signers** per rule, max **5 policies** per rule. Rules are **not
auto-discovered**: clients specify `context_rule_ids` in `AuthPayload`
(explicit selection prevents downgrade attacks). **Lockout warning:** always
keep a valid owner `Default` rule — once no valid rule covers calls to the
account itself, management functions can never be authorized again and the
account is locked permanently.

Signers: `Delegated(G-address)` (native `require_auth`) or
`External(verifier, keyData)` (verifier contract validates). Passkeys are
`External` against the WebAuthn verifier (secp256r1); Ed25519 keys are
`External` against the Ed25519 verifier.

### 1.3 Native `spending_limit` policy (exact)

Only **three** policies ship in the library
(https://docs.openzeppelin.com/stellar-contracts/accounts/policies, L218–290):
`simple_threshold`, `weighted_threshold`, `spending_limit`.

```rust
use stellar_accounts::policies::spending_limit::SpendingLimitAccountParams;
SpendingLimitAccountParams { spending_limit: i128, period_ledgers: u32 }
// example: spending_limit: 10_000_000 /* 10 XLM in stroops */, period_ledgers: 17280 /* ~1 day */
```
Source: https://docs.openzeppelin.com/stellar-contracts/accounts/agent-wallet, L98;
https://docs.rs/stellar-accounts/latest/stellar_accounts/policies/spending_limit/index.html, L48–56

Semantics: "Tracks cumulative spending of `transfer` calls within a **rolling
window** and rejects transactions that would exceed the configured limit.
Entries older than the window are evicted before each new transfer is
evaluated." Eviction: entries with ledger `<= current_ledger -
period_ledgers` are evicted. "Any other call under a rule with this policy is
rejected." "Can only be installed on a `CallContract` context rule, which
names the token it limits; installing it on any other rule fails with
`OnlyCallContractAllowed`." "Zero-amount transfers move no funds and are
always permitted." History capped at **815 entries** (`MAX_HISTORY_ENTRIES`);
beyond that, further transfers fail with `HistoryCapacityExceeded` until older
entries fall out. Read: `stellar contract invoke --id <spending_limit> --
get_spending_limit_data --context_rule_id 1 --smart_account <wallet>`.
Over-limit rejection observed end-to-end: `SpendingLimitExceeded`
(`Error(Contract, #3221)`) inside `__check_auth`
(agent-wallet page L277–284). Kit error registry covers SpendingLimit codes
3220–3227 (individual names beyond #3221 **not verified**).

Stored data:
```rust
pub struct SpendingLimitData {
    pub spending_limit: i128,
    pub period_ledgers: u32,
    pub spending_history: Vec<SpendingEntry>, // (amount, ledger) entries
    pub cached_total_spent: i128,
}
```

### 1.4 Native vs custom — verdict table

| Requirement | Verdict | Evidence |
|---|---|---|
| Daily budget / window | **Native, but rolling ledger window, NOT a fixed UTC calendar day** | `spending_limit` + `period_ledgers` (17280 ≈ 1 day). A fixed UTC window needs a custom policy keyed on `ledger.timestamp / 86400`. Protocol 30 ms timestamps do not change this — the native policy counts **ledgers**, not timestamps. |
| Per-transaction cap | **Custom** (no separate native parameter) | Native params are only `{ spending_limit, period_ledgers }` — no `per_tx_cap` field. Implement as a second custom `Policy` on the same rule (max 5/rule, all must pass), or one combined custom policy. |
| Merchant / destination allowlist | **Custom** | No allowlist policy ships. Stellar's guidance: "Keep allowed destination addresses or contract IDs in storage. Inspect both the root invocation and any subinvocations in `auth_context` before approving so nested calls cannot bypass the list." — https://developers.stellar.org/docs/build/guides/contract-accounts/advanced-patterns, L15–19. **Not verified:** how much of `auth_context` (function name, args, `to` address) is visible inside an OZ `Policy::enforce(Context, …)` — read the `Context` struct from source before designing the custom policy. |
| Asset allowlist | **Partially native via rule scoping** | One `CallContract(token)` rule per allowed token; `spending_limit` can only attach to such a rule, so it inherently pins one token. No single multi-asset allowlist primitive. A disallowed asset has no matching agent rule, so auth fails — must be demonstrated; each allowed token needs its own rule + policy instance. |
| Revoke agent access | **Native mechanism, no single `revoke` fn** | Owner (via `Default` rule) calls `remove_context_rule(rule_id)` / `remove_signer(...)` / `remove_policy(...)`, or `update_context_rule_valid_until(...)` to expire it. Kit wraps as `kit.rules.remove(id)` and `kit.signers.remove(ruleId, signer)`. Agent rule's own `valid_until` is a built-in time-boxed revoke. **Not verified:** whether `remove_context_rule` calls each attached policy's `uninstall()` to clean spending history. |
| Agent cannot change its own limits | **Native, by construction** | Management fns require self-authorization via a rule matching a call to the account itself; the agent's rule is `CallContract(token)`, which does not match calls to the account. Agent Wallet page: "It can't change the account's rules." (L124–126). |

**Design consequence:** OZ account + native `spending_limit` (rolling budget,
one rule per token) + **one custom policy** implementing per-tx cap + merchant
allowlist (+ optionally asset check), attached alongside the spending-limit
policy on each agent rule. That custom policy is the project's main original
contract work. The official Agent Wallet walkthrough
(https://docs.openzeppelin.com/stellar-contracts/accounts/agent-wallet) builds
exactly this core: owner `Default` rule + agent `CallContract(token)` rule
with Ed25519 verifier + spending-limit policy (`spending_limit 500000000`,
`period_ledgers 17280`, `valid_for_ledgers 120960`): "The agent can only call
the token, only until `valid_until`, and only up to the limit."

### 1.5 Smart Account Kit — what it exposes (exact)

```typescript
import { SmartAccountKit, IndexedDBStorage } from 'smart-account-kit';
const kit = new SmartAccountKit({
  rpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: 'Test SDF Network ; September 2015',
  accountWasmHash: 'YOUR_ACCOUNT_WASM_HASH',
  webauthnVerifierAddress: 'CWEBAUTHN_VERIFIER_ADDRESS',
  relayerUrl: 'https://my-relayer-proxy.example.com',
  storage: new IndexedDBStorage(),
});
const restored = await kit.connectWallet();
const { contractId, credentialId } = await kit.createWallet('My App', 'user@example.com', { autoSubmit: true });
const result = await kit.transfer('CTOKEN...', 'GRECIPIENT...', 100);
```
(README L350–406, L680–722.) `createWallet`, `connectWallet`, `disconnect`,
`transfer(tokenContract, recipient, amount, options?)` — "Passkey token
transfer (signed as a direct token invocation, so token-scoped context rules
and their policies apply)". `sign`/`signAndSubmit` for non-admin flows;
`signAdmin`/`signAndSubmitAdmin` for rule/signer/policy/upgrade changes;
`execute`/`executeAndSubmit` for smart-account-mediated calls; `upgrade`;
`fundWallet` via Friendbot (testnet only).

Sub-managers: `kit.signers` (`addPasskey`, `addDelegated`, `addBatch`,
`idOf`, `remove`); `kit.rules` (`add`, `count`, `get`, `list`, `getAll`,
`remove`, `updateName`, `updateExpiration`); `kit.policies` (`add(contextRuleId,
policyAddress, installParams /* xdr.ScVal */)`, `idOf`, `remove`) — "Use
`kit.convertPolicyParams(type, params)`… or pass a raw `xdr.ScVal` for a
custom policy" — **this is the custom-policy attach path**; `kit.credentials`;
`kit.multiSigners` ("Any Ed25519 or delegated signer requires
`kit.multiSigners`"); `kit.externalSigners` (`addFromSecret`,
`addEd25519FromSecret`, … — "stored in memory only and are never persisted");
`kit.policyClients` (`threshold`, `weighted`, `spendingLimit` →
`getSpendingLimitData(ruleId)` / `setSpendingLimit(2_000_000_000n, rule)`).
Constants: `LEDGERS_PER_HOUR` 720, `LEDGERS_PER_DAY` 17280,
`LEDGERS_PER_WEEK` 120960; `MAX_SIGNERS` 15, `MAX_POLICIES` 5,
`MAX_NAME_SIZE` 20. Error decoding: `decodeContractError('HostError:
Error(Contract, #3221)')` → `SpendingLimitExceeded`.

**Headless agent signing (Phase 2 / x402):**
> "Use `signAuthEntryWithSigners` when a third party settles the transaction,
> such as an x402 facilitator, a relayer, or a multi-party coordinator. It
> signs one `SorobanAuthorizationEntry` with local signers and returns the
> signed entry. It does not need a browser, a passkey, a connected
> `SmartAccountKit`, or an RPC connection." — README L1273–1277

```typescript
import { Ed25519Signer, KNOWN_AUTH_DIGEST_SCHEMES, signAuthEntryWithSigners } from 'smart-account-kit';
const signer = Ed25519Signer.fromSecret(process.env.AGENT_SECRET!, ed25519VerifierAddress);
const signed = await signAuthEntryWithSigners(entry, [signer], {
  networkPassphrase: Networks.TESTNET,
  authDigestScheme: KNOWN_AUTH_DIGEST_SCHEMES[walletWasmHash],
  contextRuleIds: [usdcRuleId],
  expiration: latestLedger + 100,
});
await facilitator.settle(signed.toXdr('base64'));
```
(README L1281–1325.) The README's own comment describes exactly our setup:
"add this key as an External signer on a `CallContract(USDC)` rule, and attach
a `spending_limit` policy to that rule."

**Auth digest — version coupling (must verify live):** v0.8.0 digest is
`sha256(XDR(AuthDigestPreimage { account, signature_payload,
context_rule_ids }))` ("preimage-v1"); earlier builds used a legacy concat
digest. "v0.8.0 changed the digest… Clients written for v0.7.x compute the
previous digest and can't authorize a v0.8.0 account." New wallets should use
the stellar-accounts v0.8.0 account build
`c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1` and v0.8.0
policies (README L410–412). **Discrepancy:** the Agent Wallet page says
"For `smart-account-kit`, v0.7.3 and v0.8.0 support is in review in PR #17"
while the kit README already documents v0.8.0 support — one is stale; verify
by installing the kit and checking `KNOWN_AUTH_DIGEST_SCHEMES` / CHANGELOG.

### 1.6 Audit status

- **Contracts (audited, with scope caveats):** "OpenZeppelin Stellar Contracts
  is a collection of audited contracts… All contracts and extensions are
  audited by OpenZeppelin's security team… Additional formal verification is
  being completed by Certora."
  (https://developers.stellar.org/docs/tools/openzeppelin-contracts, L12–14).
  "Check the audit reports for what each release covers. The examples are
  starting points, not production deployments."
  (https://docs.openzeppelin.com/stellar-contracts/get-started, L54–58).
  Which releases the audit reports actually cover was **not yet checked**.
- **SDK / demo / relayer / indexer (NOT audited — quote this in the README):**
  > "**Unaudited integration software.** This SDK, demo, relayer proxy, and
  > indexer integration have not received an independent third-party security
  > audit. Defects can cause unauthorized transactions, loss of access, or
  > permanent asset loss. The underlying OpenZeppelin Stellar contracts have a
  > separate audit with a different scope. The deployed artifacts (v0.8.0 set,
  > Protocol 27 set) use later source revisions than that audit scope. Do not
  > store or control assets you cannot afford to lose."
  > — https://github.com/stellar/smart-account-kit, README "Security status", L239–251
- The Agent Wallet page's hand-rolled signer is likewise "a minimal demo for
  testnet, not a reviewed wallet."

### 1.7 Version conflict (resolve in Phase 1, in scratch first)

The brief pins Soroban Rust SDK 30.0.0 / CLI 30.0.1, but the OZ docs pin
`soroban-sdk =28.0.0` with `stellar-* =0.8.0` and say "Pin exact versions…
minor versions can include breaking changes"
(https://docs.openzeppelin.com/stellar-contracts/get-started, L79). **Not
verified** whether `stellar-accounts 0.8.0` builds under soroban-sdk 30. Do
not assume it; test `stellar contract build` with both pins in scratch before
committing. Also: "don't use anything older than `0.7.3`" (advisory, same
page L60).

---

## 2. Delegated auth (Protocol 27 "Zipper", CAP-71) — how it applies to the agent key

Sources: https://stellar.org/blog/foundation-news/stellar-zipper-protocol-27-upgrade-guide;
https://developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth
(updated 2026-12-01); js-stellar-sdk Protocol 27 migration guide
(https://github.com/stellar/js-stellar-sdk/blob/HEAD/docs/migration/protocol-27-soroban-auth.md).

**Mechanism.** CAP-71 adds two host functions callable **only inside a custom
account's `__check_auth`** (calling either outside panics):
- `delegate_account_auth` (SDK: `env.custom_account().delegate_auth(&address)`)
  — forwards the current authorization context to the given address. Unlike
  `require_auth`, it does **not** start a new contract invocation and does
  **not** require a separate auth entry for the delegate.
- `get_delegated_signers_for_current_auth_check` (SDK:
  `get_delegated_signers() -> Vec<Address>`) — returns the delegate addresses
  the user attached to the transaction's auth entry.

New credential type `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES` bundles all
delegated signers and their (potentially nested) signatures into a **single**
authorization entry; delegation is nestable recursively. The signature payload
uses the new `ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS` envelope,
which binds the payload to the top-level account address, preventing
cross-account signature replay. Companion change CAP-71-02 adds
`SOROBAN_CREDENTIALS_ADDRESS_V2`; the old V1 type remains valid with no
deprecation date, but V2 is the default from simulation/`authorizeInvocation()`
in SDK v17.

**Reference implementation.** The official `modular_account` example
(soroban-examples) is the exact pattern for our agent key: a `ModularAccount`
contract that verifies no signature itself (`type Signature = ()`) and stores
one persistent-storage entry per allowed signer
(`ModularAccountDataKey::Signer(Address)` → `()`). In `__check_auth` it (1)
rejects an empty delegate list, (2) validates **every** attached delegate is
registered, then (3) forwards to each. The docs explicitly warn the returned
delegate list is **unsanitized user input** — the contract must verify each
one is registered. Failed `__check_auth` surfaces to the caller only as
generic `Error(Auth, InvalidAction)`; the contract's own error code is visible
only in diagnostic events.

**Application to the agent key:**
- **Yes, an agent key can act for the smart account**: register the agent's
  address (G-address or another contract) as a delegate signer; the agent
  signs the auth entry and the account forwards `__check_auth` to it. This is
  the intended use case ("delegated signing keys, modular multisig").
- **Expiry is per-authorization, not per-delegate-registration.** Each
  `SorobanAddressCredentials` carries a `signatureExpirationLedger`; the signer
  authorizes "until a particular ledger sequence is reached"
  (`validUntilLedgerSeq`, exclusive). There is **no protocol-level expiry or
  scope on the delegate registration itself** — the stored `Signer(Address)`
  entry persists until the owner removes it. Long-lived delegation therefore
  depends on (a) short `signatureExpirationLedger` values chosen by the client
  at signing time, and (b) the owner revoking the registration on-chain.
- **Scope is the account contract's job, not the protocol's.** CAP-71
  delegates the whole `__check_auth`; it does not scope *which* functions a
  delegate may call. Per-function/per-contract scoping must be implemented in
  our contract logic (e.g. only forward to the agent delegate when the
  authorized invocation is our policy contract's `pay` function), or enforced
  downstream by the policy contract checking `require_auth` caller identity.
  **Not verified:** the exact SDK API for reading auth contexts inside
  `__check_auth` beyond `get_delegated_signers()` — read the `CustomAccount`
  API docs on docs.rs during Phase 1.
- **Replay protection:** all delegate signatures commit to the same payload
  bound to the top-level account address, and each auth entry carries a nonce.
  Combined with per-entry expiry, a captured agent signature cannot be
  replayed against another account or after expiry. **Not verified** from an
  official doc in this pass: whether the nonce is per-account or per-delegate.

Note: the OZ smart-account model (§1) already gives us the agent-signer
mechanism we need (External/Delegated signer on a `CallContract` rule). CAP-71
delegated auth is the underlying protocol primitive and an alternative
architecture — it is **not** required on top of the OZ account, and mixing the
two without a design decision would add complexity. Phase 1 decision: build on
OZ signers/rules/policies; use CAP-71 only if the OZ `Context` turns out not
to expose the invocation args the custom allowlist policy needs.

---

## 3. x402 on Stellar — in detail

Sources: https://developers.stellar.org/docs/build/agentic-payments/x402;
https://developers.stellar.org/docs/build/agentic-payments/x402/built-on-stellar;
https://developers.stellar.org/docs/tools/cli/agent-cli/guides/pay-for-apis-x402;
https://github.com/stellar/stellar-dev-skill/blob/HEAD/skills/agentic-payments/x402.md.

### 3.1 Flow

"On Stellar, x402 works with Soroban authorization so that clients can pay
for API requests via signed auth entries" (x402 page, L10–12). Built-on-Stellar
facilitator page, 5-step flow (L59–67):
1. Client requests the resource.
2. Server responds `402 Payment Required` with a `PAYMENT-REQUIRED` header
   containing payment instructions (price, network, facilitator URL).
3. Client signs a Soroban authorization entry and resubmits with a
   `PAYMENT-SIGNATURE` header.
4. Facilitator verifies and settles the payment on-chain.
5. Server returns the resource with a `PAYMENT-RESPONSE` header confirming
   settlement.

### 3.2 Exact 402 response contents

The CLI x402 guide is the most precise official source (L25–28):
- **The terms arrive as base64 JSON in the `payment-required` response
  header, not in the body, which is literally `{}`.**
- It "names the asset as a `C…` address, the amount in the token's smallest
  unit, the recipient, and the network as a CAIP-2 string such as
  `stellar:testnet`".
- Amounts are in the token's smallest unit; "Read the decimals with `stellar
  token decimals --id <ASSET>` before converting the amount: do not assume 7".

Server pricing config (SDF skill L145–161): `accepts: { scheme: "exact",
price: "$0.001", network: NETWORK, payTo: <G… recipient> }`. Price supports
human-readable `"$0.001"` (SDK converts, assumes USDC on Stellar) or explicit
`{ amount, asset: <SEP-41 contract address> }` in base units (USDC has 7
decimals, so 1 USDC = 10,000,000). Scheme is `exact`, x402 version is v2.
**Not verified:** the full verbatim v2 `PaymentRequirements` JSON schema
field-by-field from the x402 spec itself — the field list above is assembled
from Stellar docs/SDK sources.

### 3.3 What the client signs

"The key Stellar difference: clients sign **auth entries**, not full
transaction envelopes. The facilitator assembles the transaction, pays fees,
and submits. Clients need zero XLM." (SDF skill, L42–43, L678–679). The
authorization entry contains (built-on-stellar L94–112): **Contract ID**: the
USDC token contract; **Function**: `transfer`; **Arguments**: `from` (payer),
`to` (recipient), `amount`; **Expiration** (ledger-based: "Auth entries
include a `max_ledger` bound. Use `latestLedger + 12` (~1 minute at
5s/ledger)", SDF skill L690).
Client SDK: `createEd25519Signer(secretKey, network)` from `@x402/stellar`
implements SEP-43 `SignAuthEntry` + `SignTransaction`;
`wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network, client: new
ExactStellarScheme(signer) }] })` from `@x402/fetch` handles 402 negotiation.
Server SDK: `@x402/express` `paymentMiddleware` + `x402ResourceServer` +
`ExactStellarScheme` from `@x402/stellar/exact/server`, with
`HTTPFacilitatorClient` from `@x402/core/server`. **Only the `exact` scheme
is implemented for Stellar** — no `upto` Stellar scheme.

### 3.4 Who submits / settlement, and the facilitator's verification

"The facilitator verifies and settles the payment on-chain via the
OpenZeppelin Relayer" (built-on-stellar L71–72, L88–92). Verification steps
(L76–86): (1) validates x402 protocol version, scheme, network; (2) decodes
the tx XDR and checks it is an `invokeHostFunction` calling `transfer`; (3)
confirms amount and recipient match the payment requirements; (4) verifies the
authorization entries are properly signed by the payer; (5) **simulates the
transaction on-chain to confirm it will succeed.** Settlement: "the facilitator
submits the payment on-chain via the OpenZeppelin Relayer and returns
confirmation to the server." Settlement takes "~5-second finality". A sponsored
settlement appears on-chain as a fee bump wrapping the invocation: outer
`fee_charged` set, inner `"fee_charged":"0"`, with
`tx_fee_bump_inner_success` + successful `invoke_host_function` (CLI guide
L60–63).

### 3.5 WHERE policy can be enforced — the key finding

**Enforcement point is the Soroban runtime at settlement, not the facilitator
and not the client.** The facilitator's step 5 (simulation) is where a policy
denial surfaces: if the smart account's `__check_auth` rejects the transfer
(over cap / unknown merchant / revoked signer), simulation fails and `/verify`
returns invalid. LumenBro states this explicitly: "The facilitator is a
neutral relay — it doesn't need to understand smart wallets or signer types.
It receives pre-signed auth entries, rebuilds the TX, and submits. **The
Soroban runtime calls `__check_auth` on your wallet contract
transparently**" (agents.lumenbro.com/docs, L284–285). Consequences:
- **Client-side policy checks are optional UX only** (pre-flight: show
  remaining budget, refuse to sign obviously-over-limit payments). They are
  not security.
- **Facilitator-side policy is not available**: the facilitator only checks
  version/scheme/network, XDR shape (`invokeHostFunction` → `transfer`),
  amount/recipient match, auth-entry signatures, and simulation success. It
  cannot see or enforce our daily budget / merchant allowlist — unless we
  self-host the OZ plugin and fork its verify logic (out of scope for Phase 3).
- **Contract-side (`__check_auth` + policy) is the only on-chain enforcement
  point**, and it is exercised on every x402 settlement because the facilitator
  must simulate/submit a real `transfer` invocation from the smart account.
  A denied attempt therefore appears as: `/verify` → `isValid: false` (exact
  error string **not verified**), and no on-chain tx. **Demo implication:
  "denied" x402 attempts will generally produce no tx hash**, only a
  facilitator verification failure; the dashboard must record these from the
  facilitator/server response, not from chain events.
- The merchant allowlist maps naturally onto this point: the auth entry's `to`
  (recipient) is fixed by the 402 challenge, and `__check_auth` sees the full
  invocation (contract + function + args), so the policy can compare `to`
  against the allowlist before approving. The per-tx cap and daily budget
  likewise read the `amount` arg.

### 3.6 Can a smart-account / passkey signer with policy pay x402?

**Yes — demonstrated in the wild by two independent third-party projects, but
NOT by any official SDF doc or sample.** This is the most important finding
of this stream.

- **LumenBro Agents** (live product, overlap warning): "Give your AI agent a
  self-custodial wallet with on-chain spend limits. The SDK handles x402
  payments automatically" (agents.lumenbro.com/docs, L2). Wallet = Stellar
  smart account (C-address) secured by passkey; agent signers are Ed25519 or
  P-256 keys "each gated by a daily spend policy" (L9–15). "Every transfer is
  gated by `__check_auth` which validates the signer's key + spend policy"
  (L24–27); policies are "On-chain ExternalValidatorPolicy contracts that
  enforce daily USDC limits. Checked on every `transfer()` and `approve()`"
  (L34–37). Published policy contracts (mainnet): Starter $50/day
  `CBRGH27ZFVFDIHYKC4K3CSLKXHQSR5CFG2PLPZ2M37NH4PYBOBTTQAEC`, Production
  $500/day, Enterprise $2,000/day (L234–235). "Agent keys only sign auth
  entries (not TX envelopes). The facilitator pays gas and submits the
  transaction. Agent keys never need XLM funding for x402 payments" (L17,
  L394–397). Claims compatibility "with both the LumenBro facilitator and the
  OpenZeppelin Stellar facilitator" (L269–270). **Caveat:** third-party
  commercial project, not SDF documentation; its OZ-facilitator compatibility
  claim is its own assertion, not independently verified. It also appears to
  cover only daily limits, not a merchant allowlist.
- **Stratocaster Ventures — JEV Policies** (OZ smart account + allowlist +
  x402, testnet-settled): owner adds a token-scoped `CallContract` context rule
  for the agent session; policies `simple_threshold(2)` + `spending_limit` +
  custom `jev_policy` (caps + allowlists) are ANDed; "a payment to an unknown
  recipient is blocked" (stratocaster.ventures deep-dive, L171–196). "The
  agent calls an x402 v2 resource server, builds the `exact` payload (a SEP-41
  `transfer` from its smart account with a Jev co-signed auth entry), and **a
  facilitator verifies, sponsors the fee and settles. A payment has settled on
  testnet through a self-hosted `@x402/stellar` facilitator; it was 0.1 XLM**."
  (L197–204). Passkey owner via OZ WebAuthn verifier; "Only the owner can
  change a context rule" (L191–195).
- **Vellar SDK** (third data point): "Passkey smart-wallet SDK for Stellar…
  programmable policies (spending limits, multisig, allowlists)" and "Agentic
  payments (x402) — pay HTTP-402 resources from the smart account with a
  scoped session key bounded by an on-chain budget" (npm.io `vellar-sdk`
  0.6.2). Status: "early. Testnet-ready; mainnet use pending a security
  review."
- **What SDF's own docs say (contrast):** Stellar's CLI x402 guide,
  "Spending limits" section (L90–95): "Stellar's own x402 announcement names
  an 'x402-MCP server' that would let an agent 'authorize payments via smart
  wallets within user-defined spending policies.' **That is listed as in
  active development, not shipped. There is no policy layer for x402 on
  Stellar today.** The actual bound on an x402 agent's spending is the balance
  of the account it pays from, or an allowance you granted with `stellar token
  approve`…" So: **no official/SDF-shipped smart-account-policy × x402
  integration exists**; the capability is proven only by third-party
  implementations. No doc states any facilitator requirement for an EOA-style
  signer — the facilitator validates auth entries + simulation, and
  contract-account auth flows through `__check_auth`. **Not verified:**
  whether the *hosted* OZ Channels facilitator's off-chain "verifies the
  authorization entries are properly signed by the payer" step handles
  contract-account auth entries (whose signature payload is validated inside
  `__check_auth`, not as a plain Ed25519 signature on the entry). A direct
  testnet experiment in Phase 2/3 is required. **Also not verified:** any
  Smart Account Kit native x402 support — the stock `@x402/stellar` client
  signer is `createEd25519Signer`, i.e. a raw `S…` key; a custom signer
  implementing the scheme's signer interface would be needed for a
  passkey/agent-key flow, exact interface **not verified**.

### 3.7 The fee-ceiling risk (biggest Phase 3 risk)

**Critical fee finding (JEV, L201–202): "Smart-account `__check_auth` needs
~310k–5.73M stroops of resource fee, above the 50,000-stroop default.
Pre-paying TTL rent once brings warm payments to ~319k; we run a 500,000-stroop
ceiling."** The SDF skill corroborates the mechanism for self-hosted
facilitators: `ExactStellarScheme` bids `BASE_FEE` (100 stroops) unless
`inclusionFeeStroops` / `maxTransactionFeeStroops` (default 50,000) are raised
(SDF skill L735–764). **Whether the hosted OZ Channels facilitator raises its
fee ceiling for contract-account payers is NOT verified** — if not, every
policy-enforced x402 payment fails at `/verify`
(`invalid_exact_stellar_payload_fee_exceeds_maximum`). Mitigations: pre-pay TTL
rent to warm the account (~319k), self-host the OZ plugin with a raised
ceiling, or use MPP charge where our server sets the fee. **Test in Phase 2/3
with a real smart-account settlement; do not assume.**

### 3.8 Testnet facilitator endpoints and supported assets

| Facilitator | Testnet URL | Mainnet URL | API key |
|---|---|---|---|
| **OpenZeppelin "Built on Stellar" (Relayer + x402 plugin)** — the docs' recommended option | `https://channels.openzeppelin.com/x402/testnet` | `https://channels.openzeppelin.com/x402` | **Required on both.** Testnet key: `https://channels.openzeppelin.com/testnet/gen` (no auth); mainnet: `https://channels.openzeppelin.com/gen` (GitHub OAuth) |
| **Coinbase / x402.org facilitator** | `https://x402.org/facilitator` | — (testnet only; no `stellar:pubnet` entry) | None (also `@x402/core`'s `DEFAULT_FACILITATOR_URL`) |
| AgentSmith | `https://testnet.agentsmith.xyz/facilitator` | `https://mainnet.agentsmith.xyz/facilitator` | None on testnet; mainnet needs Resource Server API key |
| Vellar (community) | see docs.vellar.xyz | — | **Not verified** |
| Rail402 (community) | see docs.rail402.dev | — | **Not verified** |
| Self-hosted OZ plugin | `POST /api/v1/plugins/{plugin_id}/call{route}` (`/verify`, `/settle`, `/supported`) behind Relayer auth `Bearer <RELAYER_API_KEY>` | same | Relayer API key |

- Endpoints (all facilitators): `/verify`, `/settle`, `/supported` (plus `/`
  info on the OZ plugin). "GET `<facilitator-url>/supported` is the
  authoritative check for whether an operator serves your network" (SDF skill
  L65–66).
- Supported assets: "x402 on Stellar supports **any SEP-41 compliant token**.
  The default is USDC" (x402 page, L38–40). Only USDC has published contract
  IDs in Stellar's docs:
  - **Testnet USDC:** code `USDC`, issuer
    `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, SEP-41 contract
    `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (same page,
    L42–52).
  - **Mainnet USDC:** issuer
    `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`, contract
    `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` (L54–64).
  - "Facilitators support **networks**, not specific tokens — any compatible
    token works on any facilitator that supports that network" (Coinbase
    network-support doc).
- Fees: OZ Channels "sponsors transaction fees" on both networks; x402.org
  facilitator reports `areFeesSponsored: true` for `stellar:testnet`; "the
  facilitator pays the Stellar network fees (~$0.00001/tx), so clients need a
  funded wallet with USDC but zero XLM" (SDF skill L681–683). **No per-payment
  facilitator fee, rate limit, or quota is stated in any doc read** — **not
  verified**; check `/supported` and OZ Channels terms at build time.
- Smoke-test demo endpoint: `https://stellar.org/x402-demo/api/protected/testnet`,
  charges 0.01 testnet USDC, sponsors the fee (CLI guide L16–18).

---

## 4. MPP — minimal integration feasible as stretch?

"What it is: an open protocol that enables programmatic, per-request payments
over HTTP… On Stellar, MPP works with Soroban SAC token transfers so that
clients can pay for API requests natively, **without an external
facilitator**" (https://developers.stellar.org/docs/build/agentic-payments/mpp,
L8–11). Spec at mpp.dev; Stellar implementation is `@stellar/mpp` (npm) +
`mppx` core framework. Demo: `mpp.stellar.buzz`, charges 0.01 USDC/request on
testnet (same page, L36–40).

**Two intents:**
- **Charge** (one-time, per-request): "Each request triggers a Soroban SAC
  `transfer` settled on-chain individually. This is the simplest intent — no
  channel setup or pre-funding required."
  - **Pull (default):** client prepares and signs the Soroban authorization
    entries; **server validates via simulation, then broadcasts**. Optional
    sponsored path: server rebuilds the tx with its own account as source, so
    the client never pays network fees.
  - **Push:** client broadcasts itself and sends a `signedHash` credential.
- **Session** (payment channel): funder deposits once into a one-way channel
  contract, then many off-chain payments by signing cumulative commitments;
  server settles by closing the channel. "Ideal for high-frequency AI agent
  interactions."

**Exact SDK surface (charge)** — charge guide
(https://developers.stellar.org/docs/build/agentic-payments/mpp/charge-guide,
L11–15, L72–105):
- Server: `Mppx.create({ secretKey, methods: [stellar.charge({ recipient,
  currency: USDC_SAC_TESTNET, network: "stellar:testnet" })] })` with imports
  `Mppx` from `mppx/server`, `stellar` from `@stellar/mpp/charge/server`,
  `USDC_SAC_TESTNET` from `@stellar/mpp`. Server responds `402` with payment
  details in headers; client builds/signs a Soroban SAC `transfer` and retries
  with the signed credential; server verifies + broadcasts.
- Client: `stellar.charge` from `@stellar/mpp/charge/client` (exact client
  config **not fully verified** — the fetched guide strips code blocks).
- Push mode: `mode: "push"` in client config; SDK auto-generates `signedHash`;
  server accepts both modes automatically. Sponsored fees: configure `feePayer`
  on the server; client then signs only auth entries; server rebuilds with its
  `envelopeSigner` account as source, optionally wrapping in a fee bump via
  `feeBumpSigner`.
- Challenge/expiry: `ledgerExpiration = currentLedger + ceil((expires - now) /
  5s)`; default challenge expiry 5 min; server MUST simulate and reject
  unexpected balance changes.
- **Session subpath exports** (channel-guide L51–63):
  `@stellar/mpp/channel/server` (`stellar`, `channel`, `close`,
  `getChannelState`, `watchChannel`), `@stellar/mpp/channel/client`
  (`stellar`, `channel`), `@stellar/mpp/channel` (Zod schema). Prerequisites:
  a deployed one-way-channel contract initialized with a commitment (ed25519)
  keypair + token deposit. "The formal specification for the Stellar channel
  intent is still being drafted… Details may change."

**Feasibility verdict: charge = feasible, stretch-only; session = stretch-only
and riskier.**
- Charge is *simpler* than x402 in one respect: no facilitator, no API key,
  and the **server** does the simulation + broadcast — which means our own
  merchant server is the enforcement observation point, and the policy still
  enforces on-chain via `__check_auth` during the server's simulation/broadcast
  (same mechanism as §3.5). It also removes the hosted-facilitator fee-ceiling
  risk (§3.7), since we control the fee bid on our own server.
- But charge has the same open question as x402 regarding smart-account auth
  entries: whether `@stellar/mpp`'s client accepts a custom signer /
  contract-account payer is **not verified** (docs show keypair-based clients).
- Session requires deploying and funding a one-way-channel contract per
  merchant relationship, an ed25519 commitment key, and server-side persistence
  of the highest commitment — materially more work, plus the channel contract
  is unaudited upstream code. **Recommend: MPP charge as the Phase-3
  fallback/alternative if the hosted x402 facilitator rejects smart-account
  settlements; MPP session as stretch-only, after x402 works.**

---

## 5. Testnet funding + testnet USDC

Sources: https://developers.circle.com/stablecoins/quickstarts/transfer-usdc-stellar
(updated 2026-10-09); live Horizon queries run 2026-12-10;
https://developers.stellar.org/docs/build/apps/guestbook/passkeys-prerequisites.

- **Testnet XLM (Friendbot):** `POST
  https://friendbot.stellar.org/?addr=<G-address>` funds a new account with
  **10,000 XLM**. Also available via Lab account creator. Smart Account Kit can
  do this for the user: it "creates a temporary account, funds *that* from
  Friendbot, and transfers the XLM on to your user's contract address"
  (guestbook prerequisites page).
- **Testnet USDC issuer (verified two ways):**
  `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` — stated in
  Circle's official quickstart and confirmed live: Horizon
  `GET /accounts/GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`
  returns the account with `home_domain: centre.io` (Circle's domain).
  **Caution — conflicting issuer in the wild:** one third-party doc lists
  testnet USDC issuer
  `GBBD47UZQ5SYWDRFGWCMA3BKPXZMBTUY3MQQ5DUMPYTSKZPNPS6BUUJM`. That conflicts
  with Circle's own docs; do not use it without checking.
- **Issuer flags (live Horizon, 2026-12-10):** `auth_required: false`,
  `auth_revocable: true`, `auth_clawback_enabled: false`. So Circle testnet
  USDC has **no allowlist (authorization) requirement and no clawback** — a
  trustline + payment is enough. Re-verify flags before mainnet use (different
  issuer, different flags).
- **How to get testnet USDC:** (a) Circle faucet at `faucet.circle.com` —
  requires a trustline first, has a captcha, "cannot be scripted"; (b)
  Friendbot `&asset=` parameter:
  `https://friendbot.stellar.org/?addr=<G-addr>&asset=USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`
  adds the trustline + USDC, but only against an already-funded account
  (third-party sourced — needs a live test in Phase 1); (c) DEX path payment
  swapping testnet XLM for USDC.
- **Steps for Phase 1/2:** create keypair → Friendbot 10,000 XLM → create
  trustline to `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`
  → Circle faucet (manual, captcha) or Friendbot `&asset=` → verify balance on
  Horizon/Explorer. The smart account itself will need its own trustline to
  hold USDC (SAC / contract trustline mechanics to confirm in Phase 1).
- **Network endpoints (verified live):** Soroban RPC
  `https://soroban-testnet.stellar.org`, Horizon
  `https://horizon-testnet.stellar.org`, Friendbot
  `https://friendbot.stellar.org`.
- **Testnet asset fragmentation warning** (from the hackathon FAQ repo,
  Feb 2025, still relevant): "Each protocol uses different testnet USDC…
  Use mock mode for cross-protocol steps… Document gaps; judges understand."
  The FAQ's testnet Circle USDC issuer matches the one above; treat it as
  **unverified for current testnet** until re-checked live (it was, above —
  Circle + Horizon agree).

---

## 6. Relayer — can it sponsor fees on testnet?

**Yes.** Sources: https://developers.stellar.org/docs/tools/openzeppelin-relayer
(updated 2026-11-11); https://docs.openzeppelin.com/relayer/guides/stellar-channels-guide;
https://developers.stellar.org/docs/build/apps/guestbook/passkeys-prerequisites
(updated 2026-11-24).

- OpenZeppelin Relayer is an open-source (AGPL-3.0) framework for submitting
  Stellar transactions including Soroban invocations. **Stellar Channels** is
  the managed service on top of it (Relayer + Channels plugin): OpenZeppelin
  runs the pool of channel accounts and covers the fees, "subject to a fair
  use policy." Launchtube (the old SDF fee-sponsorship service) is
  **discontinued** — do not build on it.
- **Testnet endpoint (verified):** `https://channels.openzeppelin.com/testnet`;
  mainnet is `https://channels.openzeppelin.com`. API key generated at
  `https://channels.openzeppelin.com/testnet/gen` (free, no account). The
  guestbook prerequisites page confirms: "We'll use the hosted Testnet relayer
  at `https://channels.openzeppelin.com/testnet`."
- **Fair-use limit (verified from OZ docs):** each API key has a
  fee-consumption limit measured in stroops; it "resets automatically 24 hours
  after your first transaction"; exceeding it returns `FEE_LIMIT_EXCEEDED`
  until reset. The exact stroop amount of the limit is **not published** —
  treat as open question; the docs describe it only as "generous usage for
  development and production." Self-hosting the Channels plugin removes the cap
  (you fund your own channel accounts).
- **SDK:** `@openzeppelin/relayer-plugin-channels`
  (`ChannelsClient({ baseUrl, apiKey })`). It makes HTTPS requests, so it must
  run server-side (CORS errors client-side). Flow: build tx → simulate →
  extract function + auth XDRs → `submitTransaction()` → poll with
  `rpc.pollTransaction()`. The relayer submits via a pooled channel account
  (fee-bump style); the user's/auth signatures are still theirs — the relayer
  only owns submission and fee payment.
- **Fit for our flow:** yes — the guestbook tutorial already proves the exact
  pattern we need (passkey smart-account creation + contract invocation through
  Channels on testnet). The Relayer does not need to understand our policy;
  policy enforcement happens in `__check_auth` / the policy contract
  regardless of who submits. One caveat: a sponsored-fee flow means the *agent*
  doesn't need XLM, which is good for the demo, but the demo must still show
  the policy rejecting over-limit payments (rejection happens at
  simulation/`__check_auth`, before submission).
- **x402 facilitator is the same Channels service with the x402 plugin:**
  `https://channels.openzeppelin.com/x402/testnet` (§3.8). The fee-ceiling
  question in §3.7 applies to that endpoint, not to the plain Channels
  relayer endpoint.

---

## 7. Duplicate check — MAJOR OVERLAP FOUND

Method: cloned `https://github.com/lumenloop/stellar-ecosystem-db` (841 project
YAMLs in `projects/`, README claims 812 projects, CC-BY-4.0) and grepped for
`passkey|smart account|smart wallet|spending limit|agent wallet|x402` plus
`agent` and `eunomia|prism`. The DB is a metadata index, not code — it does
**not** contain a Eunomia/PRISM entry under that name (its `prism.yaml` is a
different, multi-chain "Prism" finance hub, `prismfi.cc`). Overlap was
established instead via `skills.stellar.org`, the Eunomia docs/repo, Rise In's
builder record, and `trionlabs/awesome-stellar-ai`.

### 7.1 Eunomia (formerly PRISM) — the closest existing project, near-identical core

- **What it is:** "A non-custodial Soroban treasury that lets a business hand
  an autonomous AI agent real money to spend — where the **contract**, not the
  model's good behaviour, enforces the limits" — source:
  `https://github.com/eunomia-finance/eunomia/commit/3874241345c0ef720d01f14a9cb56f498e471be8`
  (rename commit, README lines quoted in search result).
- **Features (verified):** per-payment cap, rolling 24h daily limit, payee
  whitelist (or ERC-8004 reputation ≥ threshold), time-bound agent session keys
  ("Leash"), escrow, x402-gated payments, instant revoke, passkey or wallet
  owner sign-up — sources: `https://skills.stellar.org/` ("Give an AI agent a
  non-custodial, contract-bounded spending account on Stellar with Eunomia
  (formerly PRISM). Covers treasury deployment with per-payment and rolling
  daily limits, payee whitelists, time-bound agent session keys, escrow,
  x402-gated payments…") and `https://eunomia.finance/docs/` ("You set the
  rules once — a daily cap, a per-payment cap, an approved payee list — and
  every payment is checked and enforced on Stellar… you can revoke instantly").
- **Status:** live on **Stellar mainnet in beta**, with a deposit cap per
  treasury (500 XLM / 100 USDC) and no external audit ("internal reviews, not
  an external audit") — source: `https://eunomia.finance/docs/contracts` and
  `https://github.com/eunomia-finance/eunomia/blob/HEAD/SECURITY.md`.
- **Error taxonomy already exists** (`InvalidAmount`, `PayeeNotWhitelisted`,
  `ExceedsTaskLimit`, `ExceedsDailyLimit`, `Paused`, `ExceedsSessionLimit`,
  `InvalidLimits` = `0 < per-payment ≤ daily`, per-payee/monthly caps) —
  source: `https://eunomia.finance/docs/contracts`.
- **How ours differs (honest assessment):** almost nothing at the core-concept
  level. Eunomia's model is a **standalone treasury contract** (funds live in
  the treasury; agent holds a session key/"Leash"), whereas our brief builds on
  the **OpenZeppelin smart-account + Smart Account Kit** model (passkey-controlled
  C-address account, agent as a restricted delegated signer with an on-chain
  policy attached to the account itself). Eunomia also adds escrow, reputation
  gating (ERC-8004) and ZK confidential compliance — all out of our scope.
  **Differentiation must come from:** (a) the OZ smart-account/policy
  architecture itself, (b) asset allowlist + merchant allowlist as policy
  primitives, (c) the MPP stretch, (d) the dashboard/UX, and (e) honest
  positioning as a hackathon-scope re-implementation on the OZ stack. The README
  must cite Eunomia as prior art; claiming novelty for "contract-enforced agent
  spending limits" would be false.

### 7.2 A-Identity — second near-identical project, mainnet

- **What it is:** "A passport (on-chain identity) + wallet (USDC payments) for
  AI agents… a Soroban vault on Stellar mainnet holds the agent's USDC under a
  daily cap, and the agent pays over x402" — source:
  `https://www.risein.com/builders?view=builders&show=384` and
  `https://github.com/geta-identity/a-identity/blob/HEAD/ARCHITECTURE.md`.
- **Contract:** `AgentSpendPolicy` — "A vault that custodies a SEP-41 token
  for an AI agent and enforces the agent's spend policy **on the ledger**: a
  per-UTC-day cap, a per-payment auto-approve ceiling, a payee allowlist, a
  freeze switch, and a time-bounded session key. Two roles. The human `owner`
  sets the policy… The agent `operator` may only call `pay`, and only inside
  the policy. Anything outside it reverts with a typed error." — source:
  `https://github.com/geta-identity/a-identity/blob/HEAD/soroban/README.md`.
  Notably, that README documents real Soroban pitfalls relevant to us: no
  `msg.sender` (authorization collapses onto `operator.require_auth()`),
  day-bucket storage must be **temporary** (a persistent per-day key would grow
  the instance entry until entrypoints brick), and TTL floors read live from
  pubnet (`min_temporary_ttl` 17,280 ledgers ≈ 1 day, so every write extends to
  a two-day floor).
- **How ours differs:** A-Identity is a vault + identity/passport product
  (ERC-8004 registries, multi-chain, server policy-engine pre-check as one of
  three enforcement layers). Ours is single-purpose, Stellar-only, OZ
  smart-account-based, with no identity layer. Still, the **spend-policy vault
  mechanics are already shipped on mainnet**.

### 7.3 AgentWallet (betterwallet.dev) — third direct overlap

- "Policy enforced smart wallets for AI agents on Stellar… limited, policy
  controlled access to a Soroban C-address wallet, without exposing private
  keys… Per transaction limit, per day limit, and whitelisted protocols…
  Contract tracks daily usage and rejects excess spend… MCP connector exposes
  wallet request tools for Codex, Claude Desktop, Hermes, OpenClaw" — source:
  `https://betterwallet.dev/agentwallet` (via search result; direct page fetch
  was rate-limited).
- **Difference:** C-address wallet model is the closest architectural match to
  our brief (policy-enforced C-address, not a separate treasury), plus a
  manual-approval fallback for out-of-policy actions. Our differentiators would
  be merchant/asset allowlists, x402 end-to-end demo, and the revoke/policy-change
  test matrix. **NOT VERIFIED** whether AgentWallet is a live product or a
  landing page — needs a direct check before citing it as shipped.

### 7.4 Other adjacent projects

| Project | What it does | Overlap |
|---|---|---|
| **LumenBro Agents** (`agents.lumenbro.com/docs`, `github.com/lumenbro/stellar-smart-account`, `github.com/lumenbro/soroban-policies`) | Passkey smart account, agent Ed25519/P-256 signers gated by daily spend policy, x402 payments, OZ-facilitator compatibility claimed; mainnet policy contracts published ($50/$500/$2,000 per day) | Same concept incl. daily-limit policies + x402; documents daily limits only, not merchant allowlist |
| **JEV Policies** (Stratocaster Ventures) | OZ smart account + caps + allowlists + x402, testnet-settled (0.1 XLM) | Closest technical PoC to our exact stack; proves the combination works |
| **Vellar SDK** (`vellar-sdk` 0.6.2) | Passkey smart-wallet SDK, programmable policies (spending limits, multisig, allowlists), x402 session keys | Same concept; "early. Testnet-ready; mainnet use pending a security review" |
| **REAPP** (`github.com/mks044/reapp-poc`) | "Authorization layer for agentic commerce on Stellar. It composes x402 HTTP settlement, Soroban policy enforcement, and AP2 mandate authorization into a single TypeScript SDK" | x402 + Soroban policy enforcement in one SDK; ours differs by being the wallet/policy itself, not an auth SDK |
| **Policywright** (`github.com/kunaldrall29/policywright`, SCF round 44, $33,000) | AI-assisted toolkit (MCP + skill + synthesizer) that derives least-privilege OZ smart-account authorizations from a recorded tx sequence; "composes stock OZ policies (spending limits, thresholds)… generates fresh Soroban Policy contracts where they don't [fit]" | Complementary tooling, not a competing wallet; confirms OZ spending-limit policies exist as stock primitives |
| **Rail402** (`github.com/tolgayayci/rail402`) | Apache-2.0 x402 infra suite for Stellar: facilitator, Bazaar of paid endpoints/MCP tools, MCP server, SDK/CLI; exact + metered (`upto`) schemes, sponsored XLM fees | x402 facilitator layer we would integrate with, not compete with |
| **Latch** | Open-source C-address onboarding infra (Bridge, Wallet, SDK) on the OZ Smart Account standard; "policy controls" in the reference wallet | Onboarding infra; confirms OZ smart-account + policy-controls pattern is established |
| **Mooring** | "A spending card for AI agents where every payment is checked against a budget, an allowlist and an expiry on Stellar" | Same concept, card framing; details NOT VERIFIED |
| **Baret** | "A Stellar smart wallet with a transaction firewall: it simulates every transaction before you sign, and a Soroban contract caps what AI agents can spend over x402" | Same concept, firewall framing; details NOT VERIFIED |
| **Guardrail Console** | "A read-only dashboard showing what an AI agent can spend, has spent and was blocked from spending on Stellar" | Dashboard-only; overlaps our Phase 5, no enforcement |
| **Soropass** (`github.com/justmert/soropass`) | Minimal passkey SDK / drop-in components for Stellar smart accounts, plugs into Stellar Wallets Kit; ES256-only | Useful component, not a competitor |
| **SocketFi, RampMeDaddy, Stellar Passport** | Passkey smart wallets for humans (social login, Telegram, events) | Passkey UX prior art; no agent limits |

**Duplicate-check verdict:** the core idea (contract-enforced daily/per-tx
caps + allowlist + revoke for an AI agent on Stellar) is **already built at
least three times** (Eunomia on mainnet beta, A-Identity on mainnet,
AgentWallet). The brief's "already built a lot" list (shielded pools, x402
paywalls, agent registries, ZK KYC, proof-of-reserves, Battleship/poker) does
**not** literally name agent spending-limit wallets, so this is not a listed
exclusion — but originality scoring (Innovation 25) is at real risk. Recommend
Gate 0 explicitly address: build on the **OZ smart-account policy**
architecture as the differentiator and cite Eunomia/A-Identity/AgentWallet as
prior art in the README.

---

## 8. Recommended architecture

```
Owner (passkey, WebAuthn)
  └─ OZ Smart Account (C-address, stellar-accounts v0.8.0*)
       ├─ Default rule: owner only, no policy — management (add/remove rules,
       │   signers, policies; revoke; upgrade). Keep this rule valid forever.
       └─ Agent rule: CallContract(USDC SAC CBIELTK6…)
            ├─ Signer: agent Ed25519 key (External, Ed25519 verifier)
            │   — headless via kit.signAuthEntryWithSigners / Ed25519Signer
            ├─ Policy 1 (native): spending_limit
            │   { spending_limit: daily budget, period_ledgers: 17280 }
            │   — rolling 24h window (NOT fixed UTC day; see §9 decision)
            └─ Policy 2 (custom, this project's main contract work):
                per-tx cap + merchant allowlist (+ asset check)
                — reads transfer args (to = args[1], amount = args[2])
                — panics on unknown merchant / over-cap / disallowed asset
                — storage segregated per (account, rule_id); Instance storage
                  with extend_ttl bumps on mutating calls (never Temporary)

Agent client (Node, Phase 2–3)
  └─ signs Soroban auth entries (agent key) → facilitator / merchant server
       └─ x402: @x402/fetch + @x402/stellar (custom signer for the smart
          account; stock createEd25519Signer is a raw S… key — wiring TBD)
          → OZ Channels x402 facilitator (testnet) → simulation calls
          __check_auth → policy enforces → settle via OZ Relayer
       └─ MPP charge (fallback/stretch): @stellar/mpp, server simulates +
          broadcasts; same __check_auth enforcement, fee control server-side

Merchant demo (Phase 3)
  └─ Express + @x402/express + ExactStellarScheme, price in testnet USDC,
     facilitator = OZ Channels testnet (key from /testnet/gen);
     fallback facilitator = https://x402.org/facilitator (no key, testnet-only)

Dashboard (Phase 5)
  └─ Smart Account Kit passkey sign-up/login + policy set + remaining budget
     (getSpendingLimitData) + payment history + revoke button.
     Denied x402 attempts have NO tx hash — record them from /verify failures
     and server logs, not chain events. Allowed payments: index transfer
     events / tx hashes.
     Stellar Wallets Kit covers classic G-address wallets only — passkey path
     is Smart Account Kit, not SWK.
```

**Daily-budget window decision (recommendation): use the native rolling
ledger window.** The native `spending_limit` policy is rolling by construction
(eviction by ledger, not timestamp). A fixed UTC window would require a second
custom policy keyed on `ledger.timestamp / 86400` and would fight the native
policy's semantics. Protocol 30 millisecond timestamps do **not** change this:
`env.ledger().timestamp()` still returns whole seconds; "Everything a
transaction sees still uses whole seconds. This includes the Soroban ledger
timestamp, claimable balance predicates, time bounds and `minSeqAge`."
(Bell guide, CAP-88.) Consecutive ledgers may now report the same whole-second
timestamp — code must not assume "one ledger later = at least one second
later." Document the rolling window honestly in the README; the brief's
"daily_budget … decide and document: fixed UTC window vs rolling 24h" is
answered: **rolling 24h (17280 ledgers), because that is what the native
policy enforces**. If the owner wants fixed-UTC, that is a custom-policy scope
increase — decide at Gate 0.

**TTL / state-expiry design (Phase 1 requirement, not an afterthought):**
keep policy config (owner, agent signer, caps, allowlists, daily-spend ledger)
in `Instance` storage (one `extend_ttl()` call extends all instance entries
plus the contract instance and code entry) or `Persistent` storage (per-key
`extend_ttl`). **Never** put policy or spend-ledger state in `Temporary`
storage — it would be unrecoverably deleted at TTL 0. The standard pattern is
to call `extend_ttl(threshold, extend_to)` on every mutating entrypoint
(bump-if-below-threshold, e.g. threshold = max/2). The OZ library manages TTL
for temporary and persistent storage items but **deliberately does not manage
TTL for instance storage items** — "It is the responsibility of the developer
to manage the TTL for instance storage items."
(https://docs.openzeppelin.com/stellar-contracts, L116–120). Failure mode if
TTL lapses: a transaction touching an archived `Persistent` entry without it in
the restore list "will fail immediately during the apply stage prior to
contract execution" — agent payments would hard-fail (safe direction:
fail-closed, not fail-open), but the demo would break until a restore happens.
Since Protocol 23 (CAP-66), archived `Persistent`/`Instance` entries are
auto-restored when accessed via `InvokeHostFunctionOp` if included in the
transaction's restore list (normally populated by RPC simulation), but
"Neither automatic restoration nor the invocation itself extends TTLs."
**Not verified:** exact numeric TTL constants
(`SPENDING_LIMIT_TTL_THRESHOLD`, `SPENDING_LIMIT_EXTEND_AMOUNT`,
`SMART_ACCOUNT_*`) and which storage type the spending-limit history and the
context-rule table actually use — read
`packages/accounts/src/policies/spending_limit.rs` and `smart_account.rs` in
the repo before Phase 1. Live testnet `max_entry_ttl` /
`min_persistent_entry_ttl` values also **not verified** (Lab fetch was
rate-limited) — read from Lab network-limits or via CLI before Phase 1, and
use `env.ledger().max_entry_ttl()` in-contract rather than hardcoding.

**Versions (verified 2026-12-10 from
https://developers.stellar.org/docs/networks/software-versions, plus live RPC
`getLatestLedger` → `protocolVersion: 30`):**

| Item | Brief | Verified |
|---|---|---|
| Protocol 30 "Bell" testnet | yes | Confirmed — "Protocol 30 (Testnet, November 3, 2026)" and "Protocol 30 (Mainnet, November 23, 2026)" |
| Stellar CLI | 30.0.1 | Confirmed for both networks |
| Soroban Rust SDK | 30.0.0 | Confirmed (both tables) |
| JS SDK | 17.4.0 | **Partially corrected.** Mainnet table lists `v17.4.0`, but the **testnet** table lists `v17.3.0`. Since all hackathon work is on testnet, pin 17.4.0 only after confirming it works against testnet RPC; 17.3.0 is the version the testnet table pairs with Protocol 30. Testnet RPC `v30.0.0` vs mainnet `v30.0.1`. |
| Node >= 22.12 | yes | Confirmed — js-stellar-sdk: "`require(esm)` is unflagged from Node 22.12.0, the minimum this SDK supports". This VM has Node v24.22.1. |

Local toolchain checked 2026-12-10: Node v24.22.1, npm 10.9.4. **cargo/rustc/
stellar CLI NOT installed** — install before Phase 1 (in scratch first).
`stellar` CLI is **not installed** on this VM (`stellar: command not found`).

**Scaffold Stellar — recommended starter, with exact commands verified:**
"What it is: a plugin for the Stellar CLI that scaffolds and maintains
full-stack Soroban projects. It generates the Rust contract workspace, a
frontend template, and the typed TypeScript clients that connect the two."
(scaffoldstellar.org; https://developers.stellar.org/docs/tools/scaffold-stellar,
updated 2026-11-11). Commands: install `cargo binstall stellar-scaffold-cli
[stellar-registry-cli]`; verify `stellar scaffold version` and `stellar
registry version`; init `stellar scaffold init <name> --template [choice]
--package-manager [choice]`; dev `npm run dev` (local network, watches code,
rebuilds/redeploys changed contracts, regenerates typed clients, frontend at
`http://localhost:5173`); ship `stellar registry publish` then deploy by name.
Prereqs: Rust with `wasm32v1-none` target, C toolchain, Stellar CLI, Node.js,
Docker running. **Caveat:** it scaffolds **generic** contracts, not OZ
smart-account contracts — the OZ smart-account/policy integration will be
hand-added, and the passkey frontend will come from Smart Account Kit, not
from Scaffold's default template. The brief's layout (`contracts/ agent/
merchant/ web/ …`) is a custom monorepo, not Scaffold's default layout —
decide at Phase 1 whether to adopt Scaffold's layout or keep the brief's.
**Version pinning: NOT VERIFIED** — pin exact versions at Phase 1 start
(`stellar scaffold version` output) and commit lockfiles.

**Fuzzing / property testing:**
https://developers.stellar.org/docs/build/guides/testing/fuzzing (updated
2026-10-22). Two supported approaches: (1) **`cargo-fuzz`** — requires
**nightly Rust**; (2) **`cargo-afl`** — drives AFL++; runs on **stable Rust**;
requires a C compiler. Both support property-style assertions (e.g. "spent
never exceeds daily cap", "no overflow on cumulative sums"). `cargo-afl` on
stable Rust is the lower-friction choice for CI. **Exact shell commands: NOT
VERIFIED** — the docs page as fetched renders section text but strips the code
blocks; re-check the page source or the `increment` example repo during Phase
1, or run `cargo fuzz --help` in scratch.

**Passkey Guestbook tutorial — what it proves:**
https://developers.stellar.org/docs/build/apps/guestbook (updated 2026-12-03).
It builds a guestbook dapp where users read/write public messages through a
smart contract, authenticated by a **passkey-powered smart wallet built with
Smart Account Kit + OpenZeppelin Smart Account contracts**, with transactions
submitted by the **OpenZeppelin Relayer (Channels plugin)**. **What it proves
for us:** the full seedless stack works end-to-end on testnet today — passkey
→ smart account deployment → contract invocation → sponsored fees — with no
seed phrases and no user-held XLM. It is the fastest reference implementation
to copy for Phase 5 (dashboard login) and validates the Relayer and Smart
Account Kit pieces jointly. It does **not** prove spending-limit policies or
delegated agent keys — those come from the OZ contracts / delegate-auth
example, not the guestbook.

**Stellar CLI agent-cli — exact commands for paying x402:**
**Headline: the `stellar` binary has NO x402 command.** "None of this goes
through the `stellar` binary, which has no x402 command. The CLI supplies the
signing identity, and SEP-41 token transfers settle the payment underneath"
(CLI x402 guide, L10–12). Verified commands: `stellar skill`, `stellar
doctor`, `stellar keys generate <NAME> --fund`, `stellar keys fund <NAME>
--network testnet` (do NOT use `--secure-store` for the x402 flow — the x402
client needs the raw secret key), `stellar token decimals --id <ASSET>`,
`stellar token name --id <C_ADDRESS>`, `stellar token balance`,
`stellar contract id asset --asset USDC:GBBD47IF… --network testnet` →
`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`,
`stellar token transfer`, `stellar token approve --id <ID> --from <FROM>
--spender <SPENDER> --amount <AMOUNT> --expiration-ledger <EXPIRATION_LEDGER>`,
`stellar token allowance`, `stellar tx new payment --build-only`,
`stellar tx fetch result --hash <HASH>` (takes `--hash`, not a positional).
Amounts: "`token transfer` and `token approve` take `--amount` in the token's
smallest unit and do no conversion". **Verification caveat:** the full flag
lists for `stellar token transfer` / `balance` / `decimals` were **not fully
verified** (CLI manual page fetch rate-limited, HTTP 429); re-check
`stellar token transfer --help` locally in Phase 2. Agent-cli docs verified
against `stellar-cli` 28.1.0; the brief pins CLI 30.0.1 — **flag drift between
28.1.0 docs and 30.0.1 is not verified**.

**AI helpers:** Raven MCP at `https://raven.stellar.org/mcp` — connect with
`claude mcp add --transport http stellar-raven "https://raven.stellar.org/mcp"`;
exposes `search` and `execute`; playground at
`https://raven.stellar.org/playground` (sign-in required). A direct
`browser.open` of the MCP endpoint returned **HTTP 401** — expected for an MCP
endpoint (needs an MCP client handshake, not a browser GET), not evidence the
service is down. Usability in this environment: **NOT VERIFIED**.
Stellar Skills: `https://skills.stellar.org/` — marketplace of official +
community skills; relevant skills listed there: dApp/JS SDK + Varial/Wallets
Kit/passkey smart accounts, agent payments (x402 + MPP), and the **Eunomia
skill**. Install pattern: `/plugin install stellar-dev@stellar-dev`.
`llms.txt`: `https://developers.stellar.org/llms.txt` — live and extensive
(1,020 lines fetched), a machine-readable map of the docs.
stellar-dev-skill repo: `https://github.com/stellar/stellar-dev-skill` —
Apache-2.0, 8 skills (`smart-contracts`, `dapp`, `assets`, `data`,
`agentic-payments` (x402/MPP), `zk-proofs`, `standards`, `cross-chain`); README
states it "was AI-generated using Claude Code and is currently under manual
review" — treat its content as a starting point, verify against official docs.

---

## 9. Risks

| # | Risk | Severity | Mitigation / test |
|---|---|---|---|
| R1 | **Novelty / Innovation 25 at risk** — core idea shipped 3+ times (Eunomia mainnet beta, A-Identity mainnet, AgentWallet; plus LumenBro, JEV, Vellar) | High | Gate 0 decision; README cites prior art honestly; differentiate on OZ smart-account architecture + merchant/asset allowlists + MPP stretch + dashboard/test matrix |
| R2 | **Hackathon page not found** — DoraHacks "Full Orbit" dates/scoring/rules/exclusions all not verified | High / blocker | Owner supplies official DoraHacks URL; re-verify before any Phase 1 commit on Dec 14 |
| R3 | **Hosted x402 facilitator fee ceiling** — smart-account `__check_auth` ~310k–5.73M stroops vs 50k default bid; whether hosted OZ facilitator raises it is not verified | High | Phase 2/3 live test with a real smart-account settlement; pre-pay TTL rent (~319k warm); self-host OZ plugin with raised ceiling; MPP charge fallback (server sets fee) |
| R4 | **Hosted facilitator off-chain auth-entry verification for contract accounts** — does the OZ plugin accept entries validated inside `__check_auth` rather than by plain Ed25519 signature? | High | Live test Phase 2/3; LumenBro claims compatibility but that is its own assertion |
| R5 | **Version mismatch** — OZ docs pin soroban-sdk 28.0.0 / stellar-accounts 0.8.0; brief pins SDK 30.0.0 / CLI 30.0.1; JS SDK testnet 17.3.0 vs mainnet 17.4.0 | Medium | Scratch build test with both pins before committing; check crates.io / repo tags for a newer stellar-accounts tracking SDK 30; confirm JS SDK 17.4.0 vs testnet RPC before pinning |
| R6 | **Custom-policy `Context` contents unknown** — does `Policy::enforce` see function name / full args (`to`, `amount`)? | Medium | Read `Context` type + spending-limit `enforce` source in Phase 1 spike; if args are not visible, redesign allowlist as separate CallContract rules per merchant (does not scale — flag it) or as a wrapper contract |
| R7 | **TTL / state expiry** — policy/spend-ledger state could archive (fail-closed, demo breaks) if `extend_ttl` is missed; TTL constants + storage types not verified | Medium | Instance/Persistent storage only, never Temporary; `extend_ttl` bumps on mutating calls; read source for constants + storage types in Phase 1 |
| R8 | **Audit scope** — OZ contracts audited, but SDK/demo/relayer unaudited and deployed v0.8.0 artifacts use later revisions than the audit scope; custom policy is unaudited by definition | Medium | README carries the unaudited-kit warning verbatim (§1.6); testnet only; security review in Phase 6 lists assumptions |
| R9 | **Rolling vs fixed-UTC daily window** — native policy is rolling ledger window; a fixed UTC day needs custom policy work | Low–Medium | Recommend rolling 24h (17280 ledgers); Gate 0 decides if fixed-UTC is required |
| R10 | **History cap** — spending-limit history capped at 815 entries; beyond that transfers fail with `HistoryCapacityExceeded` until older entries fall out | Low | Document; test at the cap in Phase 1 if time permits; 815/day is far above demo volume |
| R11 | **Denied x402 attempts have no tx hash** — `/verify` failure only; judges cannot confirm denials from chain alone | Medium | Dashboard + merchant server log denials from `/verify` failures; Phase 2 script records simulation failures explicitly with hashes for successes |
| R12 | **Testnet USDC fragmentation** — different testnet USDC per protocol; conflicting issuer in the wild | Low | Use Circle issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` + contract `CBIELTK6…` (verified live); document gaps |
| R13 | **Push auth** — VM `gh` is Irgirival only; repo is under @xxcode66-source, no login for it | Low | PAT flow like TOMBSTONE xxcode2 pushes; user supplies transiently, never saved, revoke after |
| R14 | **Kit v0.8.0 support contradiction** — Agent Wallet page says v0.7.3/v0.8.0 support "in review in PR #17" while kit README already documents v0.8.0 | Low | Install kit in Phase 1, inspect `KNOWN_AUTH_DIGEST_SCHEMES` + CHANGELOG |
| R15 | **Channels fair-use stroop cap unpublished** — exact per-key limit unknown, resets 24h after first tx | Low | Monitor `FEE_LIMIT_EXCEEDED`; self-host Channels plugin if hit |

## 10. Open questions

1. Official DoraHacks "Full Orbit" URL, dates, scoring, rules, exclusion list — **highest priority**.
2. Does `stellar-accounts 0.8.0` build under `soroban-sdk 30.0.0` / CLI 30.0.1, or is there a newer release tracking SDK 30?
3. Custom-policy `Context` contents: function name, full args, root vs sub-invocations?
4. TTL numbers + storage types: values of `SPENDING_LIMIT_TTL_THRESHOLD` / `SPENDING_LIMIT_EXTEND_AMOUNT` / `SMART_ACCOUNT_*`, and whether rule/policy state lives in instance vs persistent storage.
5. Live testnet `max_entry_ttl` / `min_persistent_entry_ttl` values.
6. Exact stroop amount of the Channels fair-use fee limit per API key.
7. Hosted OZ x402 facilitator: fee ceiling for contract-account payers? Off-chain auth-entry verification for contract accounts?
8. Exact `/verify` failure shape for policy denials (error/reason code) — needed for dashboard "denied" UX.
9. Custom signer for `@x402/stellar`: can `ExactStellarScheme` accept a custom signer that produces smart-account auth entries, or must we construct the auth entry manually with `@stellar/stellar-sdk`?
10. MPP client + smart-account payer: same question for `@stellar/mpp/charge/client`.
11. Exact SDK API for reading auth contexts inside `__check_auth` (docs.rs `CustomAccount` API).
12. Whether Soroban auth-entry nonces are per-account or per-delegate (replay analysis).
13. Confirm JS SDK 17.4.0 vs 17.3.0 against testnet RPC before pinning.
14. Friendbot `&asset=` USDC flow — verify live in Phase 1 (currently third-party sourced).
15. How a contract account establishes/holds a USDC trustline (SAC interaction).
16. `remove_context_rule` → does it call each attached policy's `uninstall()`?
17. Full error-code names for SpendingLimit 3220–3227 and SmartAccount 3000–3018 (only #3221 verified).
18. Deployed testnet addresses: re-verify spending-limit / threshold policy addresses and WebAuthn + Ed25519 verifier addresses from `docs/deployments-stellar-accounts-0.8-2026-10-25.md` in the kit repo.
19. Which release(s) the OZ audit reports actually cover, and whether v0.8.0's policy code is inside that scope.
20. AgentWallet live status (landing page vs live product); Mooring / Baret details.
21. License: Apache-2.0 or MIT? (Brief: ask the owner; default Apache-2.0 or MIT.) Note: Eunomia/Rail402/stellar-dev-skill use Apache-2.0.

## 11. Time-boxed tasks for Phases 1–6

### Phase 1 — Policy contract + tests (Dec 14–15)
- [ ] 0.5d — Confirm DoraHacks URL/rules (blocker, §9 R2); confirm license (Q21); install toolchain in scratch (cargo/rustc/stellar CLI 30.0.1), verify `stellar scaffold version`, `npm view smart-account-kit version`.
- [ ] 0.5d — Version-matrix spike in scratch: does `stellar-accounts 0.8.0` build under soroban-sdk 30.0.0? If not, find the release tracking SDK 30 or pin SDK 28 with a documented deviation. Read `Context` struct + spending-limit source (Q3, Q4).
- [ ] 0.5d — Test-first: failing tests for A–G + edge cases (exact cap / exact remaining budget, zero/negative amounts, replay of an authorization, concurrent payments racing the budget, window rollover, integer overflow, policy-state TTL/expiry, upgrade safety).
- [ ] 0.5d — Implement: OZ account + native `spending_limit` (rolling 17280-ledger window) + custom policy (per-tx cap + merchant allowlist); events for allowed/denied attempts where possible.
- [ ] 0.5d — Property/fuzz tests for budget arithmetic (`cargo-afl` on stable Rust preferred for CI; `cargo-fuzz` needs nightly). Deploy to testnet; record IDs in `DEPLOYMENTS.md`.
- Exit: tests green, deployed, contract IDs visible on an explorer. Commit and continue.

### Phase 2 — Agent payments via CLI/script (Dec 16–17)
- [ ] 1d — Headless agent script: agent Ed25519 key signs auth entries via `signAuthEntryWithSigners` (kit) for the smart account; pay from the smart account; demonstrate A–G on testnet with real tx hashes; document how rejections appear (failed simulation vs failed submission).
- [ ] 0.5d — Live test of the two biggest unknowns: hosted facilitator fee ceiling + contract-account auth-entry verification — at minimum via a direct `transfer` invocation through the smart account (x402 settlement test itself is Phase 3, but the fee/auth questions can be probed here).
- [ ] 0.5d — Re-verify CLI flags on 30.0.1 (`stellar token transfer --help` etc.); fund testnet USDC via Circle faucet / Friendbot `&asset=` (live test, Q14); confirm SAC trustline mechanics for the smart account (Q15).
- Exit: reproducible script output with hashes. Commit and continue.
- **DECISION GATE 2 (by Dec 19):** if Phase 2 does not work, tell the owner and propose a scope cut or the fallback.

### Phase 3 — Merchant demo + x402 (Dec 18–20)
- [ ] 1d — Merchant API (Express + `@x402/express` + `ExactStellarScheme`, facilitator OZ Channels testnet, price in testnet USDC `CBIELTK6…`); agent client paying through the policy-enforced account (custom signer wiring — Q9).
- [ ] 1d — End-to-end: approved merchant paid, unapproved blocked, over-budget blocked. Record `/verify` failure shapes for denials (Q8); dashboard must log denials from server/facilitator responses (no tx hash for denials).
- [ ] 0.5d — If x402 cannot work with our signer model, implement the closest honest alternative (MPP charge, §4), label it in the README, and tell the owner.
- Exit: end-to-end demo with hashes for successes + logged denials.

### Phase 4 — Docs + one-command demo (Dec 21–23)
- [ ] 1d — README: what/why/who; Mermaid architecture diagram; threat model (what it protects against and what it does not); exact "How to run" (prereqs, `.env.example`, ONE demo command); contract IDs and sample tx hashes; honest status table (done/partial/mocked); unaudited-kit warning; license; prior-art citation (Eunomia, A-Identity, AgentWallet, LumenBro, JEV).
- [ ] 0.5d — `AGENTS.md` with the same run instructions; `.gitignore` (with `.env`) + `.env.example` in the first commit (already required by the brief — verify they exist from the start).
- [ ] 0.5d — Fresh clone in a clean container runs the demo from the README alone.
- Exit: clean-container demo passes.

### Phase 5 — Dashboard (Dec 23–26)
- [ ] 1.5d — Web UI (Scaffold Stellar or React + Smart Account Kit): passkey sign-up/login, set policy, remaining budget (`getSpendingLimitData`), payment history (allowed + denied), revoke button. No fake data unless labeled.
- [ ] 0.5d — Full demo through the UI; denied history from server/facilitator logs, allowed from chain events/tx hashes.
- Exit: full demo through the UI.

### Phase 6 — Polish + submit (Dec 27–28)
- [ ] 0.5d — Lint/format, CI running tests, security review of policy code (list assumptions).
- [ ] 0.5d — 60–90s demo video script (setup, success, three rejections, revoke).
- [ ] 0.5d — Final README pass, tag a release, submit on DoraHacks at least one day before the Dec 29 deadline (deadline itself **not verified** — confirm at Gate 0).
- Stretch (only if everything above is stable): MPP support; sponsored fees through the Relayer; per-merchant limits with risk labels in the dashboard.

## 12. Fallback: "Price Guard" — assessment (only if the owner confirms)

Soroban contract that reads 2–3 oracles (Reflector, RedStone, Chainlink, Pyth;
https://developers.stellar.org/docs/data/oracles/oracle-providers), takes the
median, rejects stale feeds and prices that diverge too much, with a clean
interface and a small demo consumer. Tests with simulated oracle failures,
testnet deployment. **No research was done on this fallback in Phase 0** (all
four streams were on the main project); if Gate 0 chooses it, a fresh research
spike on oracle providers, their testnet contract IDs, staleness/divergence
parameters, and any overlap in the ecosystem DB is required before building.
It is not a NO-GO recommendation here — the main project is technically a GO
(§0) — it is the escape hatch if the owner rejects the novelty risk (R1) or
the hackathon cannot be verified (R2).

## 13. What was NOT verified (honest list)

- DoraHacks "Stellar Hacks: Full Orbit" official page, dates, scoring, rules,
  disqualifications, "already built a lot" list — **not found**.
- Whether `stellar-accounts 0.8.0` builds under soroban-sdk 30.0.0.
- Hosted OZ x402 facilitator fee ceiling + contract-account auth-entry
  verification.
- Exact `/verify` failure shape for policy denials.
- Custom signer interfaces for `@x402/stellar` and `@stellar/mpp`.
- TTL constants, storage types, live testnet `max_entry_ttl`.
- Channels fair-use stroop cap amount.
- AgentWallet / Mooring / Baret live status.
- Scaffold Stellar / fuzzing exact commands (docs strip code blocks in fetch).
- Smart Account Kit npm version; kit v0.8.0 support status (PR #17 vs README).
- Full SpendingLimit / SmartAccount error-code tables.
- Deployed testnet policy/verifier addresses (kit deployments doc not yet read).
- OZ audit-report coverage per release.

## Sources consulted (Phase 0, 2026-12-10)

- https://developers.stellar.org/docs/networks/software-versions
- https://developers.stellar.org/docs/tools/openzeppelin-contracts
- https://docs.openzeppelin.com/stellar-contracts (+ /accounts/smart-account, /accounts/policies, /accounts/context-rules, /accounts/agent-wallet, /get-started)
- https://github.com/stellar/smart-account-kit (README, full)
- https://developers.stellar.org/docs/build/guides/contract-accounts/smart-wallets
- https://developers.stellar.org/docs/build/guides/contract-accounts/advanced-patterns
- https://docs.rs/stellar-accounts/latest/stellar_accounts/all.html (+ spending_limit pages)
- https://developers.stellar.org/docs/build/agentic-payments/x402
- https://developers.stellar.org/docs/build/agentic-payments/x402/built-on-stellar
- https://developers.stellar.org/docs/build/agentic-payments/mpp (+ charge-guide, channel-guide)
- https://developers.stellar.org/docs/tools/cli/agent-cli (+ /guides/pay-for-apis-x402)
- https://developers.stellar.org/docs/tools/openzeppelin-relayer
- https://docs.openzeppelin.com/relayer/guides/stellar-channels-guide
- https://developers.stellar.org/docs/build/apps/guestbook (+ passkeys-prerequisites)
- https://stellar.org/blog/foundation-news/stellar-zipper-protocol-27-upgrade-guide
- https://developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth
- https://stellar.org/blog/foundation-news/stellar-yardstick-protocol-26-upgrade-guide
- https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide
- https://developers.stellar.org/docs/learn/fundamentals/contract-development/storage/state-archival
- https://developers.circle.com/stablecoins/quickstarts/transfer-usdc-stellar
- https://github.com/lumenloop/stellar-ecosystem-db (cloned 2026-12-10, 841 YAMLs)
- https://github.com/stellar/ecosystem-resources/
- https://github.com/briwylde08/stellar-hackathon-faq
- https://developers.stellar.org/docs/tools/scaffold-stellar (+ https://scaffoldstellar.org/)
- https://stellarwalletskit.dev
- https://developers.stellar.org/docs/build/guides/testing/fuzzing
- https://skills.stellar.org/ (+ Eunomia skill)
- https://eunomia.finance/docs/ (+ /contracts; https://github.com/eunomia-finance/eunomia)
- https://github.com/geta-identity/a-identity (+ soroban/README.md, ARCHITECTURE.md)
- https://betterwallet.dev/agentwallet
- https://agents.lumenbro.com/docs (+ github.com/lumenbro/stellar-smart-account, soroban-policies)
- https://www.stratocaster.ventures/stellar-jev-policies/deep-dive
- https://github.com/stellar/stellar-dev-skill (+ skills/agentic-payments/x402.md)
- https://developers.stellar.org/llms.txt
- https://raven.stellar.org/mcp (+ /playground)
- https://github.com/trionlabs/awesome-stellar-ai
- Live Horizon/RPC queries run 2026-12-10 (testnet `protocolVersion: 30`, USDC issuer account + flags, network endpoints)
- GitHub API `https://api.github.com/repos/xxcode66-source/rein` (2026-12-10): public, empty, main, no license

---

## ADDENDUM 2026-12-10 21:25 WIB — DoraHacks pages verified (browser read, read-only)

Source pages (read live 2026-12-10 21:24 WIB, no sign-in, no submission):
- https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail
- https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources
- https://dorahacks.io/hackathon/stellar-hacks-full-orbit/ideas
- plus the linked Rules tab (last updated December 9, 2026).

This addendum **corrects** the "NOT VERIFIED" hackathon items in §0, §7 and §13.
The rest of RESEARCH.md (versions, OZ/x402/MPP, funding, duplicate check) is
unchanged.

### Verified: the hackathon exists, dates, prizes, scoring, rules

- **Name:** "Stellar Hacks: Full Orbit" — subtitle "The 2026 Year in Review
  Hackathon". Organizer/sponsor: Stellar Development Foundation (Delaware
  nonprofit, funds the prizes; the "Stellar Hacks team" runs it on SDF's
  behalf; hosted on DoraHacks, which "is not a sponsor... and does not endorse
  or administer it"). Virtual / worldwide.
- **Timeline (sidebar, labelled UTC+7):** Pre-registration 2026/12/10 23:00;
  Submission 2026/12/14 23:00; Deadline 2026/12/30 03:00. At reading time it
  showed "Pre-registration starts in 1 hour", status "Upcoming".
- **Key Dates (body text):** "Submissions Open: December 14, 2026" and
  "Submission Deadline: December 29, 2026".
- **Discrepancy on the page itself (record it, do not resolve it by guessing):**
  sidebar deadline is 2026/12/30 03:00 UTC+7 (= 2026/12/29 20:00 UTC), while
  Key Dates text and the Rules say December 29, 2026. The Rules state "The
  DoraHacks countdown is the official clock. Late submissions are not
  accepted." **Operational rule stays as in the brief: submit at least one day
  before Dec 29 (Phase 6, Dec 27–28).**
- **Prize pool: $10,000 USD, top ten projects, paid in XLM:** First $3,000;
  Second $2,000; Third $1,250; Fourth $1,000; Fifth $750; Sixth–Tenth $400
  each. Valued in USD, XLM converted at a publicly available market rate
  (e.g. CoinGecko) on the day the prize is sent; per project, not per person;
  sent only to a Stellar account the verified payee controls; a small test
  payment may be sent first; normally sent within 30 days of
  announcement/verification. If fewer than ten eligible submissions meet the
  requirements, remaining prizes are not awarded. Each project can win only
  one prize.
- **Judging — confirmed exactly as in the brief:** scored out of 100 on four
  questions. Working product 30 ("Does it build, run and do what your README
  says?"); Innovation 25 ("Is this new for Stellar, or a real twist on a known
  idea?"); Market fit 25 ("Who is it for, and would they actually use it?");
  Code quality 20 ("Would another developer trust it and build on it?").
  "What actually runs counts for more than what's claimed, and only work done
  during the hackathon is scored." "Anything the judges can't confirm counts
  as not done... Ties go to the higher Working product score. Any attempt to
  game the judging disqualifies the project." Judges clone, build and run
  submissions and check on-chain references; judges' decisions are final.
- **Submission requirements — confirmed:** (1) open-source repo (public
  GitHub/GitLab/Bitbucket) with full source and a clear README: what it does,
  who it is for, how to run it; "If something is unfinished or mocked, say
  so. We'd rather see an honest work-in-progress than a polished mystery."
  (2) "Something that runs on Stellar. Testnet or mainnet, your choice.
  Include your contract IDs or a few transaction hashes so judges can verify
  it." (3) "Clear run instructions... put your setup steps, any environment
  variables (no secrets) and the one command that starts your demo in a 'How
  to run' section of your README or an AGENTS.md file. A live link works too."
  Demo video optional. Sidebar: "GitHub/Gitlab/Bitbucket Link Required".
  Only work done during the submission period is scored; the repo as it stood
  at the deadline is what gets judged; submission must be original work or
  properly licensed third-party code, must not infringe rights, contain
  malware, expose secrets or private keys, or be built to break the law or
  harm users.
- **Theme/tracks: none** — "wide open. No required theme, no required tech."
  "What to Build: Anything on Stellar: a payments app, a DeFi tool, an agent,
  a game, developer tooling, or something that connects two tracks from the
  mixtape." No separate tracks or prize categories.
- **Eligibility (Rules):** solo or team; at entry and at prize payment: at
  least 18 / age of majority; NOT a citizen of, located in, or ordinarily
  resident in Cuba, Iran, North Korea, Syria, any Russian-controlled region of
  Ukraine (incl. Crimea, Donetsk/Luhansk), or any other country/region subject
  to comprehensive U.S. sanctions; not on (or owned/controlled by anyone on)
  the U.S. Treasury SDN list or other US/UN/EU/UK sanctions/restricted-party
  lists; do not live where receiving/holding crypto is illegal or requires a
  license you don't have; not an SDF employee, Stellar Hacks team member,
  judge, or immediate family/household member of any of them.
- **Winner verification (Rules §7):** each winning project names one payee;
  payee must pass identity verification through Didit (government-issued
  photo ID, live selfie matched to the ID, screening against sanctions, PEP
  and other watchlists, possibly device/location checks); payee confirms every
  team member meets eligibility; payee provides a Stellar address they control
  and tax documentation (e.g. IRS Form W-9 for U.S. persons, W-8BEN for
  others); verification steps must be completed within 14 days of notice or
  the prize is forfeited and may go to the next-highest-scoring eligible
  project. Winners are solely responsible for taxes. (Matches brief rule 8:
  prize payout / Didit are for the human only.)
- **Disqualification/conduct (Rules §10 and §5):** organizer may disqualify
  or withhold a prize for breaking the Rules, harassment, plagiarism,
  misrepresentation, fraud, or conduct that harms the Hackathon or its
  community; participants must follow the DoraHacks Code of Conduct. Judging
  manipulation disqualifies — including hidden/misleading content, fake or
  borrowed on-chain evidence, several accounts.
- **Support:** Stellar Hacks Telegram Group — https://t.me/+xbR70co9lYU1YmQx ;
  Stellar Dev Discord — https://discord.gg/stellardev . Warning: "Please
  beware of scams via DM on both platforms. The team will never DM you first
  asking for keys, seed phrases, or payment." (Matches brief rule 5.)
- **Tags:** Blockchain, Soroban, Rust, DeFi, Payments, Stablecoins, AI Agents,
  ZK. Platform: Stellar, Soroban.

### Verified: Resources page confirms the brief's toolkit and version pins

Intro: "Everything that shipped on Stellar in 2026, with the docs to build on
it." Version pin: "Build against Protocol 30. Mainnet and testnet both run
Protocol 30 'Bell'. Use Stellar CLI 30.0.1, Soroban Rust SDK 30.0.0 and
JavaScript SDK 17.4.0 (Node 22.12 or later). Current versions are always listed
at https://developers.stellar.org/docs/networks/software-versions."
— This **resolves the JS SDK question in favour of 17.4.0** for the hackathon
(the software-versions testnet table listed 17.3.0; the hackathon's own
Resources page pins 17.4.0). Pin 17.4.0.
- Smart Accounts and Passkeys section lists exactly our stack: smart wallets
  guide, Smart Account Kit ("TypeScript client for OpenZeppelin smart accounts:
  passkeys, multiple signers, spending-limit policies"), OpenZeppelin Relayer
  ("Sponsored fees through the Channels service"), Passkey Guestbook tutorial
  ("The fastest route to a seedless demo"). Warning: "The smart-account client
  kits have not completed a public audit yet. Keep demos on testnet or at small
  value." — matches the README warning required by the brief.
- Agent Payments section: x402, facilitator, MPP ("One-off charges and
  streaming sessions over payment channels"), Stellar CLI for Agents, "Pay for
  APIs with x402 from the CLI", CLI plugins list.
- Oracles section: Reflector, RedStone, Chainlink, Pyth with mainnet/testnet
  addresses. Warning: "Never trust a single price feed for anything that moves
  money. Check freshness and the liquidity behind it." — directly relevant to
  the Price Guard fallback.
- Other sections: Protocol upgrades (25 X-Ray, 26 Yardstick, 27 Zipper, 28
  Adapter, 30 Bell — no Protocol 29 entry listed on this page despite the
  detail page naming Protocol 29 among the six upgrades), Stablecoins/Cross-Chain
  (USDT0, CCTP, LayerZero, Axelar; warning: "Some assets are allowlisted or
  have clawback enabled. Check an asset's flags before you build around it, and
  always verify the issuer as well as the asset code."), Privacy/ZK, DeFi to
  Plug Into (Blend, Soroswap, DeFindex, Aquarius, Curve, AXIS, Zenex, Templar,
  XOXNO), Developer Tooling (CLI, Scaffold Stellar, OZ Contracts, Stellar
  Registry, RPC queryEvents beta, Fuzzing), AI Development Assistance (Raven
  MCP, Building with AI, Stellar Skills, stellar-dev-skill, llms.txt), Wallets
  (Wallets Kit, Varial), 2026 in Numbers (Q1–Q3 reports), Core Dev Tools
  (Docs, Lab, SDKs), Community Resources (Telegram, Discord, ecosystem-resources,
  hackathon FAQ, ecosystem DB — "Find existing work before building from
  scratch").
- No official submission template is listed (no starter-kit repo named as such;
  closest starters are Scaffold Stellar, Passkey Guestbook, Smart Account Kit).

### Verified: Ideas page — our project IS an official idea (Medium #6)

Intro: "Need a spark? Here are directions built around what shipped on Stellar
in 2026, from mild (a focused build) to wild (a moonshot). These are prompts,
not requirements. Build whatever you want." Difficulty: Mild / Medium / Spicy /
Wild. 17 ideas total.

**Medium #6 — "Agent wallet with real limits."** "A smart account that lets an
agent pay over x402 or MPP, but only within a daily budget and only to merchants
you approve." — **This is a direct, verbatim match for the REIN concept.**
The idea's wording covers daily budget + approved merchants; REIN adds
per-transaction caps and allowlists explicitly, and passkeys (the passkey angle
appears in the separate Mild idea "No seed phrase, no fees": "Passkey sign-up
with a smart account and sponsored transactions, wired into an app people
already use").

Implication for the GO verdict (corrects §0/§7 framing): the project is not
just "technically feasible but unoriginal" — it is **an officially suggested
hackathon idea**. That cuts both ways:
- Positive: the organizers want this built; it is in-scope, Medium difficulty,
  and the judging rubric's Innovation question ("Is this new for Stellar, or a
  real twist on a known idea?") can be answered with a real twist — the OZ
  smart-account/policy architecture, per-tx cap + merchant/asset allowlists,
  revoke semantics, MPP stretch, dashboard — rather than claiming the core
  concept is novel.
- Negative: other teams may build the same listed idea, and Eunomia /
  A-Identity / AgentWallet / LumenBro / JEV already ship the core. The README
  must still cite that prior art honestly, and differentiation must be
  demonstrated in the working product, not claimed in prose.

Other ideas relevant to REIN / the fallback:
- Mild #1 — "Price guard." "A small contract that reads two or three oracles
  (Reflector, RedStone, Chainlink), takes the median, and refuses stale or
  wildly different prices. Every lending app needs one." — **This is the
  FALLBACK, also an official idea.** If Gate 0 had chosen it, it would have
  been a Mild (very buildable) official prompt.
- Mild #3 — "No seed phrase, no fees" (passkey sign-up + smart account +
  sponsored transactions) — overlaps Phase 5.
- Mild #4 — "Paid API, your choice of dollar" (x402 endpoint settled in EURC
  or USDT0 instead of USDC) — a possible stretch variant for Phase 3.
- Medium #7 — "Checkout for the CLI" (CLI plugin paying x402/MPP) — adjacent
  to Phase 2.
- Medium #9 — "Agent payments dashboard" ("Public trackers don't cover x402
  and MPP payments on Stellar yet. Index them and show the numbers.") —
  overlaps Phase 5 dashboard.
- Wild #16 — "Pay per token" (streaming micropayments over MPP channels) and
  Wild #17 — "Cross-chain treasury agent" (agent moves funds between chains
  under a spending policy a human sets) — stretch directions, not in scope.

**"Already built (a lot)" — confirmed verbatim:** "shielded pools and mixers,
x402 paywalls, agent registries and marketplaces, ZK KYC gates,
proof-of-reserves demos, and Battleship or poker clones." Exact wording:
"These showed up many times in this year's hackathons. They can still win, but
originality is judged against what already exists". They are **NOT excluded**.
A plain x402 paywall is in that list, so the differentiator per the pages is
the on-chain limits/allowlist enforcement, not the x402 payment itself.
Closing note: "Remember: these are prompts, not requirements. A sharp, working
'mild' project beats an unfinished moonshot."

### Updated risk register (replaces R2)

- **R2 (was: hackathon page not found — High/blocker): RESOLVED.** Official
  pages verified 2026-12-10 21:24 WIB. Dates/scoring/prizes/rules confirmed
  above. Remaining nuance: the sidebar-vs-Key-Dates deadline discrepancy
  (Dec 30 03:00 UTC+7 vs Dec 29) — mitigated by submitting Dec 27–28 and
  treating the DoraHacks countdown as the official clock.
- **R1 (novelty) — reframed, still High.** The core idea is both (a) already
  shipped by Eunomia/A-Identity/AgentWallet/LumenBro/JEV and (b) an officially
  listed Medium idea (#6). Innovation 25 will be judged on the twist and the
  working product, not on the concept alone. Working product (30) is now the
  main scoring lever: "A sharp, working 'mild' project beats an unfinished
  moonshot."
- All other risks (R3 facilitator fee ceiling, R4 contract-account auth-entry
  verification, R5 version matrix, R6 Context contents, R7 TTL, R8 audit scope,
  R9 rolling vs fixed-UTC, R10 history cap, R11 denials have no tx hash, R12
  USDC fragmentation, R13 push auth, R14 kit v0.8.0 contradiction, R15 Channels
  fair-use cap) are **unchanged** by this addendum.

### Still open after this addendum

- License: Apache-2.0 vs MIT (owner to choose; brief default is either).
- The two pre-registration / submission clock details: pre-registration opened
  2026/12/10 23:00 UTC+7 (i.e. tonight, ~1h after the 21:24 WIB read) — no
  action taken by Kai (no sign-in/registration); the owner registers/submits
  on DoraHacks himself when ready.
