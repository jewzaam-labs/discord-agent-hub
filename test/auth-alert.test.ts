import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTH_CHECK_FAST_MS,
  AUTH_CHECK_SLOW_MS,
  AUTH_REPEAT_MS,
  authCheckInterval,
  authMessage,
  authStep,
  isAuthError,
  loginWarning,
  newAuthState,
  warnMessage,
} from '../src/service/auth-alert.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { LoginStatus } from '../src/service/auth-alert.ts';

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
  s.loggedOut = true;
  assert.equal(authStep(s, now + 1000), null);
  assert.equal(authStep(s, now + AUTH_REPEAT_MS - 1), null);
  now += AUTH_REPEAT_MS;
  assert.equal(authStep(s, now), 'repeat');
  s.reactive = false;
  assert.equal(authStep(s, now + 1), null);
  s.loggedOut = false;
  assert.equal(authStep(s, now + 2), 'recover');
  assert.equal(authStep(s, now + 3), null);
});

test('loginWarning: 7, 3 and 1 day thresholds, each once per expiry', () => {
  const D = 86_400_000;
  const exp = 100 * D;
  assert.equal(loginWarning(null, 0), null);
  assert.equal(loginWarning(exp, exp - 8 * D), null);
  assert.equal(loginWarning(exp, exp - 7 * D), 7);
  assert.equal(loginWarning(exp, exp - 6 * D, { expiresAt: exp, level: 7 }), null);
  assert.equal(loginWarning(exp, exp - 3 * D, { expiresAt: exp, level: 7 }), 3);
  assert.equal(loginWarning(exp, exp - 1 * D, { expiresAt: exp, level: 3 }), 1);
  assert.equal(loginWarning(exp, exp - 0.5 * D, { expiresAt: exp, level: 1 }), null);
  assert.equal(loginWarning(exp + 30 * D, exp - 1 * D, { expiresAt: exp, level: 1 }), null); // new login, far away
  assert.equal(loginWarning(exp, exp - 5 * D, { expiresAt: exp - 30 * D, level: 1 }), 7); // a new expiry resets
});

test('messages: steps, token note, no codes', () => {
  assert.match(authMessage('fail', { reactive: true }), /session failed[\s\S]*4\. Paste[\s\S]*setup-token/);
  assert.match(authMessage('fail', { reactive: false }), /logged out/);
  assert.match(warnMessage(Date.UTC(2027, 0, 20)), /Heads-up: your Claude login ends on .*Re-login/);
});

test('hub: login check alerts once on logged out, warns once, 3 failures alert once, recovery', async (t) => {
  let next: LoginStatus | Error = { loggedIn: false, loginExpiresAt: null };
  const h = makeHub({
    hub: {
      authCheck: async () => {
        if (next instanceof Error) throw next;
        return next;
      },
    },
  });
  t.after(h.cleanup);
  await h.hub.start();
  const run = () => (h.hub as unknown as { runAuthCheck(): Promise<void> }).runAuthCheck();
  const mainPosts = () => h.chat.said.filter((m) => m.target === 'main').map((m) => m.text);
  await run();
  await run();
  assert.equal(mainPosts().filter((x) => /expired/.test(x)).length, 1);
  next = { loggedIn: true, loginExpiresAt: h.clock.now() + 2 * 86_400_000 };
  await run();
  await run();
  assert.equal(mainPosts().filter((x) => /works again/.test(x)).length, 1);
  assert.equal(mainPosts().filter((x) => /Heads-up/.test(x)).length, 1);
  next = new Error('claude auth status gave no JSON');
  await run();
  await run();
  assert.equal(mainPosts().filter((x) => /check is failing/.test(x)).length, 0);
  await run();
  await run();
  assert.equal(mainPosts().filter((x) => /check is failing/.test(x)).length, 1);
});

test('authCheckInterval: 6 h normally, 1 h when logged out, failing or ending within 2 days', () => {
  const now = 1_000_000_000_000;
  const DAY = 86_400_000;
  const ok = (d: number | null): LoginStatus => ({ loggedIn: true, loginExpiresAt: d === null ? null : now + d });
  assert.equal(authCheckInterval(ok(30 * DAY), now), AUTH_CHECK_SLOW_MS);
  assert.equal(authCheckInterval(ok(null), now), AUTH_CHECK_SLOW_MS);
  assert.equal(authCheckInterval(ok(2 * DAY), now), AUTH_CHECK_SLOW_MS);
  assert.equal(authCheckInterval(ok(2 * DAY - 1), now), AUTH_CHECK_FAST_MS);
  assert.equal(authCheckInterval(ok(-DAY), now), AUTH_CHECK_FAST_MS);
  assert.equal(authCheckInterval({ loggedIn: false, loginExpiresAt: null }, now), AUTH_CHECK_FAST_MS);
  assert.equal(authCheckInterval(null, now), AUTH_CHECK_FAST_MS);
});
