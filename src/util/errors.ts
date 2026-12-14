/** An error for the log: the stack when there is one, so an unexpected failure can be traced to a line. */
export const full = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));
