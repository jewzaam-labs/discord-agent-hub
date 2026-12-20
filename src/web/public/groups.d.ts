export interface Group {
  id: string;
  name: string;
  members: string[];
}
export function layout(
  ids: string[],
  groups: Group[],
): { loose: string[]; groups: { id: string; name: string; ids: string[] }[] };
export function counts(ids: string[], unreadOf: (id: string) => number): { total: number; unread: number };
export function moveThread(groups: Group[], id: string, gid: string | null, target?: string, after?: boolean): Group[];
export function moveGroup(groups: Group[], id: string, target: string, after: boolean): Group[];
export function addGroup(groups: Group[], id: string, name: string): Group[];
export function renameGroup(groups: Group[], id: string, name: string): Group[];
export function deleteGroup(groups: Group[], id: string): Group[];
export function groupOf(groups: Group[], id: string): Group | undefined;
export function expandedIds(groups: Group[], collapsed: Set<string>): string[];
