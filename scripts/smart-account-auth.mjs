// Submitting transactions authorized by an OpenZeppelin smart account
// (stellar-accounts 0.8.0, preimage-v1 digest) with a Delegated (G-address)
// owner signer, using only @stellar/stellar-sdk 17.4.0.
//
// WHY THIS EXISTS: the plain SDK Client flow (build -> simulate -> sign ->
// send) cannot authorize a custom account whose Delegated signer is the tx
// source, because:
//   1. Simulation of an UNSIGNED invocation fails with
//      `HostError: Error(Auth, InvalidAction)`: the owner's
//      `require_auth_for_args((preimage,))` inside `__check_auth` can only be
//      satisfied when the envelope already carries the owner's signature.
//      (Verified 2026-12-10: unsigned sim fails; signed-envelope sim
//      succeeds and returns the auth entries.)
//   2. `AssembledTransaction.signAndSend()` never signs auth entries, and the
//      SDK's default authorizer puts a raw Ed25519 signature in the entry,
//      while an OZ account expects an `AuthPayload` struct as the entry
//      signature, plus a SEPARATE delegated auth entry for the owner.
//
// FLOW (mirrors smart-account-kit 0.11.1, Apache-2.0, whose
// auth-payload.js / signers.js / managers/multi-signer-manager.js define
// these formulas — see kit docs in docs/RESEARCH.md):
//   1. Build the invocation (Client, no simulation), sign the ENVELOPE with
//      the owner keypair, simulate -> auth entries + transaction data.
//   2. For the smart-account auth entry:
//        signature_payload = sha256(HashIdPreimageSorobanAuthorization)
//        preimage          = AuthDigestPreimage { account, signature_payload,
//                            context_rule_ids }  (preimage-v1, v0.8.0)
//        entry signature   = AuthPayload { context_rule_ids, signers:
//                            { Delegated(owner) -> empty bytes } }
//        (Delegated signers contribute no signature bytes; their auth is the
//        delegated entry below. The key must still be present so
//        `do_check_auth` counts the owner as a matched signer.)
//   3. Delegated auth entry for the owner: a separate SorobanAuthorizationEntry
//      whose root invocation is `__check_auth(preimage)` on the account,
//      signed by the owner over sha256 of its HashIdPreimage.
//   4. Re-simulate with the signed entries, assemble, sign envelope, send.
//
// context_rule_ids: one per auth context in the entry's invocation tree
// (root + all sub-invocations, DFS order). All contexts of an owner
// management call are authorized by the owner Default rule (id 0).

import crypto from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';

const { ScVal, ScMapEntry, SorobanCredentials, SorobanAddressCredentials,
  SorobanAuthorizationEntry, SorobanAuthorizedInvocation,
  SorobanAuthorizedFunction, InvokeContractArgs, HashIdPreimage,
  HashIdPreimageSorobanAuthorization } = StellarSdk.xdr;

const sha256 = (bytes) => StellarSdk.hash(bytes);

function countContexts(invocation) {
  let n = 1;
  for (const sub of invocation.subInvocations ?? []) n += countContexts(sub);
  return n;
}

function delegatedSignerScVal(gAddress) {
  return ScVal.scvVec([
    ScVal.scvSymbol('Delegated'),
    new StellarSdk.Address(gAddress).toScVal(),
  ]);
}

// AuthPayload struct: map with symbol keys, host-sorted (context_rule_ids < signers).
function writeAuthPayload(contextRuleIds, signerScVal) {
  return ScVal.scvMap([
    new ScMapEntry({
      key: ScVal.scvSymbol('context_rule_ids'),
      val: ScVal.scvVec(contextRuleIds.map((id) => ScVal.scvU32(id))),
    }),
    new ScMapEntry({
      key: ScVal.scvSymbol('signers'),
      val: ScVal.scvMap([
        new ScMapEntry({ key: signerScVal, val: ScVal.scvBytes(new Uint8Array(0)) }),
      ]),
    }),
  ]);
}

// AuthDigestPreimage struct: map keys sorted (account < context_rule_ids < signature_payload).
function buildAuthDigestPreimage(account, signaturePayload, contextRuleIds) {
  return ScVal.scvMap([
    new ScMapEntry({
      key: ScVal.scvSymbol('account'),
      val: new StellarSdk.Address(account).toScVal(),
    }),
    new ScMapEntry({
      key: ScVal.scvSymbol('context_rule_ids'),
      val: ScVal.scvVec(contextRuleIds.map((id) => ScVal.scvU32(id))),
    }),
    new ScMapEntry({
      key: ScVal.scvSymbol('signature_payload'),
      val: ScVal.scvBytes(signaturePayload),
    }),
  ]);
}

