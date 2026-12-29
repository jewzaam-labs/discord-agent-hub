import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ALARMS, MAX_ALARM_TEXT, MAX_PINS, MAX_PIN_TEXT, HubStore, normalizeState } from '../src/service/state.ts';
import type { HubEvent } from '../src/service/types.ts';
import { alarmCount, alarmItems, alarmsOf, pinOpen, pinnedList, pinsOf, preview } from '../src/web/public/pins.js';
import { makeHub } from '../testkit/fake-runner.ts';

test('pins client logic: preview, default open state, lookup', () => {
  assert.equal(preview('\n## Title **bold**\nmore'), 'Title bold');
  assert.equal(preview('  \n'), '(empty)');
  assert.equal(preview('- `code` item'), 'code item');
  assert.equal(pinOpen({}, 'k', true), true);
  assert.equal(pinOpen({}, 'k', false), false);
  assert.equal(pinOpen({ k: 0 }, 'k', true), false);
  assert.equal(pinOpen({ k: 1 }, 'k', false), true);
  assert.deepEqual(pinsOf(undefined, 't'), []);
  assert.deepEqual(pinsOf({ pins: { t: [{ id: 'a', role: 'user', t: 1, text: 'x' }] } }, 't').length, 1);
});

test('pins state: malformed entries dropped, text and count capped, empty list omitted', () => {
  const good = { id: 'a', role: 'assistant', t: 1, text: 'x'.repeat(MAX_PIN_TEXT + 5) };
  const many = Array.from({ length: MAX_PINS + 3 }, (_, i) => ({ id: 'p' + i, role: 'user', t: i, text: 'y' }));
  const s = normalizeState({
    prefs: {
      pins: {
        t1: [good, { id: 'b', role: 'system', t: 1, text: 'x' }, { id: 5, role: 'user', t: 1, text: 'x' }, null],
        'bad id': [good],
        t2: [{ id: 'b', role: 'user', t: 'x', text: 'x' }],
        t3: many,
        t4: 'nope',
      },
    },
  });
  assert.deepEqual(Object.keys(s.prefs.pins!), ['t1', 't3']);
  assert.equal(s.prefs.pins!['t1']!.length, 1);
  assert.equal(s.prefs.pins!['t1']![0]!.text.length, MAX_PIN_TEXT);
  assert.equal(s.prefs.pins!['t3']!.length, MAX_PINS);
  assert.equal(normalizeState({}).prefs.pins, undefined);
});

test('hub: pin snapshots the stored message, is idempotent, unpins, persists, pushes prefs', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  await h.hub.incoming({ threadId: id, text: 'remember <img src=x onerror=alert(1)>', origin: 'web' });
  await h.hub.incoming({ threadId: id, text: '!todo one', origin: 'web' });
  const hist = h.hub.history(id);
  const user = hist.find((m) => m.role === 'user')!;
  const sys = hist.find((m) => m.role !== 'user')!;
  const events: HubEvent[] = [];
  h.hub.subscribe((e: HubEvent) => events.push(e));
  assert.equal(h.hub.setPin(id, 'nope', true), 'unknown', 'unknown message');
  assert.equal(h.hub.setPin(id, sys.id, true), 'unknown', 'a kind that cannot be pinned');
  assert.equal(h.hub.setPin(id, user.id, true), 'ok');
  assert.equal(h.hub.setPin(id, user.id, true), 'ok');
  const pins = h.hub.prefs().pins![id]!;
  assert.deepEqual(pins, [{ id: user.id, role: 'user', t: user.t, text: user.text }]);
  assert.equal(h.hub.prefs().pins![id] === h.hub.prefs().pins![id], false, 'a copy');
  assert.equal(events.filter((e) => e.type === 'prefs').length, 1, 'second pin is a no-op');
  await h.hub.stop();
  const st = new HubStore({ dir: h.settings.stateDir });
  st.load();
  assert.deepEqual(st.state.prefs.pins![id], pins);
});

