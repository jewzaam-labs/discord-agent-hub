export const CUT: { level: number; silenceMs: number; minChunkMs: number; maxChunkMs: number };
export const RETRY_MS: number[];
export function makeCutter(cfg?: typeof CUT): {
  reset(): void;
  step(level: number, audioMs: number, now: number): boolean;
};
export function retryable(status: number): boolean;
export function voiceUrl(
  kind: 'part' | 'finish' | 'drop' | 'start' | 'stop',
  threadId: string,
  rid: string,
  extra?: Record<string, string>,
): string;

export function planLive<T extends { seg: number; idx: number }>(
  rows: T[],
  base: number,
): { n: number; seg: number; rows: T[] }[];

export function voiceDownload(m: { threadId: string; rid?: string }): string | null;

export function voiceChipLabel(total: number, recording: number): string;
export function rowState(state: string, voice: number): string;
