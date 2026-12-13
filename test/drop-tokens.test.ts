import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newJti, signToken, verifyToken } from '../src/drop/tokens.ts';
import type { TokenClaims } from '../src/drop/tokens.ts';

const secret = 'k'.repeat(40);
const claims = (o: Partial<TokenClaims> = {}): TokenClaims => ({
  op: 'upload',
  thread: 't1',
  folder: 'F',
  exp: 1000,
  jti: 'j',
  size: 5,
  sha256: 'ab',
  name: 'a.txt',
  origin: 'https://b',
  ...o,
});

test('round trip and expiry with fake time', () => {
  const t = signToken(claims(), secret);
  assert.deepEqual(verifyToken(t, secret, 999), claims());
  assert.equal(verifyToken(t, secret, 1000), null);
  assert.equal(verifyToken(t, secret, 5000), null);
});

test('rejects tampering, wrong secret, malformed', () => {
  const t = signToken(claims(), secret);
  const [p, m] = t.split('.') as [string, string];
  const forged = Buffer.from(JSON.stringify(claims({ folder: 'Other' }))).toString('base64url');
  assert.equal(verifyToken(`${forged}.${m}`, secret, 1), null);
  assert.equal(verifyToken(t, 'x'.repeat(40), 1), null);
  assert.equal(verifyToken(`${p}.${m.slice(0, -2)}`, secret, 1), null);
  for (const bad of ['', 'abc', 'a.b.c', '.', `${p}.`, 'x'.repeat(10) + '.' + 'y'.repeat(43)])
    assert.equal(verifyToken(bad, secret, 1), null, bad);
});

test('rejects wrongly shaped claims even when signed', () => {
  const bads = [
    { op: 'x' },
    { thread: 5 },
    { exp: 'soon' },
    { size: '5' },
    { jti: 1 },
  ] as unknown as Partial<TokenClaims>[];
  for (const bad of bads) assert.equal(verifyToken(signToken(claims(bad), secret), secret, 1), null);
  assert.equal(verifyToken(signToken(null as unknown as TokenClaims, secret), secret, 1), null);
});

test('jti is unique; buffer secrets work', () => {
  assert.notEqual(newJti(), newJti());
  assert.ok(verifyToken(signToken(claims(), Buffer.from(secret)), secret, 1));
});
