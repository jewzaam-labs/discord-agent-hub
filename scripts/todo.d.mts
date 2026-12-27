export const MAX_TEXT: number;
export const MAX_OPEN: number;
export function parseArgs(
  argv: string[],
  env?: Record<string, string | undefined>,
): { error?: string; cmd?: 'add' | 'list' | 'done'; thread?: string; text?: string; id?: number };
export function readAgentTodos(dir: string, thread: string): { id: number; text: string }[];
export function send(dir: string, msg: Record<string, unknown>): void;
