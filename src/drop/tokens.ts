// Stateless HMAC tokens shared by hub and drop: no network call is needed to validate one.
import crypto from 'node:crypto';

export type DropOp = 'upload' | 'read' | 'put';

export interface TokenClaims {
  op: DropOp;
  thread: string;
  folder: string;
  exp: number; // ms epoch
  jti: string;
  size?: number;
  sha256?: string;
  name?: string;
  origin?: string;
}

const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64url');
const mac = (payload: string, secret: Buffer | string): Buffer =>
  crypto.createHmac('sha256', secret).update(payload).digest();

export function signToken(c: TokenClaims, secret: Buffer | string): string {
  const payload = b64(JSON.stringify(c));
  return `${payload}.${b64(mac(payload, secret))}`;
}

export function newJti(): string {
  return crypto.randomBytes(16).toString('base64url');
}

const OPS = new Set(['upload', 'read', 'put']);
const optType = (v: unknown, t: string): boolean => v === undefined || typeof v === t;

export function verifyToken(token: string, secret: Buffer | string, now: number): TokenClaims | null {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const given = Buffer.from(parts[1], 'base64url');
  const want = mac(parts[0], secret);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!c || typeof c !== 'object') return null;
  if (!OPS.has(c.op as string) || typeof c.thread !== 'string' || typeof c.folder !== 'string') return null;
  if (typeof c.jti !== 'string' || typeof c.exp !== 'number' || !Number.isFinite(c.exp) || now >= c.exp) return null;
  if (
    !optType(c.size, 'number') ||
    !optType(c.sha256, 'string') ||
    !optType(c.name, 'string') ||
    !optType(c.origin, 'string')
  )
    return null;
  return c as unknown as TokenClaims;
}
