// Question-timeout check: three throwaway dev hubs (fake runner, no Discord, fake data) with a short question timeout set through
// HUB_QUESTION_TIMEOUT_SEC, headless Chrome. Screenshots: active with countdown, amber (last 5 minutes), expired on the board, and
// an answer after expiry. Not part of make check. Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/question-timeout-check.mjs [outDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT ?? '18481');
const out = process.argv[2] ?? 'C:/Users/thele/AppData/Local/discord-agent-hub/out/question-timeout';
fs.mkdirSync(out, { recursive: true });
const { start, parseArgs } = await import(pathToFileURL(path.resolve('src/main.ts')).href);
const { FakeRunner } = await import(pathToFileURL(path.resolve('testkit/fake-runner.ts')).href);
const { NullChat } = await import(pathToFileURL(path.resolve('testkit/null-chat.ts')).href);

const Q = {
  requestId: 'r1',
  questions: [
    {
      question: 'Which database should the new service use?',
      header: 'Database',
      multiSelect: false,
      options: [
        { label: 'SQLite', description: 'One file, no server' },
        { label: 'PostgreSQL', description: 'Needs a server on the Pi' },
      ],
    },
  ],
};
let bad = 0;
const check = (name, ok) => (console.log(ok ? 'OK  ' : 'FAIL', name), ok || bad++);

async function scenario(sec, port, body) {
  process.env.HUB_QUESTION_TIMEOUT_SEC = String(sec);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-'));
  fs.mkdirSync(dir + '/state/out', { recursive: true });
  fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
  const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  fs.writeFileSync(
    dir + '/state/sessions.json',
    JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
  );
  const runner = new FakeRunner();
  const svc = await start(
    { ...parseArgs(['--config-dir', dir, '--port', String(port)]), devInsecureLoopback: true },
    { runner, chat: new NullChat() },
  );
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await svc.hub.incoming({ threadId: 'main', text: '!new Database choice', origin: 'web' });
    const id = svc.hub.snapshot().sessions[0].id;
    await svc.hub.incoming({ threadId: id, text: 'go', origin: 'web' });
    runner.sessions.get(id).question = Q;
    runner.emit({ type: 'question.asked', key: id, question: Q });
    await new Promise((r) => setTimeout(r, 300));
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${port}/` }]);
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('.s');
    await page.click('.s:has-text("Database choice")');
    await page.waitForSelector('.q');
    await body({ page, runner, svc, id });
  } finally {
    const cap = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 4000))]); // close/stop may wait on open sockets
    await cap(browser.close());
    await cap(svc.stop());
  }
}

// 1. active with a countdown (20 minutes), then an answer is refused when the deadline has passed is shown in scenario 3
await scenario(20 * 60, PORT, async ({ page }) => {
  const t = await page.textContent('.q .qtime');
  check(`active card shows the countdown (${t})`, /^Answer within (19|20) min$/.test(t));
  check('not amber with 20 minutes left', !(await page.$('.q .qtime.amber')));
  await page.screenshot({ path: path.join(out, '1-active-countdown.png') });
});

// 2. amber in the last five minutes (4 minutes)
await scenario(4 * 60, PORT + 1, async ({ page }) => {
  const t = await page.textContent('.q .qtime');
  check(`card shows ${t}`, /^Answer within [34] min$/.test(t));
  check('amber in the last 5 minutes', !!(await page.$('.q .qtime.amber')));
  await page.screenshot({ path: path.join(out, '2-amber-last-5-min.png') });
});

// 3. expires (6 s): card greys out, runner is told, thread no longer waiting, a late answer is refused
await scenario(6, PORT + 2, async ({ page, runner, svc, id }) => {
  await page.waitForSelector('.q.expired', { timeout: 15000 });
  const note = await page.textContent('.q .note');
  check(`expired card says "${note}"`, /^Expired: no answer in 6 s$/.test(note));
  check('submit hidden', !(await page.isVisible('.q button.pri')));
  check(
    'runner told once, with the message',
    runner.expired.length === 1 && /did not answer within 6 s/.test(runner.expired[0].message),
  );
  check('thread no longer asking', svc.hub.snapshot().sessions[0].asking === false);
  const late = await page.evaluate(
    async ([tid]) => {
      const r = await fetch('/api/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          threadId: tid,
          requestId: 'r1',
          answers: { 'Which database should the new service use?': 'SQLite' },
        }),
      });
      return r.json();
    },
    [id],
  );
  check('late answer refused as expired', late.ok === false && late.expired === true);
  check('late answer never reached the runner', runner.answers.length === 0);
  await page.screenshot({ path: path.join(out, '3-expired.png') });
});
console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
