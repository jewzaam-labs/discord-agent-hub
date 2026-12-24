import type { Logger } from '../src/util/logger.ts';
import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Auth } from '../src/web/auth.ts';
import type { AuthNotifier, SignInRequest } from '../src/service/types.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

function setup(extra: { store?: string; log?: Logger; random?: (n: number) => Buffer } = {}) {
  const posted: SignInRequest[] = [];
  const deleted: string[] = [];
  const notes: string[] = [];
  const clock = { t: 1_000_000 };
  const notifier: AuthNotifier = {
    postRequest: async (r) => {
      posted.push(r);
      return 'ref-' + r.id;
    },
    deleteRequest: async (ref) => void deleted.push(ref),
    notify: async (t) => void notes.push(t),
  };
  const auth = new Auth({ notifier, now: () => clock.t, ...extra });
  return { auth, posted, deleted, notes, clock };
}

type Ok = Extract<Awaited<ReturnType<Auth['request']>>, { ok: true }>;
async function req(a: Auth, source = '10.0.0.1'): Promise<Ok> {
  const r = await a.request(source, 'UA');
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}

test('approve: three shuffled candidate codes, nonce-bound, one claim, message deleted', async () => {
  const { auth, posted, deleted } = setup();
  const r = await req(auth);
  const p = posted[0]!;
  assert.equal(new Set(p.codes).size, 3);
  assert.ok(p.codes.includes(r.pairingCode));
  assert.match(r.pairingCode, /^\d{4}$/);
  assert.equal(auth.status(r.requestId, r.nonce).status, 'pending');
  await auth.resolve(r.requestId, { code: r.pairingCode });
  assert.deepEqual(deleted, ['ref-' + r.requestId]);
  assert.equal(auth.status(r.requestId, 'wrong-nonce').status, 'expired');
  assert.equal(auth.status(r.requestId, undefined).status, 'expired');
  const s = auth.status(r.requestId, r.nonce);
  assert.equal(s.status, 'approved');
  assert.ok(s.token && Buffer.from(s.token, 'base64url').length === 32);
  assert.ok(auth.validate(s.token));
  assert.equal(auth.status(r.requestId, r.nonce).status, 'expired'); // single claim
  assert.equal(auth.validate('nope'), null);
  assert.equal(auth.validate(undefined), null);
});

test('deny and expiry end the request and delete the message; no retry', async () => {
  const { auth, deleted, clock } = setup();
  const a = await req(auth, 'a');
  await auth.resolve(a.requestId, { deny: true });
  assert.equal(auth.status(a.requestId, a.nonce).status, 'denied');
  await auth.resolve(a.requestId, { code: a.pairingCode }); // too late
  assert.equal(auth.status(a.requestId, a.nonce).status, 'denied');
  const b = await req(auth, 'b');
  clock.t += 5 * MIN;
  assert.equal(auth.status(b.requestId, b.nonce).status, 'expired');
  assert.deepEqual(deleted.sort(), ['ref-' + a.requestId, 'ref-' + b.requestId].sort());
  await auth.resolve(b.requestId, { code: b.pairingCode });
  assert.equal(auth.status(b.requestId, b.nonce).status, 'expired');
});

test('wrong pick locks everyone for an hour, notifies, ends open requests', async () => {
  const { auth, notes, clock, deleted } = setup();
  const a = await req(auth, 'a');
  const b = await req(auth, 'b');
  const wrong = ['0000', '1111', '2222'].find((c) => c !== a.pairingCode)!;
  await auth.resolve(a.requestId, { code: wrong });
  assert.equal(notes.length, 1);
  assert.equal(auth.status(a.requestId, a.nonce).status, 'locked');
  assert.equal(auth.status(b.requestId, b.nonce).status, 'locked');
  assert.equal(deleted.length, 2);
  const r = await auth.request('c', 'UA');
  assert.ok(!r.ok && r.status === 423 && r.locked && r.retryAfterS === 3600);
  clock.t += HOUR;
  assert.ok((await auth.request('c', 'UA')).ok);
});

