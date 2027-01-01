import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTH_REPEAT_MS, authMessage, authStep, isAuthError, newAuthState } from '../src/service/auth-alert.ts';

test('isAuthError matches the documented login failures, not ordinary text', () => {
  for (const t of [
    'Failed to authenticate: OAuth session expired and could not be refreshed',
    'Failed to authenticate: this login reached its time limit',
    'OAuth token revoked · Please run /login',
    'API Error: 401 OAuth access token has expired',
    'error: AUTHENTICATION_FAILED',
    'Login expired',
  ])
    assert.equal(isAuthError(t), true, t);
  for (const t of ['done, 4010 files changed', 'rate limited', '']) assert.equal(isAuthError(t), false, t);
});

test('authStep: one post on failure, repeat after 6 h, one on recovery', () => {
  const s = newAuthState();
  let now = 1_000_000;
  assert.equal(authStep(s, now), null);
  s.reactive = true;
  assert.equal(authStep(s, now), 'fail');
  assert.equal(authStep(s, now + 1000), null);
  assert.equal(authStep(s, now + AUTH_REPEAT_MS - 1), null);
  now += AUTH_REPEAT_MS;
  assert.equal(authStep(s, now), 'repeat');
  s.reactive = false;
  assert.equal(authStep(s, now + 1), 'recover');
  assert.equal(authStep(s, now + 2), null);
});

test('messages: steps, token note, no codes', () => {
  assert.match(authMessage('fail'), /session failed[\s\S]*4\. Paste[\s\S]*setup-token/);
  assert.equal(authMessage('recover'), 'Claude login works again.');
});
