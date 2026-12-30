import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  configDir,
  defaultReviewScriptsDir,
  loadConfig,
  loadSettings,
  loadToken,
  parseConfig,
  parseToken,
  stateDirDefault,
} from '../src/config.ts';
import { transcribeDefault } from '../src/service/media.ts';

const ids = {
  applicationId: '1'.repeat(18),
  guildId: '2'.repeat(18),
  mainChannelId: '3'.repeat(19),
  userId: '4'.repeat(18),
};

test('configDir: APPDATA on Windows, XDG or ~/.config elsewhere', () => {
  assert.equal(
    configDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32', 'x'),
    'C:\\Users\\u\\AppData\\Roaming\\discord-agent-hub',
  );
  assert.throws(() => configDir({}, 'win32', 'x'), /APPDATA/);
  assert.equal(configDir({ XDG_CONFIG_HOME: '/x/cfg' }, 'linux', '/home/u'), '/x/cfg/discord-agent-hub');
  assert.equal(configDir({}, 'linux', '/home/u'), '/home/u/.config/discord-agent-hub');
});

test('parseConfig accepts snowflake strings and strips a BOM', () => {
  assert.deepEqual(parseConfig('\uFEFF' + JSON.stringify({ ...ids, extra: 1 })), ids);
});

test('parseConfig names every bad key', () => {
  assert.throws(() => parseConfig(JSON.stringify({ ...ids, guildId: 123, userId: 'abc' })), /guildId, userId/);
  assert.throws(() => parseConfig('null'), /JSON object/);
});

test('parseToken reads DISCORD_BOT_TOKEN only', () => {
  assert.equal(parseToken('\uFEFFOTHER=1\nDISCORD_BOT_TOKEN= a.b.c \n'), 'a.b.c');
  assert.equal(parseToken('OTHER=1\n'), undefined);
});

