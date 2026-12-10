// Fund the REIN smart account with testnet USDC via the testnet DEX.
//
// Friendbot `&asset=` does NOT deliver USDC to a contract address (verified
// 2026-12-10: its tx only moves XLM internally), and the Circle faucet is
// manual/captcha. So: the owner buys USDC on the testnet DEX order book with
// XLM (manageBuyOffer against the live asks, ~0.1188 USDC/XLM) and then pays
// it to the smart account with a classic payment to the C-address.
//
// Usage: node scripts/fund-account.mjs [amount-usdc]   (default: 50)
// State: prints balances before/after; exits non-zero on any failure.
// Testnet only.
import fs from 'node:fs';
import path from 'node:path';
import * as StellarSdk from '@stellar/stellar-sdk';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const RPC_URL = 'https://soroban-testnet.stellar.org';
const HORIZON_URL = 'https://horizon-testnet.stellar.org';
const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;
const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = new StellarSdk.Asset('USDC', USDC_ISSUER);

const amountUsdc = Number(process.argv[2] ?? '50');
const identities = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/.deploy-identities.json'), 'utf8'));
const state = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/.deploy-state.json'), 'utf8'));
const owner = StellarSdk.Keypair.fromSecret(identities.owner);
const merchant = StellarSdk.Keypair.fromSecret(identities.merchant);
const accountId = state.contracts.account;

const server = new StellarSdk.rpc.Server(RPC_URL, { allowHttp: false });

async function usdcBalance(address) {
  const client = await StellarSdk.contract.Client.from({
    contractId: USDC_CONTRACT,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    publicKey: owner.publicKey(),
  });
  const res = await (await client.balance({ id: address })).simulate();
  return BigInt(res.result);
}

async function hasUsdcTrustline(publicKey) {
  const acct = await (await fetch(`${HORIZON_URL}/accounts/${publicKey}`)).json();
  return (acct.balances ?? []).some(
    (b) => b.asset_type === 'credit_alphanum4' && b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER,
  );
}

async function submitTx(ops, logPrefix, source = owner) {
  const sourceAcct = await server.getAccount(source.publicKey());
  const tx = new StellarSdk.TransactionBuilder(sourceAcct, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(...ops)
    .setTimeout(180)
    .build();
  tx.sign(source);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== 'PENDING') throw new Error(`${logPrefix}: send not PENDING: ${JSON.stringify(sent)}`);
  for (let i = 0; i < 30; i++) {
    const res = await server.getTransaction(sent.hash);
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) {
      console.log(`${logPrefix}: ${sent.hash}`);
      return sent.hash;
    }
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`${logPrefix}: tx FAILED: ${JSON.stringify(res.resultXdr ?? res).slice(0, 1000)}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${logPrefix}: not confirmed`);
}

// Trustlines first: they are prerequisites for holding/receiving USDC
// at all, and they must be ensured even when the account is already
// funded enough (otherwise the early exit below would skip them — the
// merchant trustline is what a fresh deployment needs most).
// 1. Trustline (owner) if missing.
if (!(await hasUsdcTrustline(owner.publicKey()))) {
  await submitTx(
    [StellarSdk.Operation.changeTrust({ asset: USDC, limit: '100000' })],
    'trustline',
  );
} else {
  console.log('trustline: already present');
}

// 1b. Trustline (merchant) if missing. The SAC balance()/transfer() for
//     a classic account requires a trustline to the asset — otherwise
//     balance() traps with Contract #13 and a transfer cannot credit it
//     (found by the Phase 4 clean-clone run: a fresh deployment's merchant
//     had no trustline, so status() crashed with #13 and the demo read the
//     crash as "budget exhausted"). The merchant is a demo stand-in wallet
//     whose testnet key we hold, so create its trustline here, in the
//     funding step the demo bootstrap runs — not only in smoke-test.mjs,
//     which demo.sh never runs. This runs before the funded-enough early
//     exit below, so the merchant is trustlined even on a re-fund.
if (!(await hasUsdcTrustline(merchant.publicKey()))) {
  console.log('merchant: creating USDC trustline...');
  await submitTx(
    [StellarSdk.Operation.changeTrust({ asset: USDC, limit: '100000' })],
    'merchant trustline',
    merchant,
  );
} else {
  console.log('merchant trustline: already present');
}

const before = await usdcBalance(accountId);
console.log(`account USDC before: ${Number(before) / 1e7} USDC`);
if (Number(before) / 1e7 >= amountUsdc) {
  console.log('account already funded enough; nothing to do.');
  process.exit(0);
}

// 2. Buy USDC on the DEX. The book's BIDS are the USDC sellers: best bid
//    0.108 USDC/XLM (verified 2026-12-10). manageBuyOffer price is XLM per
//    USDC, so to cross the best bid it must be >= 1/0.108 = 9.26; 10 fills
//    immediately (~600 XLM for 60 USDC). (Price 8.0/8.5 was backwards: it
//    posts an ask above the bids and never fills.)
//    If our earlier offer is still open, update it in place.
const ownerUsdc = await usdcBalance(owner.publicKey());
console.log(`owner USDC before buy: ${Number(ownerUsdc) / 1e7} USDC`);
if (Number(ownerUsdc) / 1e7 < amountUsdc) {
  const buyAmount = String(amountUsdc + 10); // a little extra for the transfer
  const offers = await (await fetch(`${HORIZON_URL}/accounts/${owner.publicKey()}/offers`)).json();
  const open = (offers._embedded?.records ?? []).find(
    (o) => o.selling.asset_type === 'native' && o.buying.asset_code === 'USDC',
  );
  const offerId = open?.id ?? '0';
  if (open) console.log(`updating open offer ${offerId} (was price ${open.price})`);
  await submitTx(
    [StellarSdk.Operation.manageBuyOffer({
      selling: StellarSdk.Asset.native(),
      buying: USDC,
      buyAmount,
      price: '10',
      offerId,
    })],
    `buy ${buyAmount} USDC`,
  );
  console.log(`owner USDC after buy: ${Number(await usdcBalance(owner.publicKey())) / 1e7} USDC`);
}

// 3. Pay USDC to the smart account. Classic Operation.payment rejects
//    C-address destinations, so use the SAC transfer() invocation instead
//    (owner authorizes with its envelope signature as tx source).
const signer = StellarSdk.contract.basicNodeSigner(owner, NETWORK_PASSPHRASE);
const usdcClient = await StellarSdk.contract.Client.from({
  contractId: USDC_CONTRACT,
  rpcUrl: RPC_URL,
  networkPassphrase: NETWORK_PASSPHRASE,
  publicKey: owner.publicKey(),
  signTransaction: signer.signTransaction,
  signAuthEntry: signer.signAuthEntry,
});
const payTx = await usdcClient.transfer({
  from: owner.publicKey(),
  to: accountId,
  amount: BigInt(amountUsdc) * 10_000_000n,
});
const sent = await payTx.signAndSend();
console.log(`pay ${amountUsdc} USDC to account: ${sent.sendTransactionResponse.hash}`);
const after = await usdcBalance(accountId);
console.log(`account USDC after: ${Number(after) / 1e7} USDC`);
if (Number(after) / 1e7 < amountUsdc) throw new Error('account balance did not reach target after funding');
console.log('FUND OK');
