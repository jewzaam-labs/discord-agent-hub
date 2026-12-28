// Hub configuration: non-secret IDs in config.json, the bot token in secrets.env, both in one per-user folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PROMETHEUS_URL } from './service/alerts.ts';
import { transcribeDefault } from './service/media.ts';
import { DEFAULT_AUTO_REVIEW_OWNERS } from './service/prs.ts';
import type { HubSettings } from './service/types.ts';
import { parseJsonFile } from './util/store.ts';

export interface HubConfig {
  applicationId: string;
  guildId: string;
  mainChannelId: string;
  userId: string;
}

const KEYS = ['applicationId', 'guildId', 'mainChannelId', 'userId'] as const;
const SNOWFLAKE = /^\d{15,25}$/;

/** %APPDATA%\discord-agent-hub on Windows; $XDG_CONFIG_HOME (or ~/.config)/discord-agent-hub elsewhere. */
export function configDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === 'win32') {
    if (!env.APPDATA) throw new Error('APPDATA is not set');
    return path.win32.join(env.APPDATA, 'discord-agent-hub');
  }
  return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), 'discord-agent-hub');
}

const GH_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const GH_ACTOR = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/; // a user, or a GitHub App's bot login
// Files written by Windows PowerShell 5.1 often start with a UTF-8 byte order mark.
const stripBom = (s: string): string => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/** Parses config.json. IDs must be strings of digits (they exceed JavaScript's safe integer range). */
export function parseConfig(text: string): HubConfig {
  const raw = parseJsonFile(stripBom(text), 'config.json');
  if (typeof raw !== 'object' || raw === null) throw new Error('config.json must be a JSON object');
  const obj = raw as Record<string, unknown>;
  const bad = KEYS.filter((k) => typeof obj[k] !== 'string' || !SNOWFLAKE.test(obj[k] as string));
  if (bad.length) throw new Error(`config.json: missing or not a string of digits: ${bad.join(', ')}`);
  return {
    applicationId: obj.applicationId,
    guildId: obj.guildId,
    mainChannelId: obj.mainChannelId,
    userId: obj.userId,
  } as HubConfig;
}

/** Returns the DISCORD_BOT_TOKEN value from secrets.env text, or undefined. */
export function parseToken(text: string): string | undefined {
  const m = /^DISCORD_BOT_TOKEN=(.+)$/m.exec(stripBom(text));
  const token = m?.[1]?.trim();
  return token || undefined;
}

export function loadConfig(dir: string = configDir()): HubConfig {
  return parseConfig(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
}

export function loadToken(dir: string = configDir()): string {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, 'secrets.env'), 'utf8');
  } catch {
    throw new Error(`no secrets.env in ${dir} (run scripts/set-token)`);
  }
  const token = parseToken(text);
  if (!token) throw new Error(`no DISCORD_BOT_TOKEN in ${path.join(dir, 'secrets.env')}`);
  return token;
}

// ---------- settings (optional keys in the same config.json) ----------
export type LoadedSettings = HubSettings & { quotaFile?: string };

type Obj = Record<string, unknown>;