test('loadConfig and loadToken read the folder and report missing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cfg-'));
  try {
    assert.throws(() => loadToken(dir), /no secrets.env/);
    fs.writeFileSync(path.join(dir, 'secrets.env'), 'X=1\n');
    assert.throws(() => loadToken(dir), /no DISCORD_BOT_TOKEN/);
    fs.writeFileSync(path.join(dir, 'secrets.env'), 'DISCORD_BOT_TOKEN=t.o.k\n');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(ids));
    assert.equal(loadToken(dir), 't.o.k');
    assert.deepEqual(loadConfig(dir), ids);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const withDir = (cfg: unknown, fn: (dir: string) => void) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cfg-'));
  try {
    if (cfg !== undefined)
      fs.writeFileSync(path.join(dir, 'config.json'), typeof cfg === 'string' ? cfg : JSON.stringify(cfg));
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const abs = path.resolve(os.tmpdir(), 'x');

test('loadSettings: defaults with no file or only the IDs', () => {
  for (const cfg of [undefined, ids]) {
    withDir(cfg, (dir) => {
      const s = loadSettings(dir, { LOCALAPPDATA: 'C:\\L', XDG_STATE_HOME: '/st' });
      assert.deepEqual(s.board, { host: '127.0.0.1', port: 8443 });
      assert.deepEqual(s.runner, { url: 'http://127.0.0.1:8420' });
      assert.equal(s.drop, undefined);
      assert.deepEqual(s.transcribeCommand, transcribeDefault(s.sourceRoot));
      assert.ok(!s.transcribeCommand.some((a) => a.includes('{source}')));
      assert.equal(s.maxLiveSessions, 2);
      // no personal defaults: without both identities the PR feed is off
      assert.equal(s.githubUser, undefined);
      assert.equal(s.agentUser, undefined);
      assert.deepEqual(s.prOwners, []);
      assert.deepEqual(s.autoReviewOwners, ['jewzaam-labs']);
      assert.equal(s.quotaFile, undefined);
      assert.deepEqual(s.fileRoots, [path.join(s.stateDir, 'out')]);
      assert.equal(s.sourceRoot, path.join(os.homedir(), 'source'));
      assert.equal(
        s.quarantineRoot,
        process.platform === 'win32' ? 'C:\\quarantine' : path.join(os.homedir(), 'quarantine'),
      );
    });
  }
});

test('stateDirDefault per platform', () => {
  assert.equal(stateDirDefault({ LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\h'), 'C:\\L\\discord-agent-hub');
  assert.equal(stateDirDefault({ XDG_STATE_HOME: '/st' }, 'linux', '/h'), '/st/discord-agent-hub');
  assert.equal(stateDirDefault({}, 'linux', '/h'), '/h/.local/state/discord-agent-hub');
});

test('loadSettings: every key is read', () => {
  const board = { host: '0.0.0.0', port: 9443, tlsCert: abs, tlsKey: abs, origin: 'https://hub.home:9443' };
  const runner = { url: 'http://127.0.0.1:1234', tokenFile: abs };
  const drop = { url: 'https://drop.home', secretFile: abs, folderRoot: abs };
  const rest = {
    transcribeCommand: ['t', '{file}'],
    quarantineRoot: abs,
    sourceRoot: abs,
    fileRoots: [abs],
    stateDir: abs,
    maxLiveSessions: 4,
    githubUser: 'a',
    agentUser: 'b',
    prOwners: ['a', 'b-org'],
    autoReviewOwners: ['x', 'Y-org'],
    quotaFile: abs,
    autoCompactPct: 70,
    questionTimeoutMin: 30,
  };
  withDir({ ...ids, board, runner, drop, ...rest }, (dir) => {
    const s = loadSettings(dir);
    assert.deepEqual(s, { board, runner, drop, ...rest });
  });
});

test('loadSettings: prOwners defaults to the configured identities', () => {
  withDir({ ...ids, githubUser: 'u', agentUser: 'a' }, (dir) =>
    assert.deepEqual(loadSettings(dir).prOwners, ['u', 'a']),
  );
  withDir({ ...ids, githubUser: 'u' }, (dir) => assert.deepEqual(loadSettings(dir).prOwners, ['u']));
});

test('loadSettings rejects bad values naming the key', () => {
  const bad: [unknown, RegExp][] = [
    [{ board: { port: 0 } }, /board\.port/],
    [{ board: { port: 70000 } }, /board\.port/],
    [{ board: { port: '80' } }, /board\.port/],
    [{ board: 5 }, /"board" must be an object/],
    [{ board: { tlsCert: 'rel/cert.pem' } }, /board\.tlsCert.*absolute/],
    [{ board: { host: '' } }, /board\.host/],
    [{ runner: { url: 'ftp://x' } }, /runner\.url/],
    [{ runner: { url: 'nope' } }, /runner\.url/],
    [{ drop: { url: 'https://d' } }, /"drop" needs/],
    [{ drop: { url: 'https://d', secretFile: abs } }, /board\.origin/],
    [{ drop: { url: 'http://remote-host', secretFile: abs } }, /drop\.url.*https/],
    [{ board: { origin: 'http://remote-host' } }, /board\.origin.*https/],
    [{ transcribeCommand: [] }, /transcribeCommand/],
    [{ transcribeCommand: [1] }, /transcribeCommand/],
    [{ fileRoots: ['rel'] }, /fileRoots/],
    [{ fileRoots: 'x' }, /fileRoots/],
    [{ stateDir: 'rel' }, /stateDir/],
    [{ maxLiveSessions: 0 }, /maxLiveSessions/],
    [{ githubUser: 3 }, /githubUser/],
    [{ prOwners: 'a' }, /prOwners/],
    [{ prOwners: ['x" OR'] }, /prOwners/],
    [{ autoReviewOwners: 'a' }, /autoReviewOwners/],
    [{ autoReviewOwners: ['x" OR'] }, /autoReviewOwners/],
    [{ bumpSourceOwners: 'a' }, /bumpSourceOwners/],
    [{ bumpSourceOwners: ['x" OR'] }, /bumpSourceOwners/],
    [{ bumpAuthors: 'a' }, /bumpAuthors/],
    [{ bumpAuthors: ['x" OR'] }, /bumpAuthors/],
    [{ bumpAuthors: ['a[b]'] }, /bumpAuthors/],
    [{ bumpAuthors: ['[bot]'] }, /bumpAuthors/],
    [[], /JSON object/],
  ];
  for (const [cfg, re] of bad) withDir(cfg, (dir) => assert.throws(() => loadSettings(dir), re, JSON.stringify(cfg)));
  withDir('{not json', (dir) => assert.throws(() => loadSettings(dir)));
});

test('loadSettings: external locations are optional, absolute paths', () => {
  const abs = path.resolve('/x/memory.ps1');
  withDir({ ...ids }, (dir) => {
    const s = loadSettings(dir, {});
    assert.equal(s.memoryScript, undefined);
    assert.ok(fs.existsSync(path.join(defaultReviewScriptsDir, 'pack-findings.ps1')));
  });
  withDir({ ...ids, memoryScript: abs }, (dir) => assert.equal(loadSettings(dir, {}).memoryScript, abs));
  withDir({ ...ids, memoryScript: 'rel.ps1' }, (dir) =>
    assert.throws(() => loadSettings(dir, {}), /memoryScript.*absolute/),
  );
});

test('loadSettings: the removed reviewStartScript / reviewCancelScript keys in an old config.json are ignored', () => {
  const rel = { reviewStartScript: 'rel.ps1', reviewCancelScript: '/x/c.ps1' };
  withDir({ ...ids, ...rel }, (dir) => {
    const s = loadSettings(dir, {}) as unknown as Record<string, unknown>;
    assert.equal(s.reviewStartScript, undefined);
    assert.equal(s.reviewCancelScript, undefined);
  });
});

test('loadSettings: warns when a fileRoot contains the home folder or the source root', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  withDir({ fileRoots: [path.resolve(os.homedir(), '..')] }, (dir) => loadSettings(dir));
  assert.ok(warn.mock.callCount() >= 1);
  warn.mock.resetCalls();
  withDir({ fileRoots: [abs] }, (dir) => loadSettings(dir));
  assert.equal(warn.mock.callCount(), 0);
});

test('loadSettings: handoffDir and autoCompactPct', () => {
  const abs = path.resolve('/x/handoff');
  withDir({ ...ids }, (dir) => {
    const s = loadSettings(dir, {});
    assert.equal(s.handoffDir, undefined);
    assert.equal(s.autoCompactPct, 70);
  });
  withDir({ ...ids, handoffDir: abs, autoCompactPct: 0 }, (dir) => {
    const s = loadSettings(dir, {});
    assert.equal(s.handoffDir, abs);
    assert.equal(s.autoCompactPct, 0);
  });
  withDir({ ...ids, handoffDir: 'rel' }, (dir) => assert.throws(() => loadSettings(dir, {}), /handoffDir.*absolute/));
  for (const v of [-1, 101, 7.5, '70'])
    withDir({ ...ids, autoCompactPct: v }, (dir) => assert.throws(() => loadSettings(dir, {}), /autoCompactPct/));
});

test('loadSettings: questionTimeoutMin defaults to 30, accepts 1..30 and rejects the rest; env seconds override', () => {
  withDir({ ...ids }, (dir) => assert.equal(loadSettings(dir, {}).questionTimeoutMin, 30));
  withDir({ ...ids, questionTimeoutMin: 5 }, (dir) => assert.equal(loadSettings(dir, {}).questionTimeoutMin, 5));
  for (const v of [0, 31, 2.5, '10'])
    withDir({ ...ids, questionTimeoutMin: v }, (dir) =>
      assert.throws(() => loadSettings(dir, {}), /questionTimeoutMin/),
    );
  withDir({ ...ids }, (dir) => {
    assert.equal(loadSettings(dir, { HUB_QUESTION_TIMEOUT_SEC: '7' }).questionTimeoutSec, 7);
    assert.equal(loadSettings(dir, {}).questionTimeoutSec, undefined);
  });
});

test('loadSettings: bumpAuthors accepts users and app bot logins, absent = not set', () => {
  withDir({ ...ids, bumpAuthors: ['ci[bot]', 'image-bump[bot]', 'someone'] }, (dir) =>
    assert.deepEqual(loadSettings(dir).bumpAuthors, ['ci[bot]', 'image-bump[bot]', 'someone']),
  );
  withDir({ ...ids }, (dir) => assert.equal(loadSettings(dir).bumpAuthors, undefined));
});

test('loadSettings: bumpSourceOwners is read when set and left absent otherwise', () => {
  withDir({ ...ids, bumpSourceOwners: ['jewzaam', 'jewzaam-labs'] }, (dir) =>
    assert.deepEqual(loadSettings(dir).bumpSourceOwners, ['jewzaam', 'jewzaam-labs']),
  );
  withDir({ ...ids }, (dir) => assert.equal(loadSettings(dir).bumpSourceOwners, undefined));
});

test('loadSettings: alerts channelId and webhookId are optional but must be digits', () => {
  const at = (alerts: unknown) => {
    let out: ReturnType<typeof loadSettings> | undefined;
    withDir({ ...ids, alerts }, (dir) => void (out = loadSettings(dir, {})));
    return out!;
  };
  assert.deepEqual(at({ channelId: '123456789012345678' }).alerts, {
    channelId: '123456789012345678',
    threadName: 'k3s alert triage',
    prometheusUrl: 'http://prometheus.tail64dfcc.ts.net:9090',
  });
  assert.equal(
    at({ channelId: '123456789012345678', webhookId: '223456789012345678' }).alerts?.webhookId,
    '223456789012345678',
  );
  // channelId is optional: any alerts section enables alerts (the webhook route needs no Discord channel)
  assert.deepEqual(at({}).alerts, {
    threadName: 'k3s alert triage',
    prometheusUrl: 'http://prometheus.tail64dfcc.ts.net:9090',
  });
  assert.deepEqual(at({ prometheusUrl: 'http://127.0.0.1:9/', threadName: 'x' }).alerts, {
    threadName: 'x',
    prometheusUrl: 'http://127.0.0.1:9/',
  });
  assert.throws(() => at({ channelId: 'abc' }), /alerts.channelId/);
  assert.throws(() => at({ channelId: '123456789012345678', webhookId: 'abc' }), /alerts.webhookId/);
});

test('loadSettings: alerts.prometheusUrl must be an http(s) URL', () => {
  const at = (alerts: unknown) => withDir({ ...ids, alerts }, (dir) => void loadSettings(dir, {}));
  assert.doesNotThrow(() => at({ channelId: '123456789012345678', prometheusUrl: 'http://p.example:9090' }));
  assert.throws(() => at({ channelId: '123456789012345678', prometheusUrl: 'ftp://p' }), /alerts.prometheusUrl/);
});
