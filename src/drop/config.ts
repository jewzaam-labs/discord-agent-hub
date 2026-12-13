// Drop endpoint configuration: a JSON file, default %APPDATA%\discord-agent-hub\drop.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonFile } from '../util/store.ts';

export interface DropConfig {
  root: string; // contains in\ and out\
  secretFile: string;
  host: string;
  port: number;
  tlsCert?: string;
  tlsKey?: string;
  allowedOrigins: string[]; // board origin(s)
  freeFloor: number; // refuse an upload that would leave less than this fraction of the disk free
  uploadRate: { max: number; windowMs: number }; // per thread
  sessionTtlMs: number;
  devInsecureLoopback: boolean; // plain HTTP on 127.0.0.1, development only
}

export function defaultConfigPath(): string {
  const base =
    process.platform === 'win32'
      ? (process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'))
      : (process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'));
  return path.join(base, 'discord-agent-hub', 'drop.json');
}

export function parseConfig(raw: unknown, baseDir = process.cwd()): DropConfig {
  const r = (raw ?? {}) as Record<string, unknown>;
  const str = (k: string): string => {
    const v = r[k];
    if (typeof v !== 'string' || v === '') throw new Error(`drop config: "${k}" must be a non-empty string`);
    return v;
  };
  const optStr = (k: string): string | undefined => (r[k] === undefined ? undefined : str(k));
  const abs = (p: string): string => path.resolve(baseDir, p);
  const dev = r.devInsecureLoopback === true;
  const tlsCert = optStr('tlsCert');
  const tlsKey = optStr('tlsKey');
  if (!dev && (!tlsCert || !tlsKey))
    throw new Error('drop config: tlsCert and tlsKey are required (plain HTTP only with devInsecureLoopback)');
  if (dev && (tlsCert || tlsKey)) throw new Error('drop config: devInsecureLoopback cannot be combined with TLS');
  const host = dev ? '127.0.0.1' : str('host');
  if (dev && r.host !== undefined && r.host !== '127.0.0.1')
    throw new Error('drop config: devInsecureLoopback binds 127.0.0.1 only');
  const port = r.port === undefined ? 8443 : r.port; // no coercion: null, '' and booleans are errors, not 0 or 1
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('drop config: bad port');
  const origins = r.allowedOrigins;
  if (!Array.isArray(origins) || origins.length === 0 || !origins.every((o) => typeof o === 'string' && o !== ''))
    throw new Error('drop config: allowedOrigins must be a non-empty string array');
  const floor = r.freeFloor === undefined ? 0.1 : r.freeFloor;
  if (typeof floor !== 'number' || !(floor >= 0 && floor < 1))
    throw new Error('drop config: freeFloor must be in [0,1)');
  const rate = (r.uploadRate ?? {}) as { max?: number; windowMs?: number };
  const max = rate.max ?? 20;
  const windowMs = rate.windowMs ?? 60_000;
  if (!Number.isInteger(max) || max <= 0) throw new Error('drop config: uploadRate.max must be a positive integer');
  if (!Number.isInteger(windowMs) || windowMs <= 0)
    throw new Error('drop config: uploadRate.windowMs must be a positive integer');
  const ttl = r.sessionTtlMs === undefined ? 15 * 60_000 : r.sessionTtlMs;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0)
    throw new Error('drop config: sessionTtlMs must be a positive number');
  const out: DropConfig = {
    root: abs(str('root')),
    secretFile: abs(str('secretFile')),
    host,
    port,
    allowedOrigins: origins as string[],
    freeFloor: floor,
    uploadRate: { max, windowMs },
    sessionTtlMs: ttl,
    devInsecureLoopback: dev,
  };
  if (tlsCert) out.tlsCert = abs(tlsCert);
  if (tlsKey) out.tlsKey = abs(tlsKey);
  return out;
}

export function loadConfig(file: string = defaultConfigPath()): DropConfig {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  return parseConfig(parseJsonFile(text, 'drop config'), path.dirname(path.resolve(file)));
}

/** The shared secret: file text, trimmed; at least 32 characters. Never logged. */
export function loadSecret(file: string): Buffer {
  const s = fs.readFileSync(file, 'utf8').trim();
  if (s.length < 32) throw new Error('drop secret must be at least 32 characters');
  return Buffer.from(s, 'utf8');
}
