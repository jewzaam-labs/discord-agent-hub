// Discord permission bits the hub needs and the effective channel permission computation.
// Bits and algorithm: https://discord.com/developers/docs/topics/permissions

export const REQUIRED_PERMISSIONS = {
  'Add Reactions': 6,
  'View Channel': 10,
  'Send Messages': 11,
  'Embed Links': 14,
  'Attach Files': 15,
  'Read Message History': 16,
  'Manage Threads': 34,
  'Create Public Threads': 35,
  'Send Messages in Threads': 38,
  'Send Polls': 49,
} as const;

const ADMINISTRATOR = 1n << 3n;

/** The permissions integer for the bot invite link (sum of REQUIRED_PERMISSIONS). */
export function invitePermissions(): bigint {
  return Object.values(REQUIRED_PERMISSIONS).reduce((acc, bit) => acc | (1n << BigInt(bit)), 0n);
}

export interface Role {
  id: string;
  permissions: string;
}

export interface Overwrite {
  id: string;
  type: number; // 0 = role, 1 = member
  allow: string;
  deny: string;
}

export interface PermissionInput {
  guildId: string; // the @everyone role has the guild's id
  roles: Role[]; // all roles of the guild
  memberId: string;
  memberRoles: string[];
  overwrites: Overwrite[]; // the channel's permission_overwrites
}

/** Effective permissions of a member in a channel: base from roles, then @everyone, role and member overwrites. */
export function channelPermissions(input: PermissionInput): bigint {
  const byId = new Map(input.roles.map((r) => [r.id, BigInt(r.permissions)]));
  let p = byId.get(input.guildId) ?? 0n;
  for (const r of input.memberRoles) p |= byId.get(r) ?? 0n;
  if (p & ADMINISTRATOR) return ~0n;
  const everyone = input.overwrites.find((o) => o.id === input.guildId);
  if (everyone) p = (p & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const o of input.overwrites) {
    if (o.type === 0 && input.memberRoles.includes(o.id)) {
      allow |= BigInt(o.allow);
      deny |= BigInt(o.deny);
    }
  }
  p = (p & ~deny) | allow;
  const member = input.overwrites.find((o) => o.type === 1 && o.id === input.memberId);
  if (member) p = (p & ~BigInt(member.deny)) | BigInt(member.allow);
  return p;
}

/** Names of required permissions missing from p. */
export function missingPermissions(p: bigint): string[] {
  return Object.entries(REQUIRED_PERMISSIONS)
    .filter(([, bit]) => !(p & (1n << BigInt(bit))))
    .map(([name]) => name);
}