test('ownerRecover clears lockout and counters and reserves a slot', async () => {
  // lock via wrong pick on a fresh instance state
  const p = setup();
  const r1 = await req(p.auth, 'a');
  await p.auth.resolve(r1.requestId, { code: r1.pairingCode === '0000' ? '0001' : '0000' });
  assert.equal((await p.auth.request('a', 'UA')).ok, false);
  p.auth.ownerRecover();
  assert.ok((await p.auth.request('a', 'UA')).ok);
  // reserved slot beats a full house and the 60 s wait, once
  const q = setup();
  for (const s of ['a', 'b', 'c']) await req(q.auth, s);
  q.auth.ownerRecover();
  const first = await req(q.auth, 'd');
  assert.equal(q.deleted.length, 1);
  assert.ok(first.requestId);
  const second = await q.auth.request('e', 'UA');
  assert.ok(!second.ok && second.status === 429);
});

test('one outstanding per source; five per source per hour; ten in total per hour', async () => {
  const { auth, clock } = setup();
  const a = await req(auth, 'a');
  const dup = await auth.request('a', 'UA');
  assert.ok(!dup.ok && dup.status === 429);
  await auth.resolve(a.requestId, { deny: true });
  for (let i = 0; i < 4; i++) {
    const r = await req(auth, 'a');
    await auth.resolve(r.requestId, { deny: true });
  }
  const sixth = await auth.request('a', 'UA');
  assert.ok(!sixth.ok && sixth.status === 429 && sixth.retryAfterS > 0);
  clock.t += HOUR;
  assert.ok((await auth.request('a', 'UA')).ok);

  const t = setup();
  for (let i = 0; i < 10; i++) {
    const r = await req(t.auth, 'src' + i);
    await t.auth.resolve(r.requestId, { deny: true });
  }
  const eleventh = await t.auth.request('other', 'UA');
  assert.ok(!eleventh.ok && eleventh.status === 429);
  t.clock.t += HOUR + 1;
  assert.ok((await t.auth.request('other', 'UA')).ok);
});

test('three slots: a fourth source replaces the oldest only after 60 s', async () => {
  const { auth, clock, deleted } = setup();
  const a = await req(auth, 'a');
  clock.t += 5_000;
  await req(auth, 'b');
  await req(auth, 'c');
  clock.t += 10_000;
  const early = await auth.request('d', 'UA');
  assert.ok(!early.ok && early.status === 429 && early.retryAfterS === 45);
  clock.t += 46_000;
  const d = await req(auth, 'd');
  assert.ok(d.requestId);
  assert.equal(auth.status(a.requestId, a.nonce).status, 'expired');
  assert.ok(deleted.includes('ref-' + a.requestId));
});

test('postRequest failure refuses without leaking a slot', async () => {
  const { auth } = setup();
  (auth as unknown as { notifier: AuthNotifier }).notifier.postRequest = async () => {
    throw new Error('discord down');
  };
  const r = await auth.request('a', 'UA');
  assert.ok(!r.ok && r.status === 503);
});

test('a failed post does not spend the owner-recovery slot', async () => {
  const q = setup();
  for (const src of ['a', 'b', 'c']) await req(q.auth, src);
  q.auth.ownerRecover();
  const notifier = (q.auth as unknown as { notifier: AuthNotifier }).notifier;
  const post = notifier.postRequest;
  notifier.postRequest = async () => {
    throw new Error('discord down');
  };
  const failed = await q.auth.request('d', 'UA');
  assert.ok(!failed.ok && failed.status === 503);
  notifier.postRequest = post;
  assert.ok((await q.auth.request('e', 'UA')).ok, 'the reserved slot is still there');
});

test('sessions: 7 day cap with no idle expiry, sign-out, sign-out-all', async () => {
  const { auth, clock } = setup();
  const mk = async (src: string) => {
    const r = await req(auth, src);
    await auth.resolve(r.requestId, { code: r.pairingCode });
    return auth.status(r.requestId, r.nonce).token!;
  };
  const t1 = await mk('a');
  clock.t += 6 * 24 * HOUR;
  assert.ok(auth.validate(t1, false)); // untouched for 6 days: still signed in (owner: no idle sign-out)
  clock.t += 24 * HOUR;
  assert.equal(auth.validate(t1), null); // 7 days after sign-in

  const t2 = await mk('a');
  for (let i = 0; i < 15; i++) {
    clock.t += 11 * HOUR;
    assert.ok(auth.validate(t2));
  }
  clock.t += 11 * HOUR; // 176 h > 7 d although never idle
  assert.equal(auth.validate(t2), null);

  const t3 = await mk('b');
  const t4 = await mk('c');
  auth.signOut(t3);
  assert.equal(auth.validate(t3), null);
  assert.equal(auth.signOutAll(), 1);
  assert.equal(auth.validate(t4), null);
});

