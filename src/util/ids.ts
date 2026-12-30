import crypto from 'node:crypto';

/** `t` plus 15 random base36 characters. The letter prefix means it never equals an old numeric Discord id. */
export const randomThreadId = (): string =>
  't' + Array.from(crypto.randomBytes(15), (b) => (b % 36).toString(36)).join('');
