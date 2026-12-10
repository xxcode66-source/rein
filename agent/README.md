# rein-agent — the REIN agent client (Phase 2)

A CLI + importable module that pays from the REIN smart account on
Stellar testnet, inside the on-chain policy limits. The agent key is
untrusted by design: it can only spend within the policy (per-tx cap,
merchant allowlist, asset allowlist, daily budget). The client never
enforces limits itself — enforcement happens in the contracts at payment
time; the client builds the invocation, authorizes it through the
smart-account flow, submits, and reports the real outcome.

Testnet only. Node >= 22.12. JavaScript SDK pinned exactly to **17.4.0**.

## Install

```sh
cd agent && npm install   # @stellar/stellar-sdk 17.4.0 (exact pin)
```

## Configure

Precedence: environment variables → repo-root `.env` → Phase 1 deploy
state (`scripts/.deploy-state.json` + `scripts/.deploy-identities.json`,
both gitignored). Copy `.env.example` to `.env` at the repo root; the
agent secret is never printed or committed.

Required: `REIN_ACCOUNT_CONTRACT_ID`, `REIN_POLICY_CONTRACT_ID`,
`SPENDING_LIMIT_POLICY_CONTRACT_ID`, `REIN_AGENT_RULE_ID`,
`AGENT_SECRET_KEY`. Optional: `REIN_MERCHANT`, `OWNER_SECRET_KEY`
(needed only for the owner operations in `src/owner.mjs`).

## CLI

```sh
# Pay 0.5 USDC to an address (succeeds only if the policy allows it)
node agent/src/cli.mjs pay --to <G-address> --amount 0.5

# Pay in a different asset (must be rejected: the rule is USDC-only)
node agent/src/cli.mjs pay --to <G-address> --amount 0.5 --asset <C-address>

# Read-only status: balances, limits, spend data, rule count
node agent/src/cli.mjs status

# Fresh trustlined wallet (for the unknown-merchant case)
node agent/src/cli.mjs prepare-stranger

# Machine-readable output
node agent/src/cli.mjs pay --to <G-address> --amount 0.5 --json
```

Exit codes: `0` success, `1` payment denied / operation failed,
`2` usage or config error. A denied payment is reported with its
denial kind (`POLICY_DENIED`, `SAC_TRUSTLINE`, ...) and the exact error
text — it is a successful demonstration of the limits, not a crash.

## Importable module

```js
import { ReinAgent, ReinOwner, parseUsdcAmount } from './src/index.mjs';

const agent = new ReinAgent(); // loadConfig() by default
const res = await agent.pay({ to: merchant, amount: '0.5' }); // { ok, hash, ... }
// Throws PaymentDeniedError (with .kind) when the policy rejects it.
const st = await agent.status(); // balances, limits, spend data
const owner = new ReinOwner();   // owner-side management (add/remove rules)
```

## Demo

```sh
./scripts/demo.sh   # A (approved) + C (over cap) + B (unknown merchant)
```

Spends 0.5 USDC of the daily budget per run.

## Tests

```sh
npm test    # 16 unit tests (offline; build/submit steps are injected fakes)
npm run check   # node --check on every source file
```

Live behavior evidence (A–G on testnet with real tx hashes) is in
`docs/PHASE2.md`, produced by `node agent/phase2.mjs`.
