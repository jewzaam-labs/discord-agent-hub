import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channelPermissions, invitePermissions, missingPermissions } from '../src/discord/permissions.ts';

const G = '100';
const all = invitePermissions().toString();

test('invite permissions integer matches the documented invite link', () => {
  assert.equal(invitePermissions(), 563276371053632n);
});

test('role permissions grant everything required', () => {
  const p = channelPermissions({
    guildId: G,
    roles: [
      { id: G, permissions: '0' },
      { id: 'r', permissions: all },
    ],
    memberId: 'm',
    memberRoles: ['r'],
    overwrites: [],
  });
  assert.deepEqual(missingPermissions(p), []);
});

test('administrator bypasses overwrites', () => {
  const p = channelPermissions({
    guildId: G,
    roles: [{ id: G, permissions: '8' }],
    memberId: 'm',
    memberRoles: [],
    overwrites: [{ id: G, type: 0, allow: '0', deny: all }],
  });
  assert.deepEqual(missingPermissions(p), []);
});

test('overwrites apply in order: @everyone, roles, member', () => {
  const view = (1n << 10n).toString();
  const base = {
    guildId: G,
    roles: [
      { id: G, permissions: all },
      { id: 'r', permissions: '0' },
    ],
    memberId: 'm',
    memberRoles: ['r'],
  };
  const hidden = channelPermissions({ ...base, overwrites: [{ id: G, type: 0, allow: '0', deny: view }] });
  assert.ok(missingPermissions(hidden).includes('View Channel'));
  const roleAllowed = channelPermissions({
    ...base,
    overwrites: [
      { id: G, type: 0, allow: '0', deny: view },
      { id: 'r', type: 0, allow: view, deny: '0' },
    ],
  });
  assert.deepEqual(missingPermissions(roleAllowed), []);
  const memberDenied = channelPermissions({
    ...base,
    overwrites: [
      { id: 'r', type: 0, allow: view, deny: '0' },
      { id: 'm', type: 1, allow: '0', deny: view },
    ],
  });
  assert.deepEqual(missingPermissions(memberDenied), ['View Channel']);
});
