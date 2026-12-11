// REIN self-hosted x402 facilitator (Phase 3).
//
// WHY THIS EXISTS: the x402.org hosted facilitator cannot settle a REIN
// smart-account payment — proven by the 2026-12-10 probe
// (docs/PHASE3.md): x402.org rejects on the fee ("simulation-derived fee
// 596,486 stroops exceeds ceiling 50,000 stroops"). A smart-account
// __check_auth (policy enforces + delegated signer entry + TTL writes)
// costs ~596k stroops cold / ~117k warm; a 50k ceiling can never settle
// it, whatever the events do. (OZ Channels and AgentSmith run higher
// ceilings and both DO settle REIN payments — this self-hosted server is
// the fallback for when no hosted facilitator is reachable, and proof
// that a raised ceiling alone suffices.)
//
// This server runs the SAME reference facilitator implementation the
// hosted ones run — @x402/stellar's ExactStellarScheme (the OZ Channels
// plugin is a fork of it) — with the fee ceiling raised through its
// constructor option to 1,000,000 stroops (env REIN_FACILITATOR_MAX_FEE).
// The ceiling is still a bounded, documented safety limit: the
// facilitator never pays more than this per settlement. The fee itself
// is ~0.071 XLM on testnet; the facilitator keypair is funded via
// Friendbot on first start.
//
// This is the honest, labelled fallback the brief allows ("self-hosted
// OZ plugin with raised ceiling"). It is NOT a mock: it verifies the
// payment on-chain (simulation + events + auth entries) and submits
// the real settlement transaction.
//
// Endpoints: GET /supported, POST /verify, POST /settle (x402 v2 bodies).
//
// Testnet only. Run: `node facilitator/src/server.mjs` (after `npm
// install` at the repo root). Requires REIN_FACILITATOR_SECRET (a
// throwaway testnet keypair — never commit it). PORT env, default 4100.
import express from 'express';
import * as StellarSdk from '@stellar/stellar-sdk';
import { ExactStellarScheme, createEd25519Signer } from '@x402/stellar';

const RPC_URL = process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const HORIZON_URL = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
const NETWORK = 'stellar:testnet';
const PORT = Number(process.env.PORT ?? 4100);
// Bind loopback by default (Phase 6 security review): /settle is
// unauthenticated and spends this facilitator's XLM on fees, so anyone
// who can reach the port can drain the fee balance with valid payments.
// HOST=0.0.0.0 only behind your own auth/rate-limiting.
const HOST = process.env.HOST ?? '127.0.0.1';
const MAX_FEE = Number(process.env.REIN_FACILITATOR_MAX_FEE ?? 1_000_000);
const INCLUSION_FEE = Number(process.env.REIN_FACILITATOR_INCLUSION_FEE ?? 100);

const secret = process.env.REIN_FACILITATOR_SECRET;
if (!secret) {
  console.error('REIN_FACILITATOR_SECRET is required (throwaway testnet keypair secret, never commit it).');
  console.error('Generate one with: node -e "console.log(require(\'@stellar/stellar-sdk\').Keypair.random().secret())"');
  process.exit(1);
}
const signer = createEd25519Signer(secret, NETWORK);

async function ensureFunded() {
  const res = await fetch(`${HORIZON_URL}/accounts/${signer.address}`);
  if (res.ok) {
    const acct = await res.json();
    const native = (acct.balances ?? []).find((b) => b.asset_type === 'native');
    console.log(`  facilitator ${signer.address} funded: ${native?.balance ?? '?'} XLM`);
    return;
  }
  console.log(`  facilitator ${signer.address} unfunded — funding via Friendbot...`);
  const fund = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(signer.address)}`);
  if (!fund.ok) throw new Error(`Friendbot failed: ${fund.status} ${(await fund.text()).slice(0, 200)}`);
  console.log('  funded via Friendbot (10,000 testnet XLM)');
}

const scheme = new ExactStellarScheme([signer], {
  rpcConfig: { url: RPC_URL, horizonUrl: HORIZON_URL },
  areFeesSponsored: true,
  maxTransactionFeeStroops: MAX_FEE,
  inclusionFeeStroops: INCLUSION_FEE,
});

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/', (_req, res) => {
  res.json({
    name: 'REIN self-hosted x402 facilitator (Stellar testnet)',
    facilitator: signer.address,
    maxTransactionFeeStroops: MAX_FEE,
    inclusionFeeStroops: INCLUSION_FEE,
    note: 'Same reference implementation as the hosted facilitators (@x402/stellar ExactStellarScheme) with the fee ceiling raised — see docs/PHASE3.md for the probe evidence.',
  });
});

app.get('/supported', (_req, res) => {
  res.json({
    x402Version: 2,
    kinds: [
      {
        x402Version: 2,
        scheme: 'exact',
        network: NETWORK,
        extra: { areFeesSponsored: true },
      },
    ],
  });
});

app.post('/verify', async (req, res) => {
  try {
    const { paymentPayload, paymentRequirements } = req.body ?? {};
    const result = await scheme.verify(paymentPayload, paymentRequirements);
    res.json(result);
  } catch (e) {
    console.error('verify error:', e);
    res.status(500).json({ isValid: false, invalidReason: 'unexpected_verify_error', invalidMessage: String(e?.message ?? e).slice(0, 500) });
  }
});

app.post('/settle', async (req, res) => {
  try {
    const { paymentPayload, paymentRequirements } = req.body ?? {};
    const result = await scheme.settle(paymentPayload, paymentRequirements);
    res.json(result);
  } catch (e) {
    console.error('settle error:', e);
    res.status(500).json({ success: false, errorReason: 'unexpected_settle_error', errorMessage: String(e?.message ?? e).slice(0, 500) });
  }
});

await ensureFunded();
app.listen(PORT, HOST, () => {
  console.log(`REIN facilitator listening on http://${HOST}:${PORT}`);
  console.log(`  signer: ${signer.address}`);
  console.log(`  maxTransactionFeeStroops: ${MAX_FEE} (raised ceiling — hosted default is 50,000; REIN needs ~596k cold)`);
  console.log(`  inclusionFeeStroops: ${INCLUSION_FEE}`);
});
