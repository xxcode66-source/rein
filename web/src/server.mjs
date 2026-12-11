// REIN owner dashboard server (Phase 5).
//
// One command from the repo root: `npm run dashboard`
// (builds the passkey bundle, then serves http://localhost:4173).
//
// Local demo server: binds 127.0.0.1 by default. Management endpoints
// sign with the gitignored testnet owner key server-side (MOCK/demo-only
// auth — see web/src/chain.mjs); there is no login in front of them, so
// do not expose this port beyond localhost. Testnet only.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { DashboardChain } from './chain.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const denialLogPath =
  process.env.REIN_DENIAL_LOG ?? path.join(here, '..', '.payment-history.jsonl');
const port = Number(process.env.REIN_DASHBOARD_PORT ?? process.env.PORT ?? 4173);
const host = process.env.REIN_DASHBOARD_HOST ?? '127.0.0.1';

const chain = new DashboardChain({ denialLogPath });
const app = express();
app.use(express.json());

// CSRF / DNS-rebinding guard (Phase 6 security review): management
// endpoints are unauthenticated (MOCK/demo-only owner-key signing), so
// a web page the owner visits must not be able to drive them. Two
// checks, both cheap:
//   1. Host must be a loopback name — blunts DNS rebinding, where an
//      attacker domain resolves to 127.0.0.1 but keeps its own Host.
//   2. Mutating requests must carry the custom `x-rein-dashboard`
//      header. A cross-origin page cannot set custom headers without a
//      CORS preflight, and this server sends no CORS headers, so the
//      preflight fails and the request never arrives. (Bodyless POSTs
//      like /api/demo/revoke would otherwise be triggerable by a plain
//      cross-origin form/fetch.)
// This is a demo-grade mitigation, not authentication: anything already
// running on this machine can still call the API. Keep it on localhost.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
app.use((req, res, next) => {
  const hostHeader = String(req.headers.host ?? '');
  const hostname = hostHeader.startsWith('[')
    ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
    : hostHeader.split(':')[0];
  if (!LOOPBACK_HOSTS.has(hostname)) {
    return res.status(403).json({ error: 'dashboard is loopback-only (bad Host header)' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-rein-dashboard'] !== '1') {
    return res
      .status(403)
      .json({ error: 'missing x-rein-dashboard header (CSRF guard — use the dashboard UI)' });
  }
  return next();
});
app.use(express.static(path.join(here, '..', 'public')));

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    const status = Number(e?.status ?? 500);
    res.status(status).json({
      error: String(e?.message ?? e).slice(0, 1000),
      ...(e?.code ? { code: e.code } : {}),
    });
  }
};

app.get('/api/status', wrap(() => chain.snapshot()));
app.get('/api/history', wrap(() => chain.history()));
app.get('/api/passkey-config', (_req, res) => res.json(chain.passkeyConfig()));

app.post('/api/rules/:id/cap', wrap((req) => chain.setCap(req.params.id, req.body?.amount)));
app.post('/api/rules/:id/budget', wrap((req) => chain.setBudget(req.params.id, req.body?.amount)));
app.post(
  '/api/rules/:id/merchants',
  wrap((req) => chain.addMerchant(req.params.id, req.body?.merchant)),
);
app.delete(
  '/api/rules/:id/merchants',
  wrap((req) =>
    chain.removeMerchant(req.params.id, req.body?.merchant, {
      confirmLock: Boolean(req.body?.confirmLock),
    }),
  ),
);

app.post('/api/demo/rule', wrap(() => chain.createDemoRule()));
app.post('/api/demo/pay', wrap((req) => chain.demoPay(req.body?.amount ?? '0.1')));
app.post('/api/demo/revoke', wrap(() => chain.revokeDemoRule()));

app.listen(port, host, () => {
  console.log(`REIN dashboard: http://localhost:${port} (bound ${host}:${port}, Stellar testnet)`);
  console.log(`  account: ${chain.cfg.accountId}`);
  console.log(`  denial log: ${denialLogPath}`);
  console.log('  auth: MOCK/demo-only owner-key signing server-side (not passkey) — localhost only');
  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.log('  WARNING: bound beyond localhost with unauthenticated management endpoints');
  }
});
