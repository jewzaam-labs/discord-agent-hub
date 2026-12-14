import assert from 'node:assert/strict';
import { test } from 'node:test';
import { restClient } from '../src/discord/rest.ts';

test('sends the token only in the Authorization header and parses ok bodies', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fake = async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(url.endsWith('/bad') ? 'no' : '{"id":"1"}', { status: url.endsWith('/bad') ? 403 : 200 });
  };
  const get = restClient('sec.ret.tok', fake);
  assert.deepEqual(await get('/users/@me'), { status: 200, body: { id: '1' } });
  assert.deepEqual(await get('/bad'), { status: 403, body: null });
  assert.equal(seen[0]?.url, 'https://discord.com/api/v10/users/@me');
  assert.ok(!seen[0]!.url.includes('sec.ret.tok'));
  assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, 'Bot sec.ret.tok');
});
