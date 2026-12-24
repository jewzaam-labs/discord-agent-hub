export interface Settings {
  width: string;
  colors: Record<string, string>;
  unreadOnly: boolean;
  imageScale: string;
}
export const MODELS: string[];
export const DEFAULT_COLORS: Record<string, string>;
export const WIDTHS: Record<string, number>;
export const DEFAULT_WIDTH: string;
export const IMAGE_SCALES: Record<string, string>;
export const DEFAULT_IMAGE_SCALE: string;
export function parseSettings(raw: string | null): Settings;
export function validateSettings(
  o: unknown,
): { width?: string; colors?: Record<string, string>; unreadOnly?: boolean; imageScale?: string } | null;
export function modelKey(model: string): string | null;
export function modelColor(settings: Settings, model: string): string | null;