function section(root: Obj, key: string): Obj | undefined {
  const v = root[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new Error(`config.json: "${key}" must be an object`);
  return v as Obj;
}

function optStr(o: Obj | undefined, key: string, label: string): string | undefined {
  const v = o?.[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !v.trim()) throw new Error(`config.json: "${label}" must be a non-empty string`);
  return v;
}

function optPath(o: Obj | undefined, key: string, label: string): string | undefined {
  const v = optStr(o, key, label);
  if (v !== undefined && !path.isAbsolute(v)) throw new Error(`config.json: "${label}" must be an absolute path`);
  return v;
}

function optInt(o: Obj | undefined, key: string, label: string, min: number, max: number): number | undefined {
  const v = o?.[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw new Error(`config.json: "${label}" must be an integer ${min}..${max}`);
  return v;
}

/** True for the hosts where plain HTTP never leaves the machine. */
export const isLoopbackHost = (h: string): boolean =>
  ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(h.toLowerCase());

function optUrl(o: Obj | undefined, key: string, label: string, loopbackOnly = false): string | undefined {
  const v = optStr(o, key, label);
  if (v === undefined) return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`config.json: "${label}" must be a URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`config.json: "${label}" must be http(s)`);
  if (loopbackOnly && u.protocol === 'http:' && !isLoopbackHost(u.hostname))
    throw new Error(`config.json: "${label}" must be https unless it is 127.0.0.1, ::1 or localhost`);
  return v;
}

/** pack-findings.ps1 is vendored in this repo's scripts folder. */
export const defaultReviewScriptsDir = path.resolve(import.meta.dirname, '..', 'scripts');

/** Default runner URL: the runner's config port is 8420. */
export const DEFAULT_RUNNER_URL = 'http://127.0.0.1:8420';

export function stateDirDefault(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === 'win32')
    return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'discord-agent-hub');
  return path.posix.join(env.XDG_STATE_HOME || path.posix.join(home, '.local', 'state'), 'discord-agent-hub');
}

/** Reads the optional settings from config.json (missing file or keys: defaults); throws a named error on a bad value. */
export function loadSettings(
  dir: string = configDir(),
  env: NodeJS.ProcessEnv = process.env,
  warn: (msg: string) => void = console.warn,
): LoadedSettings {
  let root: Obj = {};
  try {
    const raw = parseJsonFile(stripBom(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')), 'config.json');
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error('config.json must be a JSON object');
    root = raw as Obj;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const board = section(root, 'board');
  const runner = section(root, 'runner');
  const drop = section(root, 'drop');
  const win = process.platform === 'win32';
  const home = os.homedir();

  const tlsCert = optPath(board, 'tlsCert', 'board.tlsCert');
  const tlsKey = optPath(board, 'tlsKey', 'board.tlsKey');
  const origin = optUrl(board, 'origin', 'board.origin', true);
  const tokenFile = optPath(runner, 'tokenFile', 'runner.tokenFile');

  let dropOut: HubSettings['drop'];
  if (drop) {
    const url = optUrl(drop, 'url', 'drop.url', true);
    const secretFile = optPath(drop, 'secretFile', 'drop.secretFile');
    if (!url || !secretFile) throw new Error('config.json: "drop" needs "url" and "secretFile"');
    if (!origin) throw new Error('config.json: "drop" needs "board.origin" (upload tokens carry an origin claim)');
    const folderRoot = optPath(drop, 'folderRoot', 'drop.folderRoot');
    dropOut = { url, secretFile, ...(folderRoot ? { folderRoot } : {}) };
  }

  const alertsSec = section(root, 'alerts');
  let alerts: HubSettings['alerts'];
  if (alertsSec) {
    const channelId = optStr(alertsSec, 'channelId', 'alerts.channelId');
    const webhookId = optStr(alertsSec, 'webhookId', 'alerts.webhookId');
    if (!channelId) throw new Error('config.json: "alerts" needs "channelId"');
    for (const [k, v] of [
      ['channelId', channelId],
      ['webhookId', webhookId],
    ] as const)
      if (v !== undefined && !SNOWFLAKE.test(v))
        throw new Error(`config.json: "alerts.${k}" must be a string of digits`);
    alerts = {
      channelId,
      ...(webhookId ? { webhookId } : {}),
      threadName: optStr(alertsSec, 'threadName', 'alerts.threadName') ?? 'k3s alert triage',
      prometheusUrl: optUrl(alertsSec, 'prometheusUrl', 'alerts.prometheusUrl') ?? DEFAULT_PROMETHEUS_URL,
    };
  }

  const tc = root.transcribeCommand;
  if (tc !== undefined && (!Array.isArray(tc) || !tc.length || tc.some((x) => typeof x !== 'string')))
    throw new Error('config.json: "transcribeCommand" must be a non-empty array of strings');

  const sourceRoot = optPath(root, 'sourceRoot', 'sourceRoot') ?? path.join(home, 'source');
  const stateDir = optPath(root, 'stateDir', 'stateDir') ?? stateDirDefault(env);
  // Default: a dedicated output folder only; the source root and the temp dir hold secrets and other users' files.
  let fileRoots = [path.join(stateDir, 'out')];
  const fr = root.fileRoots;
  if (fr !== undefined) {
    if (!Array.isArray(fr) || fr.some((x) => typeof x !== 'string' || !path.isAbsolute(x)))
      throw new Error('config.json: "fileRoots" must be an array of absolute paths');
    fileRoots = fr as string[];
    for (const r of fileRoots)
      for (const [what, p] of [
        ['the home folder', home],
        ['the source root', sourceRoot],
      ] as const) {
        const rel = path.relative(r.toLowerCase(), p.toLowerCase());
        if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)))
          warn(`config.json: fileRoots entry ${r} contains ${what} (${p}); secrets there can be attached`);
      }
  }
  const quotaFile = optPath(root, 'quotaFile', 'quotaFile');
  const githubUser = optStr(root, 'githubUser', 'githubUser');
  const agentUser = optStr(root, 'agentUser', 'agentUser');
  const po = root.prOwners;
  if (po !== undefined && (!Array.isArray(po) || po.some((x) => typeof x !== 'string' || !GH_LOGIN.test(x))))
    throw new Error('config.json: "prOwners" must be an array of GitHub user or organization names');
  const prOwners = (po as string[] | undefined) ?? [githubUser, agentUser].filter((x): x is string => !!x);
  const ao = root.autoReviewOwners;
  if (ao !== undefined && (!Array.isArray(ao) || ao.some((x) => typeof x !== 'string' || !GH_LOGIN.test(x))))
    throw new Error('config.json: "autoReviewOwners" must be an array of GitHub user or organization names');
  const autoReviewOwners = (ao as string[] | undefined) ?? DEFAULT_AUTO_REVIEW_OWNERS;
  const ba = root.bumpAuthors;
  if (ba !== undefined && (!Array.isArray(ba) || ba.some((x) => typeof x !== 'string' || !GH_ACTOR.test(x))))
    throw new Error('config.json: "bumpAuthors" must be an array of GitHub logins (a bot looks like "app-name[bot]")');
  const bs = root.bumpSourceOwners;
  if (bs !== undefined && (!Array.isArray(bs) || bs.some((x) => typeof x !== 'string' || !GH_LOGIN.test(x))))
    throw new Error('config.json: "bumpSourceOwners" must be an array of GitHub user or organization names');
  const handoffDir = optPath(root, 'handoffDir', 'handoffDir');
  // External locations: set only when configured; the hub applies today's defaults (see docs/operations.md).
  const ext = Object.fromEntries(
    (['reviewScriptsDir', 'memoryScript', 'registryScript'] as const)
      .map((k) => [k, optPath(root, k, k)] as const)
      .filter(([, v]) => v !== undefined),
  );
  const qSec = Number(env.HUB_QUESTION_TIMEOUT_SEC) > 0 ? Math.floor(Number(env.HUB_QUESTION_TIMEOUT_SEC)) : 0; // test override

  const idlePrepMinutes = optInt(root, 'idlePrepMinutes', 'idlePrepMinutes', 0, 1440);
  return {
    board: {
      host: optStr(board, 'host', 'board.host') ?? '127.0.0.1',
      port: optInt(board, 'port', 'board.port', 1, 65535) ?? 8443,
      ...(tlsCert ? { tlsCert } : {}),
      ...(tlsKey ? { tlsKey } : {}),
      ...(origin ? { origin } : {}),
    },
    runner: {
      url: optUrl(runner, 'url', 'runner.url', true) ?? DEFAULT_RUNNER_URL,
      ...(tokenFile ? { tokenFile } : {}),
    },
    ...(dropOut ? { drop: dropOut } : {}),
    ...(alerts ? { alerts } : {}),
    transcribeCommand: (tc as string[] | undefined) ?? transcribeDefault(sourceRoot),
    quarantineRoot:
      optPath(root, 'quarantineRoot', 'quarantineRoot') ?? (win ? 'C:\\quarantine' : path.join(home, 'quarantine')),
    sourceRoot,
    fileRoots,
    stateDir,
    maxLiveSessions: optInt(root, 'maxLiveSessions', 'maxLiveSessions', 1, 1000) ?? 2,
    ...(githubUser ? { githubUser } : {}),
    ...(agentUser ? { agentUser } : {}),
    prOwners,
    autoReviewOwners,
    ...(ba ? { bumpAuthors: ba as string[] } : {}),
    ...(bs ? { bumpSourceOwners: bs as string[] } : {}),
    ...ext,
    ...(handoffDir ? { handoffDir } : {}),
    questionTimeoutMin: optInt(root, 'questionTimeoutMin', 'questionTimeoutMin', 1, 30) ?? 30,
    ...(qSec ? { questionTimeoutSec: qSec } : {}),
    autoCompactPct: optInt(root, 'autoCompactPct', 'autoCompactPct', 0, 100) ?? 70,
    ...(idlePrepMinutes === undefined ? {} : { idlePrepMinutes }),
    ...(quotaFile ? { quotaFile } : {}),
  };
}
