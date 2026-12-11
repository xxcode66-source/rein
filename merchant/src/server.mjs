// REIN merchant demo API (Phase 3).
//
// A tiny Express shop with x402-protected routes:
//   GET /api/free     — no payment, proves the server is up.
//   GET /api/premium  — 0.50 testnet USDC to the allowlisted merchant.
//   GET /api/vip      — 2.00 testnet USDC: ABOVE the agent's 1 USDC
//                        per-tx cap, so the agent's payment is DENIED
//                        (facilitator /verify fails, no tx hash). This is
//                        the live demonstration that the on-chain cap is
//                        enforced at payment time.
//
// The facilitator is configurable: REIN_FACILITATOR_URL, default
// https://testnet.agentsmith.xyz/facilitator (no key needed; proven live
// 2026-12-10: /verify + /settle of a REIN smart-account payment, tx
// fe1f31310e5f486d2cce28f37b05cb22731a0c00b607bbaab6baebea6290795f).
// OZ Channels testnet also settles (tx e0c7642786490a509597bc75a8fec607e18847bf6224e76855ddc3d4f34a45e6):
//   REIN_FACILITATOR_URL=https://channels.openzeppelin.com/x402/testnet
//   REIN_FACILITATOR_API_KEY=<throwaway testnet key from
//   https://channels.openzeppelin.com/testnet/gen>
// x402.org does NOT settle smart-account payments (fee ceiling 50,000
// stroops; REIN needs ~596k cold / ~117k warm) — see docs/PHASE3.md.
// The self-hosted facilitator (facilitator/, raised fee ceiling) is the
// fallback: REIN_FACILITATOR_URL=http://localhost:4100
//
// Testnet only. Run: `node merchant/src/server.mjs` (after `npm install`
// at the repo root). PORT env, default 3000.
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import * as StellarSdk from '@stellar/stellar-sdk';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactStellarScheme } from '@x402/stellar/exact/server';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const PRICE_STROOPS = '5000000'; // 0.50 USDC, 7 decimals
const VIP_PRICE_STROOPS = '20000000'; // 2.00 USDC — above the agent's 1 USDC per-tx cap

function merchantPublicKey() {
  if (process.env.REIN_MERCHANT) return process.env.REIN_MERCHANT;
  // Prefer the public key recorded in deploy state (Phase 6 security
  // review): the identities file also holds the owner/agent secrets,
  // and this process has no business opening it just to learn where
  // payments should go.
  try {
    const state = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'scripts', '.deploy-state.json'), 'utf8'),
    );
    if (state.merchantPublicKey) return state.merchantPublicKey;
  } catch {
    // fall through to the identities file (pre-Phase-6 deployments)
  }
  try {
    const identities = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'scripts', '.deploy-identities.json'), 'utf8'),
    );
    if (identities.merchant) {
      return StellarSdk.Keypair.fromSecret(identities.merchant).publicKey();
    }
  } catch {
    // fall through
  }
  throw new Error('merchant public key unknown: set REIN_MERCHANT or keep scripts/.deploy-identities.json');
}

const facilitatorUrl = process.env.REIN_FACILITATOR_URL ?? 'https://testnet.agentsmith.xyz/facilitator';
const payTo = merchantPublicKey();
const port = Number(process.env.PORT ?? 3000);
// Bind loopback by default (Phase 6 security review): this demo process
// reads the gitignored identities file to derive the merchant public
// key, so it should not be reachable from the LAN unless the operator
// explicitly asks (HOST=0.0.0.0).
const host = process.env.HOST ?? '127.0.0.1';

// OZ Channels testnet needs a (throwaway, testnet-only) API key; AgentSmith
// and the self-hosted facilitator need none. The key travels via env only.
const facilitatorApiKey = process.env.REIN_FACILITATOR_API_KEY;
const facilitatorClient = new HTTPFacilitatorClient({
  url: facilitatorUrl,
  ...(facilitatorApiKey
    ? {
        createAuthHeaders: async () => {
          const headers = { Authorization: `Bearer ${facilitatorApiKey}` };
          return { verify: headers, settle: headers, supported: headers };
        },
      }
    : {}),
});
const resourceServer = new x402ResourceServer(facilitatorClient).register(
  'stellar:testnet',
  new ExactStellarScheme(),
);

const app = express();
app.use(express.json());