// Classic Ed25519 address-credential signature: vec with one map
// { public_key, signature }.
function buildAddressSignatureScVal(publicKeyBytes, signatureBytes) {
  return ScVal.scvVec([
    ScVal.scvMap([
      new ScMapEntry({ key: ScVal.scvSymbol('public_key'), val: ScVal.scvBytes(publicKeyBytes) }),
      new ScMapEntry({ key: ScVal.scvSymbol('signature'), val: ScVal.scvBytes(signatureBytes) }),
    ]),
  ]);
}

function randomNonce() {
  return BigInt.asIntN(64, BigInt(`0x${crypto.randomBytes(8).toString('hex')}`));
}

function getAddressCredentials(credentials) {
  switch (credentials.type) {
    case 'sorobanCredentialsAddress': return credentials.address;
    case 'sorobanCredentialsAddressV2': return credentials.addressV2;
    case 'sorobanCredentialsAddressWithDelegates':
      return credentials.addressWithDelegates.addressCredentials;
    default: throw new Error(`unsupported credential type ${credentials.type}`);
  }
}

// Same as the kit's withUpdatedAddressCredentials: rebuild credentials of the
// same variant with a new expiration and/or signature.
function withUpdatedAddressCredentials(entry, { signatureExpirationLedger, signature }) {
  const current = getAddressCredentials(entry.credentials);
  const next = new SorobanAddressCredentials({
    address: current.address,
    nonce: current.nonce,
    signatureExpirationLedger: signatureExpirationLedger ?? current.signatureExpirationLedger,
    signature: signature ?? current.signature,
  });
  let nextCredentials;
  switch (entry.credentials.type) {
    case 'sorobanCredentialsAddress':
      nextCredentials = SorobanCredentials.sorobanCredentialsAddress(next);
      break;
    case 'sorobanCredentialsAddressV2':
      nextCredentials = SorobanCredentials.sorobanCredentialsAddressV2(next);
      break;
    case 'sorobanCredentialsAddressWithDelegates':
      nextCredentials = SorobanCredentials.sorobanCredentialsAddressWithDelegates(
        new StellarSdk.xdr.SorobanAddressCredentialsWithDelegates({
          addressCredentials: next,
          delegates: entry.credentials.addressWithDelegates.delegates,
        }),
      );
      break;
    default:
      throw new Error(`unsupported credential type ${entry.credentials.type}`);
  }
  return new SorobanAuthorizationEntry({ credentials: nextCredentials, rootInvocation: entry.rootInvocation });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForTx(server, hash, tries = 30) {
  for (let i = 0; i < tries; i++) {
    const res = await server.getTransaction(hash);
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) return res;
    if (res.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`transaction ${hash} FAILED: ${JSON.stringify(res.resultXdr ?? res).slice(0, 2000)}`);
    }
    await sleep(2000);
  }
  throw new Error(`transaction ${hash} not confirmed after ${tries} polls`);
}

/**
 * Assemble (but do NOT send) one invokeHostFunction authorized by an OZ
 * smart account whose owner is a Delegated G-address signer. Steps 1–4
 * of the flow above: sign the envelope, simulate, sign the account entry
 * (AuthPayload) + delegated entry, re-simulate, assemble the final tx.
 *
 * The returned tx is fully signed and ready to submit — OR to hand to an
 * x402 facilitator as the `transaction` in the exact-scheme payload (the
 * facilitator rebuilds it with its own fee bid and submits it). For x402,
 * pass a small `expirationLedgerOffset` (the facilitator rejects entries
 * expiring far past `latestLedger + maxTimeoutSeconds / ~5s`; the skill
 * guidance is latestLedger + 12). The default (100) matches the Phase 1/2
 * direct-submit flow.
 *
 * @returns {{ tx: StellarSdk.Transaction, simulation: object }}
 *   tx — the signed, assembled transaction; simulation — the re-simulation
 *   result (minResourceFee, events, transactionData).
 */
