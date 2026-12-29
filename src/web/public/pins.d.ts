export interface PinView {
  id: string;
  role: string;
  t: number;
  text: string;
}
export function pinsOf(prefs: { pins?: Record<string, PinView[]> } | null | undefined, threadId: string): PinView[];
export function preview(text: string): string;
export function pinOpen(exp: Record<string, boolean | number>, key: string, isNewest: boolean): boolean;
export interface AlarmView {
  id: number;
  t: number;
  text: string;
}
type AlarmPrefs = { alarms?: Record<string, AlarmView[]>; pins?: Record<string, PinView[]> } | null | undefined;
export function alarmsOf(prefs: AlarmPrefs, threadId: string): AlarmView[];
export function alarmCount(prefs: AlarmPrefs, ids: string | string[]): number;
export function alarmItems(prefs: AlarmPrefs, only: string | Set<string>): (AlarmView & { threadId: string })[];
export function pinnedList(
  prefs: AlarmPrefs,
  threadId: string,
): (({ kind: 'alarm' } & AlarmView) | ({ kind: 'pin' } & PinView))[];
