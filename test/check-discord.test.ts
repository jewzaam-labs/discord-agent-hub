import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RestResponse } from '../src/discord/rest.ts';
import { invitePermissions } from '../src/discord/permissions.ts';
import { runCheck } from '../src/tools/check-discord.ts';

const cfg = {
  applicationId: '111111111111111111',
  guildId: '222222222222222222',
  mainChannelId: '333333333333333333',
  userId: '444444444444444444',
};
const BOT = '555555555555555555';

function fakeDiscord(over: Record<string, RestResponse> = {}) {
  const routes: Record<string, RestResponse> = {
    '/users/@me': { status: 200, body: { id: BOT, username: 'hub-bot' } },
    '/applications/@me': { status: 200, body: { id: cfg.applicationId, bot_public: false, flags: 1 << 19 } },
    [`/guilds/${cfg.guildId}`]: {
      status: 200,
      body: {
        name: 'srv',
        roles: [
          { id: cfg.guildId, permissions: '0' },
          { id: 'bot-role', permissions: invitePermissions().toString() },
        ],
      },
    },
    [`/channels/${cfg.mainChannelId}`]: {
      status: 200,
      body: { name: 'agent-hub', guild_id: cfg.guildId, permission_overwrites: [] },
    },
    [`/guilds/${cfg.guildId}/members/${cfg.userId}`]: { status: 200, body: { roles: [] } },
    [`/guilds/${cfg.guildId}/members/${BOT}`]: { status: 200, body: { roles: ['bot-role'] } },
    ...over,
  };
  return async (p: string) => routes[p] ?? { status: 404, body: null };
}

const fails = (r: [string, string][]) => r.filter(([s]) => s === 'FAIL').map(([, m]) => m);

test('a correct setup passes every check', async () => {
  const r = await runCheck(cfg, fakeDiscord());
  assert.deepEqual(fails(r), []);
  assert.equal(r.length, 8);
});

test('a rejected token stops early', async () => {
  const r = await runCheck(cfg, fakeDiscord({ '/users/@me': { status: 401, body: null } }));
  assert.deepEqual(fails(r), ['token rejected: HTTP 401 (401 = wrong or reset token)']);
});

test('application mismatches are reported', async () => {
  const r = await runCheck(
    cfg,
    fakeDiscord({ '/applications/@me': { status: 200, body: { id: '9', bot_public: true, flags: 0 } } }),
  );
  assert.equal(fails(r).length, 3);
  const r2 = await runCheck(cfg, fakeDiscord({ '/applications/@me': { status: 500, body: null } }));
  assert.match(fails(r2)[0] ?? '', /could not read the application/);
});

test('missing server, channel, user, membership and permissions are reported', async () => {
  assert.match(
    fails(await runCheck(cfg, fakeDiscord({ [`/guilds/${cfg.guildId}`]: { status: 403, body: null } })))[0] ?? '',
    /server not reachable/,
  );
  assert.match(
    fails(await runCheck(cfg, fakeDiscord({ [`/channels/${cfg.mainChannelId}`]: { status: 404, body: null } })))[0] ??
      '',
    /main channel not visible/,
  );
  assert.match(
    fails(
      await runCheck(
        cfg,
        fakeDiscord({ [`/channels/${cfg.mainChannelId}`]: { status: 200, body: { name: 'x', guild_id: '1' } } }),
      ),
    )[0] ?? '',
    /different server/,
  );
  assert.match(
    fails(
      await runCheck(
        cfg,
        fakeDiscord({ [`/guilds/${cfg.guildId}/members/${cfg.userId}`]: { status: 404, body: null } }),
      ),
    )[0] ?? '',
    /configured user not found/,
  );
  assert.match(
    fails(
      await runCheck(cfg, fakeDiscord({ [`/guilds/${cfg.guildId}/members/${BOT}`]: { status: 403, body: null } })),
    )[0] ?? '',
    /membership/,
  );
  const r = await runCheck(
    cfg,
    fakeDiscord({ [`/guilds/${cfg.guildId}/members/${BOT}`]: { status: 200, body: { roles: [] } } }),
  );
  assert.match(fails(r)[0] ?? '', /bot lacks in #agent-hub: Add Reactions/);
});
