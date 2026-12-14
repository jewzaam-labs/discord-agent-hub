import type { Fields, Logger } from '../src/util/logger.ts';

/** A Logger that appends `[message, ...field values]` to `sink` (any level; a `child` shares the sink). */
export function recordingLogger(sink: unknown[][]): Logger {
  const at =
    (_level: string) =>
    (msg: string, fields?: Fields): void =>
      void sink.push([msg, ...Object.values(fields ?? {})]);
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    critical: at('critical'),
    child: () => recordingLogger(sink),
  };
}
