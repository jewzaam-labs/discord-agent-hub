export interface HostRow {
  id: string;
  name: string;
  n: number;
  asking: boolean;
}
export interface HostNotice {
  id: string;
  title: string;
  body: string;
}
export interface HostUpdate {
  type: 'update';
  total: number;
  asking: number;
  notices: HostNotice[];
}
export function hostUpdate(
  prev: Map<string, { n: number; asking: boolean }> | null,
  rows: HostRow[],
): { snap: Map<string, { n: number; asking: boolean }>; msg: HostUpdate | null };
export function hostRows(
  sessions: { id: string; name: string; asking?: boolean }[],
  unreadOf: (id: string) => number,
  sel: string,
  reading: boolean,
  stripIcons: (s: string) => string,
): HostRow[];
export function openTarget(m: unknown, sessions: { id: string }[]): string | null;
