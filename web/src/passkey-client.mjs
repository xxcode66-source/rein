// Browser passkey client (Phase 5) — bundled by web/src/build-passkey.mjs
// into public/passkey.bundle.js (gitignored build output).
//
// Real Smart Account Kit flow: createWallet() registers a WebAuthn
// passkey and deploys a passkey-controlled smart account on testnet;
// connectWallet() reconnects it. This wallet is SEPARATE from the REIN
// demo account shown in the dashboard (whose Default-rule signer is a
// Delegated owner key) — the panel says so, and nothing here fakes a
// connection: if WebAuthn is unavailable or the user cancels, the exact
// error is shown.
//
// Config comes from GET /api/passkey-config (public values only:
// testnet RPC, v0.8.0 account WASM hash, shared WebAuthn verifier,
// relayer proxy — see web/src/chain.mjs PASSKEY_DEFAULTS for sources).

import { SmartAccountKit, IndexedDBStorage } from 'smart-account-kit';

let kit = null;

async function getKit() {
  if (kit) return kit;
  const res = await fetch('/api/passkey-config');
  if (!res.ok) throw new Error(`passkey config fetch failed: ${res.status}`);
  const cfg = await res.json();
  kit = new SmartAccountKit({
    rpcUrl: cfg.rpcUrl,
    networkPassphrase: cfg.networkPassphrase,
    accountWasmHash: cfg.accountWasmHash,
    webauthnVerifierAddress: cfg.webauthnVerifierAddress,
    relayerUrl: cfg.relayerUrl,
    storage: new IndexedDBStorage(),
    rpName: 'REIN',
  });
  return kit;
}

function webauthnSupport() {
  return {
    secureContext: window.isSecureContext,
    publicKeyCredential: typeof window.PublicKeyCredential !== 'undefined',
    credentialsApi: Boolean(navigator.credentials?.create && navigator.credentials?.get),
    hostname: window.location.hostname,
  };
}

async function createPasskeyWallet(userName) {
  const support = webauthnSupport();
  if (!support.publicKeyCredential || !support.credentialsApi) {
    throw new Error(
      `WebAuthn unavailable in this browser/context: ${JSON.stringify(support)} (passkeys need a secure context — https or http://localhost — and an authenticator)`,
    );
  }
  const client = await getKit();
  const result = await client.createWallet('REIN', userName || 'rein-owner', {
    autoSubmit: true,
    autoFund: true,
  });
  return {
    contractId: result.contractId ?? client.contractId ?? null,
    credentialId: result.credentialId ?? client.credentialId ?? null,
  };
}

async function connectPasskeyWallet() {
  const support = webauthnSupport();
  if (!support.publicKeyCredential || !support.credentialsApi) {
    throw new Error(
      `WebAuthn unavailable in this browser/context: ${JSON.stringify(support)} (passkeys need a secure context — https or http://localhost — and an authenticator)`,
    );
  }
  const client = await getKit();
  const result = await client.connectWallet({ prompt: true });
  return {
    contractId: result?.contractId ?? client.contractId ?? null,
    credentialId: result?.credentialId ?? client.credentialId ?? null,
  };
}

async function disconnectPasskeyWallet() {
  if (!kit) return;
  await kit.disconnect();
}

window.ReinPasskey = { webauthnSupport, createPasskeyWallet, connectPasskeyWallet, disconnectPasskeyWallet };
