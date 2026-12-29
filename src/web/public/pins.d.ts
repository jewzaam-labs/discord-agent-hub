export interface PinView {
  id: string;
  role: string;
  t: number;
  text: string;
}
export function pinsOf(prefs: { pins?: Record<string, PinView[]> } | null | undefined, threadId: string): PinView[];
export function preview(text: string): string;
export function pinOpen(exp: Record<string, boolean | number>, key: string, isNewest: boolean): boolean;
