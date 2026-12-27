export type Row = {
  url: string;
  key?: string;
  ownerBefore?: string;
  endBefore?: string;
  ownerAfter?: string;
  endAfter?: string;
  skip?: string;
};
export function parseArgs(argv: string[]): {
  error?: string;
  end?: 'notify' | 'silent';
  thread?: string;
  urls?: string[];
};
export function plan(
  a: { end: 'notify' | 'silent'; thread?: string; urls: string[] },
  state: { prOrigin?: Record<string, string>; prEnd?: Record<string, string> },
): Row[];
export function render(rows: Row[]): string;