export async function assembleSmartAccountTx({ server, networkPassphrase, signerKeypair, accountId, assembled, contextRuleIds = null, expirationLedgerOffset = 100, log = () => {} }) {
  const ownerAddress = signerKeypair.publicKey();

  // 1. Sign the ENVELOPE first, then simulate. An unsigned simulation fails
  //    with Error(Auth, InvalidAction) for a custom account.
  const rawTx = assembled.raw.build();
  rawTx.sign(signerKeypair);
  const hostFunc = rawTx.operations[0].func;
  log('simulating (signed envelope)...');
  const sim = await server.simulateTransaction(rawTx);
  if (sim.error) throw new Error(`simulation failed: ${sim.error}`);
  const authEntries = sim.result.auth ?? [];
  log(`simulation ok: ${authEntries.length} auth entr(ies), latestLedger ${sim.latestLedger}`);
  const expiration = sim.latestLedger + expirationLedgerOffset;

  // 2. Sign the smart-account entry (AuthPayload) + build the delegated entry.
  const signedEntries = [];
  for (const entry of authEntries) {
    const creds = getAddressCredentials(entry.credentials);
    const entryAddress = StellarSdk.Address.fromScAddress(creds.address).toString();
    if (entryAddress !== accountId) {
      // Entries for other addresses (none expected here) are left untouched.
      signedEntries.push(entry);
      continue;
    }
    const nContexts = countContexts(entry.rootInvocation);
    if (contextRuleIds !== null && contextRuleIds.length !== nContexts) {
      throw new Error(`contextRuleIds length ${contextRuleIds.length} != ${nContexts} auth contexts`);
    }
    const ruleIds = contextRuleIds ?? Array(nContexts).fill(0);
    log(`account auth entry: ${ruleIds.length} context(s), rule ids [${ruleIds.join(', ')}]`);
    const preimageXdr = StellarSdk.buildAuthorizationEntryPreimage(entry, expiration, networkPassphrase);
    const signaturePayload = sha256(preimageXdr.toXdr());
    const preimageScVal = buildAuthDigestPreimage(accountId, signaturePayload, ruleIds);
    const authPayloadScVal = writeAuthPayload(ruleIds, delegatedSignerScVal(ownerAddress));
    const signedEntry = withUpdatedAddressCredentials(entry, {
      signatureExpirationLedger: expiration,
      signature: authPayloadScVal,
    });
    signedEntries.push(signedEntry);

    // 3. Delegated entry: owner authorizes __check_auth(preimage) on the account.
    const delegatedInvocation = new SorobanAuthorizedInvocation({
      function: SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new InvokeContractArgs({
          contractAddress: new StellarSdk.Address(accountId).toScAddress(),
          functionName: '__check_auth',
          args: [preimageScVal],
        }),
      ),
      subInvocations: [],
    });
    const delegatedNonce = randomNonce();
    const delegatedPreimage = HashIdPreimage.envelopeTypeSorobanAuthorization(
      new HashIdPreimageSorobanAuthorization({
        networkId: sha256(Buffer.from(networkPassphrase, 'utf8')),
        nonce: delegatedNonce,
        signatureExpirationLedger: expiration,
        invocation: delegatedInvocation,
      }),
    );
    const sig = signerKeypair.sign(sha256(delegatedPreimage.toXdr()));
    signedEntries.push(new SorobanAuthorizationEntry({
      credentials: SorobanCredentials.sorobanCredentialsAddress(
        new SorobanAddressCredentials({
          address: new StellarSdk.Address(ownerAddress).toScAddress(),
          nonce: delegatedNonce,
          signatureExpirationLedger: expiration,
          signature: buildAddressSignatureScVal(signerKeypair.rawPublicKey(), sig),
        }),
      ),
      rootInvocation: delegatedInvocation,
    }));
    log('delegated owner auth entry built');
  }

  // 4. Re-simulate with the signed entries and assemble the final tx.
  const sourceAccount = await server.getAccount(ownerAddress);
  const resimTx = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: '100',
    networkPassphrase,
  })
    .addOperation(StellarSdk.Operation.invokeHostFunction({ func: hostFunc, auth: signedEntries }))
    .setTimeout(180)
    .build();
  log('re-simulating with signed auth entries...');
  const resim = await server.simulateTransaction(resimTx);
  if (resim.error) throw new Error(`re-simulation failed: ${resim.error}`);
  const finalTx = StellarSdk.rpc.assembleTransaction(resimTx, resim).build();
  finalTx.sign(signerKeypair);
  return { tx: finalTx, simulation: resim };
}

/**
 * Submit one invokeHostFunction authorized by an OZ smart account whose
 * owner is a Delegated G-address signer.
 *
 * @param {object} opts - same as assembleSmartAccountTx
 * @returns {{ hash: string, getTransaction: object }}
 */
export async function submitAsSmartAccountOwner({ server, networkPassphrase, signerKeypair, accountId, assembled, contextRuleIds = null, expirationLedgerOffset = 100, log = () => {} }) {
  const { tx: finalTx } = await assembleSmartAccountTx({
    server, networkPassphrase, signerKeypair, accountId, assembled, contextRuleIds, expirationLedgerOffset, log,
  });
  log('sending...');
  const sent = await server.sendTransaction(finalTx);
  if (sent.status !== 'PENDING') {
    throw new Error(`sendTransaction not PENDING: ${JSON.stringify(sent).slice(0, 2000)}`);
  }
  log(`sent: ${sent.hash}`);
  const confirmed = await waitForTx(server, sent.hash);
  return { hash: sent.hash, getTransaction: confirmed };
}
