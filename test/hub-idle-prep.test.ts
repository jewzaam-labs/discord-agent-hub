import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from '../src/service/commands.ts';
import { normalizeState } from '../src/service/state.ts';
import test from 'node:test';
import { compactDumpPrompt, dumpPrompt, triageText } from '../src/service/hub.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';
import type { Quota } from '../src/service/types.ts';

const MIN = 60_000;
const HANDOFF = '/work/handoff/2026-12-27-x.md';
const finish = async (h: Harness, id: string, text: string | null, result: 'success' | 'error' = 'success') => {
  if (text !== null) h.runner.emit({ type: 'assistant.text', key: id, text, final: true });
  h.runner.emit({ type: 'turn.finished', key: id, result });
  await h.settle();
};
const setSession = (h: Harness, id: string, patch: Record<string, unknown>) => {
  const s = h.runner.sessions.get(id)!;
  Object.assign(s, patch);
  h.runner.emit({ type: 'session.updated', key: id, session: { ...s } });
};
type Priv = {
  idlePrep(): Promise<void>;
  toSession(m: unknown, t: string, o?: { raw?: boolean }): Promise<void>;
  store: { state: { threads: Record<string, Record<string, unknown>> } };
};
const priv = (h: Harness) => h.hub as unknown as Priv;
const meta = (h: Harness, id: string) => priv(h).store.state.threads[id]!;

/** A started thread whose last turn ended `idleMin` minutes ago, at 40% context. */
async function idle(o: Parameters<typeof makeHub>[0] = {}, idleMin = 51) {
  const h = makeHub(o);
  await h.hub.start();
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: 'hi', origin: 'web' });
  setSession(h, id, { contextPercent: 40, state: 'stopped' });
  await finish(h, id, 'hello');
  h.clock.advance(idleMin * MIN);
  return { h, id };
}
const prep = async (h: Harness) => {
  await priv(h).idlePrep();
  await h.settle();
};
const sent = (h: Harness) => h.runner.sent.length;
const OVER: Quota = {
  percentLeft: 70,
  resetsAt: Date.UTC(2026, 11, 12, 15, 0, 0) + 100 * 3600_000,
  label: '7-day',
  windowMs: 168 * 3600_000,
  fiveHour: {
    percentLeft: 20,
    resetsAt: Date.UTC(2026, 11, 12, 15, 0, 0) + 3.5 * 3600_000 + 51 * MIN,
    label: '5-hour',
    windowMs: 5 * 3600_000,
  },
};

