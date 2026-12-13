// Regression tests for the second review round (I0, I1, I2).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { denyList, hubGzDir, validate } from '../src/discord/files.ts';
import { DISCORD_FILE_LIMIT } from '../src/service/hub.ts';
import type { RawPr } from '../src/service/prs.ts';
import { makeHub } from '../testkit/fake-runner.ts';

const started = async (t: { after(f: () => unknown): void }, o?: Parameters<typeof makeHub>[0]) => {
  const h = makeHub(o);
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};
const final = async (h: ReturnType<typeof makeHub>, key: string, text: string) => {
  h.runner.emit({ type: 'assistant.text', key, text, final: true });
  await h.settle();
};

test('I0: the gzip copy of an oversize file passes the real validate (hub + adapter rules)', async (t) => {
  const h = await started(t);
  h.settings.fileRoots = [path.join(h.settings.stateDir, 'out')];
  const out = path.join(h.settings.stateDir, 'out');
  fs.mkdirSync(out, { recursive: true });
  const seen: ReturnType<typeof validate>[] = [];
  const say = h.chat.say.bind(h.chat);
  h.chat.say = async (target, msg) => {
    if (msg.files?.length)
      seen.push(
        validate(msg.files, {
          roots: h.settings.fileRoots,
          maxBytes: DISCORD_FILE_LIMIT,
          deny: denyList({ stateDir: h.settings.stateDir }),
          gzDir: hubGzDir(h.settings.stateDir),
        }),
      );
    return say(target, msg);
  };
  const id = await h.thread();
  const log = path.join(out, 'big.log');
  fs.writeFileSync(log, Buffer.alloc(DISCORD_FILE_LIMIT + 1));
  await final(h, id, `[[file:${log}]]`);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.rejected, []);
  assert.equal(seen[0]!.ok[0]!.name, 'big.log.gz');
});

test('I1: a failing merge instruction notifies once, retries silently, gives up after 10 tries with one notice', async (t) => {
  const forgot: string[] = [];
  const feed = {
    cards: () => [],
    lastError: null,
    announced: () => [],
    poll: async () => {},
    forget: (k: string) => forgot.push(k),
  };
  const h = await started(t, { hub: { prFeed: feed as never } });
  const id = await h.thread();
  await final(h, id, 'Opened https://github.com/o/r/pull/5');
  const pr = { repo: 'o/r', number: 5, author: 'agent', url: 'https://github.com/o/r/pull/5', headSha: 'abc' } as RawPr;
  const notices = (): string[] => h.chat.texts(id).filter((x) => /Could not reach/.test(x));
  for (let i = 1; i <= 12; i++) {
    h.runner.failNext('send', 500);
    h.hub.onApprovedGreen(pr);
    await h.settle();
    if (i === 1) assert.equal(notices().length, 1);
    if (i === 9) assert.equal(notices().length, 1, 'silent retries');
  }
  assert.equal(notices().length, 2);
  assert.match(notices()[1]!, /Giving up/);
  assert.equal(forgot.length, 9, 'no more retries after giving up');
});

test('I2: an absurd duration is refused by !in and schedules nothing', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const r = await h.hub.incoming({ threadId: id, text: '!in 99999999h x', origin: 'discord' });
  assert.match((r as { text: string }).text, /at most 366 days/);
  assert.equal(h.hub.snapshot().schedules.length, 0);
});
