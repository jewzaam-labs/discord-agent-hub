export interface BoardVersion {
  id: string;
  short: string;
  subject: string;
}
export function outdated(loaded: BoardVersion | null | undefined, current: BoardVersion | null | undefined): boolean;
export function reloadTitle(v: BoardVersion): string;