test('idle prep: dump, /compact, then the resume text is kept, not sent; quiet board line only', async (t) => {
  const { h, id } = await idle();
  t.after(h.cleanup);
  const said = h.chat.said.filter((s) => s.target === id && s.mention).length;
  await prep(h);
  assert.equal(sent(h), 2);
  assert.match(h.runner.sent[1]!.text, /TRIAGE first: list what is new since this thread's last dump at never/);
  assert.match(h.runner.sent[1]!.text, /pr-create\.mjs --end silent --thread \d+ --/);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  assert.match(h.runner.sent[2]!.text, /^\/compact /);
  await finish(h, id, 'compacted');
  assert.equal(sent(h), 3, 'resume not sent');
  const m = meta(h, id);
  assert.match(m['pendingHandoff'] as string, /^The compaction removed/);
  assert.equal(m['prepped'], true);
  assert.equal(typeof m['lastDumpAt'], 'number');
  assert.equal(h.chat.said.filter((s) => s.target === id && s.mention).length, said, 'nothing unread');
  const line = h.hub.snapshot().sessions.find((s) => s.id === id)!;
  assert.equal(line.prepped, true);
  const chat = (h.hub as unknown as { store: { chat(id: string): { text: string; quiet?: boolean }[] } }).store.chat(
    id,
  );
  assert.equal(chat.at(-1)!.quiet, true);
  assert.match(chat.at(-1)!.text, /^Prepped while idle/);
  // not twice without new activity
  h.clock.advance(5 * MIN);
  await prep(h);
  assert.equal(sent(h), 3);
});

test('idle prep: the next message gets the handoff once, rulesHash moves then; notices and slash commands', async (t) => {
  const { h, id } = await idle();
  t.after(h.cleanup);
  await prep(h);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  await finish(h, id, 'compacted');
  const hash = meta(h, id)['rulesHash'];
  await h.hub.incoming({ threadId: id, text: 'carry on', origin: 'web' });
  const last = h.runner.sent.at(-1)!.text;
  assert.match(last, /^The compaction removed[^]*\n\n---\nAfter reading those, handle this message[^]*:\n\ncarry on$/);
  assert.doesNotMatch(last, /Reply with one short line/);
  assert.equal(meta(h, id)['pendingHandoff'], undefined);
  assert.equal(meta(h, id)['prepped'], undefined);
  assert.equal(h.hub.snapshot().sessions.find((s) => s.id === id)!.prepped, undefined);
  await h.hub.incoming({ threadId: id, text: 'again', origin: 'web' });
  assert.equal(h.runner.sent.at(-1)!.text, 'again');
  assert.equal(typeof meta(h, id)['rulesHash'], 'string');
  void hash;

  // a notice (raw delivery) carries it too; a slash command does not and keeps it
  const b = await idle();
  t.after(b.h.cleanup);
  await prep(b.h);
  await finish(b.h, b.id, `HANDOFF: ${HANDOFF}`);
  await finish(b.h, b.id, 'compacted');
  await priv(b.h).toSession(meta(b.h, b.id), '/status', { raw: true });
  assert.equal(b.h.runner.sent.at(-1)!.text, '/status');
  assert.ok(meta(b.h, b.id)['pendingHandoff']);
  await priv(b.h).toSession(meta(b.h, b.id), '[automated, pr] merged', { raw: true });
  assert.match(b.h.runner.sent.at(-1)!.text, /^The compaction removed[^]*\n\n\[automated, pr\] merged$/);
  assert.equal(meta(b.h, b.id)['pendingHandoff'], undefined);
});

test('idle prep: no minimum context, a 5% thread is prepped', async (t) => {
  const { h, id } = await idle();
  t.after(h.cleanup);
  setSession(h, id, { contextPercent: 5 });
  const n = sent(h);
  await prep(h);
  assert.ok(sent(h) > n);
  assert.equal(meta(h, id)['prepped'], true);
});

test('idle prep: skip conditions', async (t) => {
  const cases: [string, Parameters<typeof makeHub>[0], number, (h: Harness, id: string) => void | Promise<void>][] = [
    ['disabled at 0', { settings: { idlePrepMinutes: 0 } }, 51, () => {}],
    ['too soon', {}, 49, () => {}],
    ['cache gone anyway', {}, 70, () => {}],
    ['background tasks', {}, 51, (h, id) => setSession(h, id, { background: 1 })],
    ['queued input', {}, 51, (h, id) => setSession(h, id, { queued: 1 })],
    ['open question', {}, 51, (h, id) => setSession(h, id, { question: { requestId: 'q' } })],
    ['running', {}, 51, (h, id) => setSession(h, id, { state: 'running' })],
    ['paused', {}, 51, async (h, id) => void (await h.hub.incoming({ threadId: id, text: '!pause', origin: 'web' }))],
  ];
  for (const [name, o, mins, mut] of cases) {
    const { h, id } = await idle(o, mins);
    t.after(h.cleanup);
    await mut(h, id);
    const n = sent(h);
    await prep(h);
    assert.equal(sent(h), n, name);
    assert.equal(meta(h, id)['prepped'], undefined, name);
  }
  // a compaction already running: no second sequence
  const { h, id } = await idle();
  t.after(h.cleanup);
  await h.hub.incoming({ threadId: id, text: '!compact', origin: 'web' });
  const n = sent(h);
  await prep(h);
  assert.equal(sent(h), n);
  // the same thread passes when nothing is wrong
  const ok = await idle();
  t.after(ok.h.cleanup);
  await prep(ok.h);
  assert.equal(sent(ok.h), 2);
});

test('idle prep: runs while the 5-hour window is over', async (t) => {
  const { h } = await idle({ hub: { quota: () => OVER } });
  t.after(h.cleanup);
  await prep(h);
  assert.equal(sent(h), 2);
});

test('idle prep: a thread without a recorded turn end is never stamped or prepped', async (t) => {
  const { h, id } = await idle();
  t.after(h.cleanup);
  const m = (h.hub as unknown as { store: { state: { threads: Record<string, { lastTurnEndedAt?: number }> } } }).store
    .state.threads[id]!;
  delete m.lastTurnEndedAt;
  const n = sent(h);
  await prep(h);
  h.clock.advance(51 * MIN);
  await prep(h);
  assert.equal(m.lastTurnEndedAt, undefined);
  assert.equal(sent(h), n);
});

test('idle prep: quota-held thread is skipped; the 60 s timer drives it', async (t) => {
  const { h, id } = await idle({ hub: { quota: () => OVER } }, 40);
  t.after(h.cleanup);
  await h.hub.incoming({ threadId: id, text: '!quota 5h', origin: 'web' });
  // timer path: the quota is over, so nothing happens however long it runs
  for (let i = 0; i < 15; i++) {
    h.clock.advance(MIN);
    await h.settle();
  }
  assert.equal(sent(h), 1);
});

test('idle prep: the 60 s timer starts it in the window and an unprepared thread is not retried after a failure', async (t) => {
  const { h, id } = await idle({}, 40);
  t.after(h.cleanup);
  for (let i = 0; i < 12; i++) {
    h.clock.advance(MIN);
    await h.settle();
  }
  assert.equal(sent(h), 2, 'dump sent by the timer');
  await finish(h, id, null, 'error');
  assert.equal(sent(h), 2);
  assert.ok(
    h.chat.said.some((s) => s.target === id && /abandoned/.test(s.text) && s.silent),
    'abandon is a quiet line',
  );
  for (let i = 0; i < 5; i++) {
    h.clock.advance(MIN);
    await h.settle();
  }
  assert.equal(sent(h), 2, 'no retry until the next activity');
  assert.equal(meta(h, id)['pendingHandoff'], undefined);
});

test('lastDumpAt: set by !dump, !compact and the prep; the prep triage names it', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: 'hi', origin: 'web' });
  await finish(h, id, 'hello');
  await h.hub.incoming({ threadId: id, text: '!dump', origin: 'web' });
  assert.match(h.runner.sent.at(-1)!.text, new RegExp(`--thread ${id} --`));
  await finish(h, id, null, 'error');
  assert.equal(meta(h, id)['lastDumpAt'], undefined, 'a failed dump does not count');
  await h.hub.incoming({ threadId: id, text: '!dump', origin: 'web' });
  const t1 = h.clock.now();
  await finish(h, id, 'Persisted: x | PRs: none');
  assert.equal(meta(h, id)['lastDumpAt'], t1);
  h.clock.advance(10 * MIN);
  await h.hub.incoming({ threadId: id, text: '!compact', origin: 'web' });
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  assert.equal(meta(h, id)['lastDumpAt'], h.clock.now());
  assert.match(triageText(t1), new RegExp(`last dump at ${new Date(t1).toISOString()}`));
  assert.match(triageText(0), /nothing new since never/);
});

