// Read-only check of the hub's Discord setup (docs/setup/discord-bot.md, section 7). Changes nothing, never prints the token.
//   npm run check:discord
import { fileURLToPath } from 'node:url';
import { configDir, loadConfig, loadToken, type HubConfig } from '../config.ts';
import { channelPermissions, missingPermissions, type Overwrite, type Role } from '../discord/permissions.ts';
import type { RestResponse } from '../discord/rest.ts';
import { restClient } from '../discord/rest.ts';

export type Result = ['ok' | 'FAIL', string];
type Get = (path: string) => Promise<RestResponse>;
type Json = Record<string, unknown>;

const MESSAGE_CONTENT_FLAGS = (1n << 18n) | (1n << 19n); // GATEWAY_MESSAGE_CONTENT, ..._LIMITED

export async function runCheck(cfg: HubConfig, get: Get): Promise<Result[]> {
  const out: Result[] = [];
  const ok = (m: string) => out.push(['ok', m]);
  const bad = (m: string) => out.push(['FAIL', m]);

  const me = await get('/users/@me');
  if (me.status !== 200) {
    bad(`token rejected: HTTP ${me.status} (401 = wrong or reset token)`);
    return out;
  }
  const bot = me.body as Json;
  ok(`token accepted, bot user ${String(bot.username)}`);

  const app = await get('/applications/@me');
  if (app.status === 200) {
    const a = app.body as Json;
    if (a.id === cfg.applicationId) ok('bot belongs to the configured application');
    else bad(`token belongs to application ${String(a.id)}, config says ${cfg.applicationId}`);
    if (a.bot_public === false) ok('Public Bot is off');
    else bad('Public Bot is on (turn it off on the Bot page)');
    if (BigInt(Number(a.flags ?? 0)) & MESSAGE_CONTENT_FLAGS) ok('Message Content intent enabled');
    else bad('Message Content intent appears off (Bot page > Privileged Gateway Intents)');
  } else bad(`could not read the application: HTTP ${app.status}`);

  const guild = await get(`/guilds/${cfg.guildId}`);
  if (guild.status !== 200) {
    bad(`server not reachable: HTTP ${guild.status} (403/404 = bot not in that server or wrong server ID)`);
    return out;
  }
  const g = guild.body as Json;
  ok(`bot is in server "${String(g.name)}"`);

  const ch = await get(`/channels/${cfg.mainChannelId}`);
  if (ch.status !== 200) {
    bad(`main channel not visible: HTTP ${ch.status} (404 = wrong channel ID; 403 = no View Channel)`);
    return out;
  }
  const c = ch.body as Json;
  if (c.guild_id === cfg.guildId) ok(`main channel #${String(c.name)} is visible`);
  else bad('main channel belongs to a different server');

  const user = await get(`/guilds/${cfg.guildId}/members/${cfg.userId}`);
  if (user.status === 200) ok('configured user is a member of the server');
  else bad(`configured user not found in the server: HTTP ${user.status}`);

  const member = await get(`/guilds/${cfg.guildId}/members/${String(bot.id)}`);
  if (member.status !== 200) {
    bad(`could not read the bot's server membership: HTTP ${member.status}`);
    return out;
  }
  const p = channelPermissions({
    guildId: cfg.guildId,
    roles: g.roles as Role[],
    memberId: String(bot.id),
    memberRoles: (member.body as Json).roles as string[],
    overwrites: (c.permission_overwrites as Overwrite[] | undefined) ?? [],
  });
  const missing = missingPermissions(p);
  if (missing.length) bad(`bot lacks in #${String(c.name)}: ${missing.join(', ')}`);
  else ok('bot has every required permission in the main channel');
  return out;
}

async function main(): Promise<number> {
  const dir = configDir();
  let cfg: HubConfig;
  let token: string;
  try {
    cfg = loadConfig(dir);
    token = loadToken(dir);
  } catch (e) {
    console.log(`FAIL ${(e as Error).message}`);
    return 1;
  }
  const results = await runCheck(cfg, restClient(token));
  for (const [s, m] of results) console.log(`${s.padEnd(4)} ${m}`);
  return results.some(([s]) => s === 'FAIL') ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