test('persisted sessions hold only hashes and survive a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  try {
    const store = path.join(dir, 'sessions.json');
    const a = setup({ store });
    const r = await req(a.auth);
    await a.auth.resolve(r.requestId, { code: r.pairingCode });
    const token = a.auth.status(r.requestId, r.nonce).token!;
    assert.ok(!fs.readFileSync(store, 'utf8').includes(token));
    const b = new Auth({ notifier: a.auth['notifier'], now: () => a.clock.t, store });
    assert.ok(b.validate(token));
    b.signOutAll();
    const c = new Auth({ notifier: a.auth['notifier'], now: () => a.clock.t, store });
    assert.equal(c.validate(token), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wrong code logs the lockout with the request id and expiry, never the code', async () => {
  const logs: unknown[][] = [];
  const { auth, clock } = setup({ log: recordingLogger(logs) });
  const r = await req(auth);
  await auth.resolve(r.requestId, { code: r.pairingCode === '0000' ? '0001' : '0000' });
  const l = logs.find((x) => /locked/.test(String(x[0])))!;
  assert.equal(l[1], r.requestId);
  assert.ok(String(l[2]).includes(new Date(clock.t + HOUR).toISOString()));
  assert.ok(!JSON.stringify(logs).includes(r.pairingCode));
});

test('a failed sign-in post is logged with the request id and answers 503', async () => {
  const logs: unknown[][] = [];
  const posted: SignInRequest[] = [];
  const notifier: AuthNotifier = {
    postRequest: async (r) => {
      posted.push(r);
      throw new Error('discord down');
    },
    deleteRequest: async () => {},
    notify: async () => {},
  };
  const auth = new Auth({ notifier, now: () => 1_000_000, log: recordingLogger(logs) });
  const r = await auth.request('10.0.0.1', 'UA');
  assert.ok(!r.ok && r.status === 503);
  assert.deepEqual(logs, [['sign-in request post failed', posted[0]!.id, 'discord down']]);
});

test('a failed post removes only its own rate-limit entry when requests overlap', async () => {
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  let n = 0;
  const notifier: AuthNotifier = {
    postRequest: async (r) => {
      if (++n === 1) {
        await gate;
        throw new Error('late failure');
      }
      return 'ref-' + r.id;
    },
    deleteRequest: async () => {},
    notify: async () => {},
  };
  const auth = new Auth({ notifier, now: () => 1_000_000 });
  const first = auth.request('a', 'UA'); // held in flight
  const second = await auth.request('b', 'UA');
  assert.ok(second.ok);
  release();
  assert.ok(!(await first).ok);
  const by = auth['bySource'] as { source: string }[];
  assert.deepEqual(
    by.map((x) => x.source),
    ['b'],
  );
});

test('a malformed sessions store is skipped, not fatal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  try {
    const store = path.join(dir, 'sessions.json');
    const t = 1_000_000;
    fs.writeFileSync(
      store,
      JSON.stringify({ sessions: [null, 7, 'x', { h: 5, c: t, l: t }, { h: 'ok', c: t, l: t }] }),
    );
    const a = setup({ store });
    assert.equal(a.auth.signOutAll(), 1);
    fs.writeFileSync(store, JSON.stringify({ sessions: 'nope' }));
    assert.equal(setup({ store }).auth.signOutAll(), 0);
    fs.writeFileSync(store, 'null');
    assert.equal(setup({ store }).auth.signOutAll(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sign-in lifecycle is logged without codes, nonces or tokens', async () => {
  const logs: unknown[][] = [];
  // Fixed bytes: the 4-digit code could otherwise collide by chance with a logged random id or hash prefix.
  let n = 0;
  const random = (len: number) => Buffer.alloc(len, ++n);
  const { auth } = setup({ log: recordingLogger(logs), random });
  const r = await req(auth, '10.9.9.9');
  await auth.resolve(r.requestId, { code: r.pairingCode });
  const token = auth.status(r.requestId, r.nonce).token!;
  auth.signOut(token);
  auth.signOutAll();
  const text = JSON.stringify(logs);
  for (const w of ['accepted', 'minted', 'sign-out', 'sign-out-all', '10.9.9.9']) assert.ok(text.includes(w), w);
  for (const secret of [token, r.nonce, r.pairingCode]) assert.ok(!text.includes(secret));
});