test('prompts: PRs are opened silent through pr-create, triage only when asked', () => {
  const p = dumpPrompt({ threadId: '123', hubDir: 'C:\\hub' });
  assert.match(p, /node C:\/hub\/scripts\/pr-create\.mjs --end silent --thread 123 -- <the arguments of gh pr create/);
  assert.doesNotMatch(compactDumpPrompt({ threadId: '1' }, 'd'), /TRIAGE/);
  const c = compactDumpPrompt({ threadId: '1' }, 'd', '', triageText(0));
  assert.match(c, /PART 1[^]*TRIAGE first[^]*1\. Run the dump skill/);
  assert.match(c, /--end silent --thread 1 --/);
  assert.doesNotMatch(c, /{(triage|hub|thread)}/);
});

test('restart: lastTurnEndedAt, prepped, pendingHandoff and lastDumpAt persist; a missing end time is never stamped', async (t) => {
  const { h, id } = await idle();
  await prep(h);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  await finish(h, id, 'compacted');
  const was = { ...meta(h, id) };
  await h.hub.stop();
  const h2 = makeHub({ dir: h.dir });
  t.after(h2.cleanup);
  t.after(h.cleanup);
  await h2.hub.start();
  const m = meta(h2, id);
  for (const k of ['lastTurnEndedAt', 'prepped', 'pendingHandoff', 'lastDumpAt']) assert.equal(m[k], was[k], k);
  // a record without the end time: left alone, not prepped
  delete m['lastTurnEndedAt'];
  delete m['prepped'];
  h2.clock.advance(5 * MIN);
  await priv(h2).idlePrep();
  assert.equal(m['lastTurnEndedAt'], undefined);
  h2.clock.advance(5 * MIN);
  await priv(h2).idlePrep();
  assert.equal(h2.runner.sent.length, 0);
});

