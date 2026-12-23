// k3s state labels check: a throwaway dev hub (loopback, fake data) whose PR feed is the real PrFeed over stub PRs that carry the
// automated-review/* labels; opens the Ready / Editing / Pending / Reviewing popups and screenshots them.
//   PW_DIR=<dir with node_modules/playwright-core> PORT=18490 node scripts/k3s-labels-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';
import { PrFeed } from '../src/service/prs.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18490';
const [shotDir] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k3s-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const raw = (n, title, label, over = {}) => ({
  repo: 'acme/widgets',
  number: n,
  url: `https://github.com/acme/widgets/pull/${n}`,
  title,
  author: 'agent',
  isDraft: false,
  headSha: HEAD,
  updatedAt: new Date(now - 600_000).toISOString(),
  reviewRequestedFrom: ['owner'],
  checks: [],
  labels: ['automated-review', `automated-review/${label}`],
  reviewLabel: label,
  agentReview: null,
  ...over,
});
const list = [
  raw(1, 'feat: label ready, review at head', 'ready', { agentReview: { sha: HEAD, findings: 0 } }),
  raw(2, 'fix: label ready, but a new push (stale)', 'ready', { agentReview: { sha: OLD, findings: 0 } }),
  raw(3, 'fix: label findings, review at head', 'findings', { agentReview: { sha: HEAD, findings: 3 } }),
  raw(4, 'fix: label error, no review', 'error'),
  raw(5, 'feat: label pending', 'pending'),
  raw(6, 'feat: label reviewing', 'reviewing'),
];
const feed = new PrFeed({ githubUser: 'owner', agentUser: 'agent', fetch: async () => list });
svc.hub.prFeed = feed;
await feed.poll();
svc.hub.publish();
console.log(
  feed
    .cards()
    .map((c) => `${c.state} | ${c.tag} | ${c.detail} | ${c.title}`)
    .join('\n'),
);
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`);
await page.waitForSelector('#top .chip', { state: 'attached' });
for (const name of ['Ready', 'Editing', 'Pending', 'Reviewing']) {
  const chip = page.locator('#top .chip', { has: page.locator(`small:text-is("${name}")`) });
  if (!(await chip.count())) {
    console.log('no chip', name);
    continue;
  }
  await chip.first().click();
  await page.waitForTimeout(500);
  if (shotDir) {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, `${name.toLowerCase()}.png`) });
  }
  await page.keyboard.press('Escape');
}
await browser.close();
process.exit(0);
