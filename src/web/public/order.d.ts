export function orderSessions<T extends { id: string }>(sessions: T[], order: string[] | undefined): T[];
export function visibleSessions<T extends { id: string }>(
  sessions: T[],
  unreadOf: (id: string) => number,
  sel: string,
  only: boolean,
): T[];
export function showMain(unreadOf: (id: string) => number, sel: string, only: boolean): boolean;
export function moveEdge(ids: string[], id: string, edge: 'top' | 'bottom'): string[];
export function dropAt(ids: string[], id: string, target: string, after: boolean): string[];
