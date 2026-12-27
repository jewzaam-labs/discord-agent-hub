import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HubStore, normalizeState } from '../src/service/state.ts';
import type { ChatMessage, HubEvent } from '../src/service/types.ts';
import { DEFAULT_COLORS, validateSettings } from '../src/web/public/settings.js';
import { readCount, unreadFrom } from '../src/web/public/unread.js';
import { makeHub } from '../testkit/fake-runner.ts';

const m = (id: string, role: ChatMessage['role'], t: number): ChatMessage => ({ id, threadId: 'x', role, text: id, t });
const list = [
  m('a', 'user', 1),
  m('b', 'assistant', 2),
  m('c', 'assistant', 3),
  m('d', 'user', 4),
  m('e', 'question', 5),
];

test('unread logic: no marker means everything not typed by the owner is unread', () => {
  assert.deepEqual(unreadFrom(list, undefined), { index: 1, count: 3 });
  assert.deepEqual(unreadFrom([], null), { index: -1, count: 0 });
});

test('unread logic: the marker message and what precedes it are read; the divider goes before the first unread', () => {
  assert.deepEqual(unreadFrom(list, { id: 'b', t: 2 }), { index: 2, count: 2 });
  assert.deepEqual(unreadFrom(list, { id: 'e', t: 5 }), { index: -1, count: 0 });
  // own messages after the marker are not unread: the divider skips them
  assert.deepEqual(unreadFrom(list, { id: 'c', t: 3 }), { index: 4, count: 1 });
});

test('unread logic: a marker that left the ring falls back to time; local notes never count', () => {
  assert.equal(readCount(list, { id: 'gone', t: 3 }), 3);
  assert.equal(readCount(list, { id: 'gone', t: 99 }), 5);
  assert.equal(readCount(list, { id: 'gone', t: 0 }), 0);
  const withLocal = [...list, m('local-1', 'system', 6)];
  assert.deepEqual(unreadFrom(withLocal, { id: 'e', t: 5 }), { index: -1, count: 0 });
});

test('validateSettings: strict subset, colours lower-cased, anything else null', () => {
  assert.deepEqual(validateSettings({}), {});
  assert.deepEqual(validateSettings({ width: 'full', colors: { haiku: '#ABCDEF' } }), {
    width: 'full',
    colors: { haiku: '#abcdef' },
  });
  for (const bad of [
    null,
    [],
    'x',
    { width: 'toString' },
    { colors: { opus: 'red' } },
    { colors: { x: '#000000' } },
    { z: 1 },
  ])
    assert.equal(validateSettings(bad), null, JSON.stringify(bad));
});

test('normalizeState: prefs keep well-formed markers and settings only', () => {
  const s = normalizeState({
    prefs: {
      settings: { width: 'wide', colors: { opus: '#ABCDEF', sonnet: 'bad' } },
      read: { main: { id: 'a', t: 1 }, 'bad id': { id: 'a', t: 1 }, t2: { id: 5, t: 1 }, t3: { id: 'b', t: 'x' } },
    },
  });
  assert.equal(s.prefs.settings?.width, 'wide');
  assert.equal(s.prefs.settings?.colors.opus, '#abcdef');
  assert.equal(s.prefs.settings?.colors.sonnet, DEFAULT_COLORS.sonnet);
  assert.deepEqual(s.prefs.read, { main: { id: 'a', t: 1 } });
  assert.deepEqual(normalizeState({ prefs: 5 }).prefs, { settings: null, read: {} });
});

