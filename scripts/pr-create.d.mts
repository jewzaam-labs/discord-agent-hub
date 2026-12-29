export function parseArgs(
  argv: string[],
  env?: Record<string, string | undefined>,
): { error?: string; end?: 'notify' | 'silent'; thread?: string; ghArgs?: string[] };
export function stateDir(env?: Record<string, string | undefined>, platform?: string): string;
export function prKey(url: string): string | null;
export function register(dir: string, key: string, threadId: string | undefined, end: 'notify' | 'silent'): void;
export function afterGh(r: { status: number | null; stdout?: string | null }): {
  url?: string;
  exit: number;
  registerOwner: boolean;
  createdDespiteError: boolean;
};
export function labelPr(
  url: string,
  repo: string,
  run: (args: string[]) => { status: number | null; stderr?: string | null },
): string[];
