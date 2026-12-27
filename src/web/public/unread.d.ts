export interface Marker {
  id: string;
  t: number;
}
export const UNREAD_ROLES: string[];
export function readCount(list: { id: string; t: number }[], marker: Marker | null | undefined): number;
export function unreadFrom(
  list: { id: string; t: number; role: string; quiet?: boolean }[],
  marker: Marker | null | undefined,
): { index: number; count: number };
export function anyUnread(unread: Record<string, number> | null | undefined, openId: string, reading: boolean): boolean;
