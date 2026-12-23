// Entry: node src/drop/main.ts [drop.json] [--dryrun] [--debug] [--quiet|-q] [--log-file <path>]. Refuses plain HTTP unless the config sets devInsecureLoopback.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, loadSecret } from './config.ts';
import { createDropServer } from './server.ts';
import { createLogger, installCrashHandlers, takeLogFlag } from '../util/logger.ts';
import { setStoreWarn } from '../util/store.ts';
import type { Logger } from '../util/logger.ts';

export interface DropArgs {
  configPath?: string;
  /** Validate the configuration and exit; nothing is created or listened on. */
  dryrun?: boolean;
  debug?: boolean;
  quiet?: boolean;
  logFile?: string;
}

export function parseArgs(argv: string[]): DropArgs {
  const a: DropArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${x} needs a value`);
      return v;
    };
    if (takeLogFlag(x, a, value)) continue;
    if (x === '--dryrun') a.dryrun = true;
    else if (x.startsWith('-')) throw new Error(`unknown argument: ${x}`);
    else if (a.configPath === undefined) a.configPath = x;
    else throw new Error(`unexpected argument: ${x}`);
  }
  return a;
}

export function main(
  args: DropArgs,
  log: Logger = createLogger({ name: 'drop', debug: args.debug, quiet: args.quiet, file: args.logFile }),
  out: (line: string) => void = (l) => console.log(l),
): void {
  setStoreWarn((m, f) => log.child('drop.store').warn(m, f)); // store warnings follow --log-file and --quiet, as in the hub
  const cfg = loadConfig(args.configPath);
  const secret = loadSecret(cfg.secretFile);
  const scheme = cfg.devInsecureLoopback ? 'http' : 'https';
  if (args.dryrun) return out(`[DRYRUN] Configuration is valid; would listen on ${scheme}://${cfg.host}:${cfg.port}`);
  for (const d of ['in', 'out']) fs.mkdirSync(path.join(cfg.root, d), { recursive: true });
  const server = createDropServer({
    config: cfg,
    secret,
    usedFile: path.join(cfg.root, 'used-tokens.json'),
    log,
  });
  server.listen(cfg.port, cfg.host, () => {
    const a = server.address();
    log.info('drop listening', { url: `${scheme}://${cfg.host}:${typeof a === 'object' && a ? a.port : cfg.port}` });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let log = createLogger({ name: 'drop' });
  try {
    const args = parseArgs(process.argv.slice(2));
    log = createLogger({ name: 'drop', debug: args.debug, quiet: args.quiet, file: args.logFile, dryrun: args.dryrun });
    installCrashHandlers(log);
    main(args, log);
  } catch (e) {
    log.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
