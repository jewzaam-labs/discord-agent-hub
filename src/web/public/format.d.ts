export function fmtCountdown(seconds: number): [string, string];
export function fmtAgo(ms: number): string;
export function stripIcons(name: string): string;
export function modelLine(model: string, percent: number | null): string;
export function splitAnswer(text: string, labels: string[]): { chosen: string[]; other: string };
export function quotaBar(
  percentLeft: number,
  resetsAt: number | null,
  windowMs: number | null | undefined,
  now: number,
): { elapsed: number | null; used: number; over: boolean };
export const QUOTA_GATES: string[];
type QW = { percentLeft: number; resetsAt: number | null; windowMs?: number | null };
export function quotaGateToggle(gate: string | undefined, key: 'never' | '5h' | '7d'): string;
export function quotaGateWindows(gate: string): string;
export const QUOTA_RELEASE_BUFFER_MS: number;
export function quotaGateHeld(
  gate: string | undefined,
  quota: (QW & { fiveHour?: QW }) | null,
  now: number,
  wasHeld?: boolean,
): boolean;
export function shortLabel(label: string): string;
export function prsByThread<T extends { state: string; threadId?: string }>(
  cards: T[],
): Record<string, { editing: T[]; pending: T[]; reviewing: T[]; ready: T[] }>;
export function ofThread<T extends { threadId?: string }>(items: T[], id?: string | Set<string>): T[];
export function questionFirst<T extends { state: string; tag?: string }>(cards: T[]): T[];
export function hideQueuedReady<T extends { state: string; queued?: boolean }>(cards: T[]): T[];
export function foldApproved<T extends { state: string; tag: string; tone: string; inFlight?: string }>(
  cards: T[],
): T[];
export function fmtMb(bytes: number): string;
export function recExt(mime: string): string;
export function canDismiss(c: { state: string; tag?: string }): boolean;
export function chipUrls(cards: { url?: string }[]): string[];
