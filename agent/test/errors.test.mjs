// Unit tests for denial classification (offline, pure).
// The live error text is generic (Auth InvalidAction); the classifier
// must map what the text CAN prove and never invent a policy code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDenial, isPolicyDenial, DenialKind } from '../src/errors.mjs';

test('classifyDenial: policy denial', () => {
  const r = classifyDenial(new Error('simulation failed: HostError: Error(Auth, InvalidAction)'));
  assert.equal(r.kind, DenialKind.POLICY_DENIED);
  assert.equal(isPolicyDenial(new Error('re-simulation failed: HostError: Error(Auth, InvalidAction)')), true);
});

test('classifyDenial: SAC trustline (#13)', () => {
  const r = classifyDenial(new Error('HostError: Error(Contract, #13)'));
  assert.equal(r.kind, DenialKind.SAC_TRUSTLINE);
  assert.equal(isPolicyDenial(new Error('Error(Contract, #13)')), false);
});

test('classifyDenial: unknown errors stay OTHER', () => {
  assert.equal(classifyDenial(new Error('fetch failed')).kind, DenialKind.OTHER);
  assert.equal(classifyDenial(new Error('')).kind, DenialKind.OTHER);
  assert.equal(classifyDenial(null).kind, DenialKind.OTHER);
});