test('hub: unread counts follow messages and markers; only forward unless forced; pushed over events', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  const seen: HubEvent[] = [];
  h.hub.subscribe((e) => seen.push(e));
  await h.hub.incoming({ threadId: id, text: '!todo one', origin: 'web' }); // command reply: a system message
  await h.settle();
  const msgs = h.hub.history(id).filter((x) => x.role !== 'user');
  assert.ok(msgs.length >= 1);
  assert.equal(h.hub.snapshot().unread[id], msgs.length);
  assert.equal(h.hub.markRead(id, 'nope', false), false);
  const last = h.hub.history(id).at(-1)!;
  assert.equal(h.hub.markRead(id, last.id, false), true);
  assert.equal(h.hub.snapshot().unread[id], undefined);
  assert.deepEqual(h.hub.prefs().read[id], { id: last.id, t: last.t });
  assert.ok(seen.some((e) => e.type === 'prefs' && e.prefs.read[id]?.id === last.id));
  await Promise.resolve();
  assert.ok(seen.some((e) => e.type === 'state' && e.state.unread[id] === undefined));
  // markers never move back without force
  const first = h.hub.history(id)[0]!;
  h.hub.markRead(id, first.id, false);
  assert.equal(h.hub.prefs().read[id]?.id, last.id);
  // forced null: nothing read, everything is unread again
  h.hub.markRead(id, null, true);
  assert.equal(h.hub.prefs().read[id], undefined);
  assert.equal(h.hub.snapshot().unread[id], msgs.length);
});

test('hub: !quota replies stay in the history but never count as unread', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  const before = h.hub.snapshot().unread[id] ?? 0;
  const n = h.hub.history(id).length;
  for (const g of ['5h', 'both', 'never']) await h.hub.incoming({ threadId: id, text: '!quota ' + g, origin: 'web' });
  await h.settle();
  const added = h.hub
    .history(id)
    .slice(n)
    .filter((x) => x.role === 'system');
  assert.equal(added.length, 3);
  assert.ok(added.every((x) => x.quiet));
  assert.equal(h.hub.snapshot().unread[id] ?? 0, before);
  await h.hub.incoming({ threadId: id, text: '!todo one', origin: 'web' }); // other commands still count
  assert.ok((h.hub.snapshot().unread[id] ?? 0) > before);
  assert.deepEqual(unreadFrom([{ id: 'q', role: 'system', t: 1, quiet: true }], null), { index: -1, count: 0 });
});

test('hub: a malformed !quota and the main-thread hint still count as unread', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  const base = h.hub.snapshot().unread[id] ?? 0;
  await h.hub.incoming({ threadId: id, text: '!quota 5h', origin: 'web' });
  assert.equal(h.hub.snapshot().unread[id] ?? 0, base);
  await h.hub.incoming({ threadId: id, text: '!quota xyz', origin: 'web' });
  assert.equal(h.hub.snapshot().unread[id], base + 1);
  const mainBase = h.hub.snapshot().unread['main'] ?? 0;
  await h.hub.incoming({ threadId: 'main', text: '!quota 5h', origin: 'web' });
  assert.equal(h.hub.snapshot().unread['main'], mainBase + 1);
});

test('hub: settings merge, persist across a restart', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  await h.hub.incoming({ threadId: id, text: '!todo one', origin: 'web' });
  const last = h.hub.history(id).at(-1)!;
  h.hub.markRead(id, last.id, true);
  h.hub.setSettings({ width: 'full' });
  h.hub.setSettings({ colors: { opus: '#112233' } });
  const got = h.hub.prefs().settings!;
  assert.equal(got.width, 'full');
  assert.equal(got.colors.opus, '#112233');
  assert.equal(got.colors.haiku, DEFAULT_COLORS.haiku);
  h.hub.prefs().read['evil'] = { id: 'x', t: 1 }; // a copy: callers cannot mutate the state
  assert.equal(h.hub.prefs().read['evil'], undefined);
  // a second store on the same directory sees it after the debounce is flushed
  const file = path.join(h.settings.stateDir, 'hub.json');
  await h.hub.stop();
  const st = new HubStore({ dir: h.settings.stateDir });
  st.load();
  assert.equal(st.state.prefs.settings?.width, 'full');
  assert.deepEqual(st.state.prefs.read[id], { id: last.id, t: last.t });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0, 'owner-only');
});
