export const MAX_TEXT: number;
export function parseArgs(
  argv: string[],
  env?: Record<string, string | undefined>,
): { error?: string; list?: boolean; to?: string; from?: string; hop?: number; text?: string; spokesperson?: string };
export function resolve(
  threads: { id: string; name: string; folder?: string }[],
  to: string,
): { id?: string; error?: string };
export function spokespersonId(
  a: { from?: string; spokesperson?: string },
  targetId: string,
): { id?: string; error?: string };
export function readThreads(dir: string): { id: string; name: string; folder?: string }[];
export function send(
  dir: string,
  m: { from: string; to: string; text: string; hop: number; spokesperson: string },
): void;
