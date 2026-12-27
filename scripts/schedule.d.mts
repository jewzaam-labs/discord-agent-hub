export const MIN_MS: number;
export const MAX_MS: number;
export const MAX_PENDING: number;
export const MAX_TEXT: number;
export function parseArgs(
  argv: string[],
  env?: Record<string, string | undefined>,
  now?: number,
): { error?: string; cmd?: string; thread?: string; id?: number; due?: number; text?: string };
export function readSchedules(
  dir: string,
  thread: string,
): { id: number; threadId: string; at: string; origin: 'owner' | 'agent'; text: string }[];
export function send(dir: string, msg: Record<string, unknown>): void;