// Phase 5 denial history: a payment that reaches the merchant with a
// PAYMENT-SIGNATURE header and still gets a 402 was rejected at
// facilitator /verify — it has no tx hash, so this log is its only
// record. (A payment denied by the on-chain policy usually never gets
// this far: the x402 client fails to build it and logs the denial
// itself — see agent/src/x402.mjs.) Set REIN_DENIAL_LOG to the same
// JSONL path the dashboard reads to merge both sources. Unpaid 402s
// (no signature header) are NOT denials and are not logged.
const denialLogPath = process.env.REIN_DENIAL_LOG;
const routePrices = { '/api/premium': PRICE_STROOPS, '/api/vip': VIP_PRICE_STROOPS };
if (denialLogPath) {
  app.use((req, res, next) => {
    const hadSignature = Boolean(req.headers['payment-signature'] ?? req.headers['x-payment']);
    res.on('finish', () => {
      if (!hadSignature || res.statusCode !== 402 || !(req.path in routePrices)) return;
      try {
        fs.mkdirSync(path.dirname(path.resolve(denialLogPath)), { recursive: true });
        fs.appendFileSync(
          denialLogPath,
          `${JSON.stringify({
            at: new Date().toISOString(),
            outcome: 'DENIED',
            source: 'merchant',
            stage: 'facilitator-verify',
            ruleId: null,
            amountStroops: routePrices[req.path],
            to: payTo,
            merchant: payTo,
            assetContract: USDC_CONTRACT,
            kind: 'POLICY_DENIED',
            reason: `merchant returned 402 for ${req.path} after PAYMENT-SIGNATURE (facilitator verify rejected the payment)`,
            txHash: null,
          })}\n`,
          'utf8',
        );
      } catch (e) {
        console.error(`denial log write failed: ${String(e?.message ?? e).slice(0, 200)}`);
      }
    });
    next();
  });
}

app.get('/', (_req, res) => {
  res.json({
    name: 'REIN merchant demo (x402, Stellar testnet)',
    protected: 'GET /api/premium — 0.50 testnet USDC to the allowlisted merchant',
    deniedDemo: 'GET /api/vip — 2.00 testnet USDC, above the agent 1 USDC per-tx cap (payment denied)',
    price: { asset: USDC_CONTRACT, amount: PRICE_STROOPS },
    payTo,
    facilitator: facilitatorUrl,
  });
});

app.use(
  paymentMiddleware(
    {
      'GET /api/premium': {
        accepts: [
          {
            scheme: 'exact',
            price: { asset: USDC_CONTRACT, amount: PRICE_STROOPS },
            network: 'stellar:testnet',
            payTo,
          },
        ],
        description: 'REIN premium content — 0.50 testnet USDC',
      },
      'GET /api/vip': {
        accepts: [
          {
            scheme: 'exact',
            price: { asset: USDC_CONTRACT, amount: VIP_PRICE_STROOPS },
            network: 'stellar:testnet',
            payTo,
          },
        ],
        description: 'REIN VIP content — 2.00 testnet USDC (above the agent 1 USDC per-tx cap)',
      },
    },
    resourceServer,
  ),
);

app.get('/api/free', (_req, res) => {
  res.json({ content: 'REIN free content: no payment needed.', paid: false });
});

app.get('/api/premium', (_req, res) => {
  res.json({
    content: 'REIN premium content: the agent paid 0.50 testnet USDC from its smart account, inside its on-chain limits.',
    paid: true,
    price: { asset: USDC_CONTRACT, amount: PRICE_STROOPS },
    payTo,
  });
});

app.get('/api/vip', (_req, res) => {
  // Unreachable for the demo agent: its 2.00 USDC payment is denied at
  // /verify (over the 1 USDC per-tx cap) before the route is ever served.
  res.json({
    content: 'REIN VIP content — you should not see this from the demo agent.',
    paid: true,
    price: { asset: USDC_CONTRACT, amount: VIP_PRICE_STROOPS },
    payTo,
  });
});

app.listen(port, host, () => {
  console.log(`REIN merchant listening on http://${host}:${port}`);
  console.log(`  protected: GET /api/premium — 0.50 testnet USDC to ${payTo}`);
  console.log(`  denied demo: GET /api/vip — 2.00 testnet USDC (above the agent 1 USDC cap)`);
  console.log(`  facilitator: ${facilitatorUrl}`);
});
