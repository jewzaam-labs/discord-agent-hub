// Hub configuration: non-secret IDs in config.json, the bot token in secrets.env, both in one per-user folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

// Files written by Windows PowerShell 5.1 often start with a UTF-8 byte order mark.
const stripBom = (s: string): string => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/** Parses config.json. IDs must be strings of digits (they exceed JavaScript's safe integer range). */
export function parseConfig(text: string): HubConfig {
  const raw: unknown = JSON.parse(stripBom(text));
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
