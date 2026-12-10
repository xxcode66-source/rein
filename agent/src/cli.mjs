#!/usr/bin/env node
// REIN agent CLI (Phase 2).
//
//   node agent/src/cli.mjs pay --to <G-address> --amount <usdc> [--asset <C-address>] [--json]
//   node agent/src/cli.mjs status [--json]
//   node agent/src/cli.mjs prepare-stranger [--json]
//
// The agent pays from the smart account inside the on-chain policy. A
// denied payment is a successful demonstration of the limits, not a
// crash: it exits 1 with the denial kind and the exact error text.
// Usage errors exit 2. Testnet only.
//
// Config: env vars / repo-root .env / scripts/.deploy-state.json +
// scripts/.deploy-identities.json (see src/config.mjs). The agent secret
// is never printed.

import { ReinAgent, PaymentDeniedError, loadConfig } from './index.mjs';
import { parseUsdcAmount, formatUsdc } from './amounts.mjs';
import { classifyDenial } from './errors.mjs';

const USAGE = `rein-agent — pay from the REIN smart account (Stellar testnet)

Usage:
  node agent/src/cli.mjs pay --to <G-address> --amount <usdc> [--asset <C-address>] [--json]
  node agent/src/cli.mjs status [--json]
  node agent/src/cli.mjs prepare-stranger [--json]

Commands:
  pay               Pay USDC from the smart account to --to. --amount is a
                    decimal USDC amount ("0.5", "1"). --asset overrides the
                    token contract (default: testnet USDC); paying in any
                    other asset must be rejected by the policy.
  status            Show balances, policy limits and spend data (read-only).
  prepare-stranger  Create a fresh trustlined testnet wallet and print its
                    public key (for the unknown-merchant case).

Exit codes: 0 = success (or a payment that was expected to be checked),
1 = payment denied / operation failed, 2 = usage error.
`;

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { json: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--to' || arg === '--amount' || arg === '--asset') {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`missing value for ${arg}`);
      }
      opts[arg.slice(2)] = value;
      i++;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { command, opts };
}

function printJson(obj) {
  const bigReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
  console.log(JSON.stringify(obj, bigReplacer, 2));
}

async function cmdPay(agent, opts) {
  if (!opts.to) throw new Error('pay requires --to <G-address>');
  if (!opts.amount) throw new Error('pay requires --amount <usdc>');
  const amountStroops = parseUsdcAmount(opts.amount);
  const assetContract = opts.asset ?? agent.cfg.usdcContract;
  try {
    const res = await agent.pay({ to: opts.to, amount: amountStroops, assetContract });
    const out = {
      outcome: 'SUCCESS',
      hash: res.hash,
      to: res.to,
      amountUsdc: formatUsdc(res.amountStroops),
      assetContract: res.assetContract,
      account: agent.cfg.accountId,
    };
    if (opts.json) printJson(out);
    else {
      console.log(`SUCCESS: paid ${out.amountUsdc} USDC to ${out.to}`);
      console.log(`tx: ${out.hash}`);
    }
    return 0;
  } catch (e) {
    if (e instanceof PaymentDeniedError) {
      const out = {
        outcome: 'DENIED',
        kind: e.kind,
        to: opts.to,
        amountUsdc: formatUsdc(amountStroops),
        assetContract,
        error: String(e.message).slice(0, 1000),
      };
      if (opts.json) printJson(out);
      else {
        console.log(`DENIED (${e.kind}): payment of ${out.amountUsdc} USDC to ${out.to} was rejected by the policy`);
        console.log(`error: ${out.error.slice(0, 500)}`);
      }
      return 1;
    }
    throw e;
  }
}

async function cmdStatus(agent, opts) {
  const st = await agent.status();
  if (opts.json) {
    printJson(st);
    return 0;
  }
  console.log(`account:  ${st.accountId} (agent rule ${st.agentRuleId})`);
  console.log(`agent:    ${st.agent} (XLM: ${st.agentXlm ?? '?'})`);
  console.log(`merchant: ${st.merchant}`);
  console.log(`ledger:   ${st.ledger}`);
  console.log(`account USDC:  ${st.accountUsdc} (merchant: ${st.merchantUsdc ?? 'no trustline'})`);
  console.log(`per-tx cap:    ${st.perTxCap} USDC`);
  console.log(`daily budget:  ${st.spendingLimit} USDC / ${st.periodLedgers} ledgers (rolling)`);
  console.log(`spent (window): ${st.cachedTotalSpent} USDC`);
  console.log(`budget left:   ${formatUsdc(BigInt(st.spendingLimitStroops) - BigInt(st.cachedTotalSpentStroops))} USDC`);
  console.log(`context rules: ${st.rulesCount}`);
  return 0;
}

async function cmdPrepareStranger(agent, opts) {
  const res = await agent.prepareStranger();
  if (opts.json) {
    printJson(res);
    return 0;
  }
  console.log(`stranger: ${res.publicKey}`);
  console.log(`trustline tx: ${res.trustlineTx}`);
  return 0;
}

export async function main(argv) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (e) {
    console.error(`usage error: ${e.message}\n${USAGE}`);
    return 2;
  }
  const { command, opts } = parsed;
  if (opts.help || !command || command === 'help') {
    console.log(USAGE);
    return 0;
  }
  let agent;
  try {
    agent = new ReinAgent(loadConfig());
  } catch (e) {
    console.error(`config error: ${e.message}`);
    return 2;
  }
  try {
    switch (command) {
      case 'pay':
        return await cmdPay(agent, opts);
      case 'status':
        return await cmdStatus(agent, opts);
      case 'prepare-stranger':
        return await cmdPrepareStranger(agent, opts);
      default:
        console.error(`unknown command: ${command}\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    // Unexpected failure (not a policy denial): print the real error.
    const { kind } = classifyDenial(e);
    console.error(`FAILED (${kind}): ${String(e.message ?? e).slice(0, 1000)}`);
    return 1;
  }
}

// Only run as a script, not when imported (tests import parseCliArgs/main).
if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
