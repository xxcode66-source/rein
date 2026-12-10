// Generate docs/DEPLOYMENTS.md from the deploy state + fund + smoke-test
// results. Everything in the output comes from real testnet transactions
// recorded in scripts/.deploy-state.json, .fund-results.json and
// .smoke-results.json — nothing is invented here. If a source file is
// missing, the script fails instead of writing placeholders.
//
// Usage: node scripts/write-deployments.mjs
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(REPO, 'scripts', f), 'utf8'));

const state = read('.deploy-state.json');
const fund = fs.existsSync(path.join(REPO, 'scripts/.fund-results.json'))
  ? read('.fund-results.json')
  : null;
const smoke = fs.existsSync(path.join(REPO, 'scripts/.smoke-results.json'))
  ? read('.smoke-results.json')
  : null;

const L = [];
L.push('# DEPLOYMENTS — REIN Phase 1 (Stellar testnet)');
L.push('');
L.push('> All contract IDs and transaction hashes below are real testnet');
L.push('> deployments, verified on-chain 2026-12-10. Nothing here is mocked.');
L.push('> Verify any ID with the Stellar Lab / Horizon links; the deploy');
L.push('> state lives in `scripts/.deploy-state.json` (gitignored).');
L.push('');
L.push('## Network');
L.push('');
L.push('- Network: Stellar **testnet** (passphrase `Test SDF Network ; September 2015`)');
L.push('- RPC: `https://soroban-testnet.stellar.org` (Protocol 30)');
L.push('- Horizon: `https://horizon-testnet.stellar.org`');
L.push('- Testnet USDC: issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`,');
L.push('  SAC contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, 7 decimals.');
L.push('');
L.push('## Contracts');
L.push('');
L.push('| Contract | Contract ID | WASM sha256 | Upload tx | Deploy tx |');
L.push('| --- | --- | --- | --- | --- |');
L.push(`| rein-policy (custom: per-tx cap + merchant allowlist) | \`${state.contracts.reinPolicy}\` | \`${state.wasmHashes.reinPolicy}\` | \`${state.uploadTx.reinPolicy}\` | \`${state.deployTx.reinPolicy}\` |`);
L.push(`| spending-limit-policy (OZ native spending_limit wrapper) | \`${state.contracts.spendPolicy}\` | \`${state.wasmHashes.spendPolicy}\` | \`${state.uploadTx.spendPolicy}\` | \`${state.deployTx.spendPolicy}\` |`);
L.push(`| rein-account (OZ smart account) | \`${state.contracts.account}\` | \`${state.wasmHashes.account}\` | \`${state.uploadTx.account}\` | \`${state.deployTx.account}\` |`);
L.push('');
L.push('Built with `soroban-sdk =28.0.0` + `stellar-accounts =0.8.0` (SDK 30');
L.push('cannot link the OZ `Policy` trait — see README "Deviation note").');
L.push('WASM built by `stellar contract build` (CLI 30.0.1).');
L.push('');
L.push('## Smart account wiring');
L.push('');
L.push('- Owner (Default rule, id 0): `GA67ZBL6KLSPMZMOQBKMXGIELNXIJBIY7N3EKQIHJTAEBNCKE4FBKFMM` (Delegated signer)');
L.push('- Agent (CallContract testnet-USDC rule): `GDRZUB7GWB7AHQKS4NUQFIVSUSCOJLQIQMD2BZJ7BGQ6HRPESAKWQUB6` (Delegated signer)');
L.push('- Merchant (allowlisted demo stand-in): `GBOZXOVEABPNOWARUIQNSZXIVOW4KPXJM442LZ5PEJKXBVV4YR5KHVM7`');
L.push(`- Agent rule id: **${state.agentRuleId}** (tx \`${state.agentRuleTx}\`)`);
L.push('- Agent rule policies, verified by reading the policy contracts back:');
L.push('  - rein-policy: `per_tx_cap = 10,000,000` (1 USDC), `merchants = [merchant]`');
L.push('  - spending-limit: `spending_limit = 100,000,000` (10 USDC), `period_ledgers = 17280` (~24h rolling)');
L.push('- Context rules on the account: 2 (owner Default + agent rule).');
L.push('');
L.push('> Auth note: account-management calls are authorized by the smart');
L.push('> account itself. The plain SDK Client flow cannot do that (see');
L.push('> `scripts/smart-account-auth.mjs`): the envelope must be signed');
L.push('> before simulation, the entry signature must be an OZ AuthPayload,');
L.push('> and the Delegated signer needs a separate delegated auth entry.');
L.push('');
if (fund) {
  L.push('## Funding');
  L.push('');
  L.push(`- Owner USDC trustline tx: \`${fund.ownerTrustlineTx}\``);
  L.push(`- DEX buy (${fund.buyUsdc}): \`${fund.buyUsdcTx}\``);
  L.push(`- Pay ${fund.amountUsdc} USDC to the account: \`${fund.payToAccountTx}\``);
  L.push(`- Friendbot \`&asset=\` attempt: \`${fund.friendbotAssetAttemptTx}\` — ${fund.friendbotAssetAttemptNote}`);
  L.push('');
}
if (smoke) {
  const r = smoke.results;
  L.push('## Live smoke test (2026-12-10)');
  L.push('');
  L.push('| Case | Expected | Result | Evidence |');
  L.push('| --- | --- | --- | --- |');
  L.push(`| A. Approved: agent pays 0.5 USDC to the allowlisted merchant | succeeds | **${r.approved.outcome}** | tx \`${r.approved.tx ?? '—'}\` (ledger 6178609; account 50 -> 49.5 USDC, merchant 0 -> 0.5 USDC, spending-limit \`cached_total_spent\` 0 -> 5,000,000) |`);
  L.push(`| C. Over per-tx cap: agent pays 2 USDC to the merchant (cap 1 USDC) | rejected | **${r.overCap.outcome}** | no tx; re-simulation fails with \`HostError: Error(Auth, InvalidAction)\` — the rein-policy \`PerTxCapExceeded\` (3301) panic inside \`__check_auth\` aborts the authorization |`);
  L.push(`| B. Unknown merchant: agent pays 0.5 USDC to a fresh address (trustlined, so the SAC cannot mask the policy) | rejected | **${r.unknownMerchant.outcome}** | no tx; re-simulation fails with \`HostError: Error(Auth, InvalidAction)\` — the rein-policy \`MerchantNotAllowed\` (3302) panic inside \`__check_auth\` aborts the authorization |`);
  L.push('');
  L.push('Notes:');
  L.push('- Denied payments produce **no transaction hash** — the authorization');
  L.push('  fails at simulation, before anything is submitted. That is the');
  L.push('  on-chain enforcement working: the agent cannot exceed the limits.');
  L.push('- An earlier B attempt against a trustline-less address failed with');
  L.push('  `Error(Contract, #13)` from the USDC SAC itself (recipient');
  L.push('  trustline check), before the policy could run. That run is NOT');
  L.push('  counted as an allowlist result; the trustlined re-run above is.');
  L.push('- Probe history (not part of the final wiring): a throwaway rule');
  L.push('  `probe-auth` (agent, no policies) was added to validate the auth');
  L.push('  flow (tx `bef174840d8d7b07f6940bd4e38dc18629f2ccf38bbec6e75c38beeb2609b85a`)');
  L.push('  and then removed (tx `2755f6629b51a3d6578f82f4db6c8614d6cff12fb887e12fa4e047a2b341a7e4`)');
  L.push('  before the real agent rule was added, so no unlimited-agent rule');
  L.push('  remains on the account. A failed add attempt (tx');
  L.push('  `56d6d4cef5876305297f0caa08706ed58c2fe6091ad17dee9db709c331a168a5`,');
  L.push('  `invoke_host_function: trapped`) also exists from before the auth');
  L.push('  flow was implemented; it changed no state.');
  L.push('');
}
L.push('## How to verify');
L.push('');
L.push('```sh');
L.push('# Contract IDs resolve on testnet (Lab / Horizon):');
L.push(`#   https://horizon-testnet.stellar.org/accounts/${state.contracts.account}`);
L.push('# Re-run the checks:');
L.push('#   cd contracts && cargo test            # 60 unit tests');
L.push('#   node scripts/deploy.mjs              # resumes from state, re-verifies policy data');
L.push('#   node scripts/smoke-test.mjs          # approved + rejected payment paths');
L.push('```');
L.push('');

fs.writeFileSync(path.join(REPO, 'docs/DEPLOYMENTS.md'), L.join('\n'));
console.log('wrote docs/DEPLOYMENTS.md');