test('hub: pinning past MAX_PINS is refused as full', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  await h.hub.incoming({ threadId: id, text: 'one', origin: 'web' });
  const user = h.hub.history(id).find((m) => m.role === 'user')!;
  const store = (h.hub as unknown as { store: HubStore }).store;
  store.state.prefs.pins = {
    [id]: Array.from({ length: MAX_PINS }, (_, i) => ({ id: 'p' + i, role: 'user' as const, t: i, text: 'x' })),
  };
  assert.equal(h.hub.setPin(id, user.id, true), 'full');
  assert.equal(h.hub.prefs().pins![id]!.length, MAX_PINS);
  assert.equal(h.hub.setPin(id, 'p0', false), 'ok', 'unpin still works when full');
  assert.equal(h.hub.setPin(id, user.id, true), 'ok');
});

test('hub: a voice message still waiting for its transcript cannot be pinned', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  const store = (h.hub as unknown as { store: HubStore }).store;
  store.addChat({ id: 'v1', threadId: id, role: 'voice', text: '', t: 1, pending: true });
  assert.equal(h.hub.setPin(id, 'v1', true), 'unknown');
  assert.equal(h.hub.prefs().pins?.[id], undefined);
  store.chat(id).find((m) => m.id === 'v1')!.pending = false;
  store.chat(id).find((m) => m.id === 'v1')!.text = '🎙 heard it';
  assert.equal(h.hub.setPin(id, 'v1', true), 'ok', 'pinnable once transcribed');
});

test('hub: unpin removes, drops the empty key, tolerates unknown ids', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('work');
  await h.hub.incoming({ threadId: id, text: 'one', origin: 'web' });
  const user = h.hub.history(id).find((m) => m.role === 'user')!;
  h.hub.setPin(id, user.id, true);
  assert.equal(h.hub.setPin(id, 'zzz', false), 'ok');
  assert.equal(h.hub.prefs().pins![id]!.length, 1);
  assert.equal(h.hub.setPin(id, user.id, false), 'ok');
  assert.equal(h.hub.prefs().pins![id], undefined);
});

test('alarms state: malformed entries dropped, text and count capped, empty list omitted', () => {
  const many = Array.from({ length: MAX_ALARMS + 3 }, (_, i) => ({ id: i, t: i, text: 'y' }));
  const s = normalizeState({
    prefs: {
      alarms: {
        t1: [
          { id: 1, t: 1, text: 'x'.repeat(MAX_ALARM_TEXT + 5) },
          { id: 'a', t: 1, text: 'x' },
          { id: 1.5, t: 1, text: 'x' },
          null,
        ],
        'bad id': [{ id: 1, t: 1, text: 'x' }],
        t2: [{ id: 1, t: 'x', text: 'x' }],
        t3: many,
        t4: 'nope',
      },
    },
  });
  assert.deepEqual(Object.keys(s.prefs.alarms!), ['t1', 't3']);
  assert.equal(s.prefs.alarms!['t1']!.length, 1);
  assert.equal(s.prefs.alarms!['t1']![0]!.text.length, MAX_ALARM_TEXT);
  assert.equal(s.prefs.alarms!['t3']!.length, MAX_ALARMS);
  assert.equal(s.prefs.alarms!['t3']![0]!.id, 3, 'the newest are kept');
  assert.equal(normalizeState({}).prefs.alarms, undefined);
});

test('alarms client logic: lookup, count, row chip sums', () => {
  const prefs = {
    alarms: {
      a: [
        { id: 1, t: 1, text: 'x' },
        { id: 2, t: 2, text: 'y' },
      ],
      b: [{ id: 3, t: 3, text: 'z' }],
    },
  };
  assert.deepEqual(alarmsOf(undefined, 'a'), []);
  assert.equal(alarmsOf(prefs, 'a').length, 2);
  assert.equal(alarmCount(prefs, 'a'), 2);
  assert.equal(alarmCount(prefs, 'none'), 0);
  assert.equal(alarmCount(prefs, ['a', 'b', 'none']), 3, 'collapsed group header sums its members');
  assert.deepEqual(
    alarmItems(prefs, new Set(['a', 'b'])).map((x) => x.threadId + x.id),
    ['a1', 'a2', 'b3'],
  );
  const mixed = { ...prefs, pins: { a: [{ id: 'p', role: 'user', t: 99, text: 'newer pin' }] } };
  assert.deepEqual(
    pinnedList(mixed, 'a').map((x) => x.kind),
    ['alarm', 'alarm', 'pin'],
    'alarms first, above a newer pin',
  );
  assert.deepEqual(pinnedList({}, 'a'), []);
  assert.deepEqual(
    alarmItems(prefs, 'b').map((x) => x.id),
    [3],
  );
});