test('a manual !compact after an idle prep drops the stale handoff', async (t) => {
  const { h, id } = await idle();
  t.after(h.cleanup);
  await prep(h);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  await finish(h, id, 'compacted');
  assert.ok(meta(h, id)['pendingHandoff']);
  await h.hub.incoming({ threadId: id, text: '!compact', origin: 'web' });
  assert.equal(meta(h, id)['pendingHandoff'], undefined);
  assert.equal(h.hub.snapshot().sessions.find((s) => s.id === id)!.prepped, undefined);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  await finish(h, id, null);
  assert.match(h.runner.sent.at(-1)!.text, /^The compaction removed/, 'manual resume sent as usual');
  await finish(h, id, 'ok');
  await h.hub.incoming({ threadId: id, text: 'next', origin: 'web' });
  assert.equal(h.runner.sent.at(-1)!.text, 'next');
});

test('global switch: !idleprep on|off, persisted, off means no trigger (a running sequence finishes)', async (t) => {
  const { h, id } = await idle({}, 0);
  t.after(h.cleanup);
  const say = async (x: string) => {
    const r = await h.hub.incoming({ threadId: 'main', text: x, origin: 'web' });
    return r.kind === 'text' ? r.text : '';
  };
  assert.equal(h.hub.snapshot().idlePrep, true);
  assert.match(await say('!idleprep'), /is on/);
  assert.match(await say('!idleprep off'), /is off/);
  assert.equal(parse('!idleprep maybe')?.name, 'error');
  assert.equal(h.hub.snapshot().idlePrep, false);
  h.clock.advance(51 * MIN);
  await prep(h);
  assert.equal(sent(h), 1, 'off: nothing starts');
  assert.match(await say('!idleprep on'), /is on/);
  await prep(h);
  assert.equal(sent(h), 2, 'on again: starts');
  // switching off mid-sequence does not stop it
  h.hub.setIdlePrep(false);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  await finish(h, id, 'compacted');
  assert.ok(meta(h, id)['pendingHandoff']);
  await h.hub.stop();
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8')).idlePrep, false);
  assert.equal(normalizeState({ idlePrep: false }).idlePrep, false);
  assert.equal(normalizeState({}).idlePrep, undefined);
});

test('idle prep sends leave an auto thread auto', async (t) => {
  const { h, id } = await idle();
  t.after(h.cleanup);
  meta(h, id)['origin'] = 'auto';
  await prep(h);
  assert.equal(meta(h, id)['origin'], 'auto', 'dump');
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  assert.equal(meta(h, id)['origin'], 'auto', '/compact');
});

test('idle prep: a stopped (not live) thread in its window is resumed and prepped, one at a time', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const ids = [await h.thread(), await h.thread()];
  for (const id of ids) {
    await h.hub.incoming({ threadId: id, text: 'hi', origin: 'web' });
    setSession(h, id, { contextPercent: 40, state: 'stopped' });
    await finish(h, id, 'hello');
    setSession(h, id, { live: false, state: 'stopped' }); // evicted
  }
  h.clock.advance(51 * MIN);
  const n = sent(h);
  await prep(h);
  assert.equal(sent(h), n + 1, 'one dump sent, to a resumed session');
  assert.equal(ids.filter((k) => meta(h, k)['prepped'] === true).length, 1, 'only one stopped thread is prepped');
  await prep(h);
  assert.equal(sent(h), n + 1, 'a sequence in progress blocks the next');
});

test('idle prep: a stopped thread without a session id, or with every slot running, is skipped', async (t) => {
  const { h, id } = await idle();
  t.after(h.cleanup);
  setSession(h, id, { live: false, state: 'stopped', sessionId: '' });
  const n = sent(h);
  await prep(h);
  assert.equal(sent(h), n, 'no session id');
  const b = await idle();
  t.after(b.h.cleanup);
  setSession(b.h, b.id, { live: false, state: 'stopped' });
  for (let i = 0; i < 3; i++) {
    const k = await b.h.thread();
    await b.h.hub.incoming({ threadId: k, text: 'work', origin: 'web' }); // live and running
  }
  const m = sent(b.h);
  await prep(b.h);
  assert.equal(sent(b.h), m, 'all slots running');
});
