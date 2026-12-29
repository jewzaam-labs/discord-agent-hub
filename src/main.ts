// Entry point: node src/main.ts [--dev-insecure-loopback] [--config-dir <dir>] [--port <n>] [--discard-corrupt-sessions] [--dryrun] [--debug] [--quiet|-q] [--log-file <path>]. Real wiring only; the fake-runner dev wiring is testkit/dev-main.ts.
import { checkClaudeAuth } from './service/auth-alert.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chatFilesDir, denyList, hubGzDir } from './discord/files.ts';
import { configDir, loadConfig, loadSettings, loadToken } from './config.ts';
import { DiscordAdapter } from './discord/adapter.ts';
import type { DClient } from './discord/adapter.ts';
import { createClient, detachBootLog } from './discord/client.ts';
import { loadSecret } from './drop/config.ts';
import { RunnerClient, defaultTokenFile } from './runner/client.ts';
import { Hub } from './service/hub.ts';
import { PrFeed, ghFetch, ghIsMerged, newPrCache } from './service/prs.ts';
import { loadAnnounced } from './service/state.ts';
import { readQuota } from './service/quota.ts';
import { full } from './util/errors.ts';
import { readVersion } from './util/version.ts';
import type { HubVersion } from './util/version.ts';
import { makeLogGate } from './util/log-dedupe.ts';
import { createLogger, installCrashHandlers, nullLogger, takeLogFlag } from './util/logger.ts';
import type { Logger } from './util/logger.ts';
import type { RawPr } from './service/prs.ts';
import type { AuthNotifier, ChatPort, RunnerPort } from './service/types.ts';
import { ensureOwnerOnlyDir, setStoreWarn } from './util/store.ts';
import { Auth } from './web/auth.ts';
import { createServer } from './web/server.ts';

export interface Args {
  devInsecureLoopback: boolean;
  configDir?: string;
  port?: number;
  /** Validate the configuration and exit; the daemon listens on nothing and writes nothing. */
  dryrun?: boolean;
  /** Start with no board sessions when sessions.json cannot be recovered at all (default: fail the start). */
  discardCorruptSessions?: boolean;
  debug?: boolean;
  quiet?: boolean;
  logFile?: string;
}

const TLS_REQUIRED =
  'HTTPS is required: set board.tlsCert and board.tlsKey in config.json (or use --dev-insecure-loopback for local development)';

export function parseArgs(argv: string[]): Args {
  const a: Args = { devInsecureLoopback: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${x} needs a value`);
      return v;
    };
    if (takeLogFlag(x, a, value)) continue;
    if (x === '--dev-insecure-loopback') a.devInsecureLoopback = true;
    else if (x === '--dryrun') a.dryrun = true;
    else if (x === '--discard-corrupt-sessions') a.discardCorruptSessions = true;
    else if (x === '--config-dir') a.configDir = value();
    else if (x === '--port') {
      const v = value();
      const n = Number(v);
      if (!/^\d{1,5}$/.test(v) || n > 65535) throw new Error(`--port must be 0..65535, got "${v}"`);
      a.port = n;
    } else throw new Error(`unknown argument: ${x}`);
  }
  return a;
}

/** The PR feed with its remembered announcements and the late-bound merge signal. */
export function makePrFeed(
  settings: ReturnType<typeof loadSettings> & { githubUser: string; agentUser: string },
  hub: () => {
    onMerged(p: { repo: string; number: number; url: string }): void;
    onClosed(p: { repo: string; number: number; url: string }): void;
    inferBumpOwners?(prs: RawPr[]): void;
  } | null,
  fetch?: () => Promise<RawPr[]>,
  log: Pick<Logger, 'info' | 'warn'> = nullLogger,
): PrFeed {
  const cache = newPrCache();
  return new PrFeed({
    githubUser: settings.githubUser,
    agentUser: settings.agentUser,
    autoReviewOwners: settings.autoReviewOwners,
    fetch:
      fetch ??
      (() =>
        ghFetch({
          githubUser: settings.githubUser,
          agentUser: settings.agentUser,
          owners: settings.prOwners,
          autoReviewOwners: settings.autoReviewOwners,
          ...(settings.bumpAuthors ? { bumpAuthors: settings.bumpAuthors } : {}),
          bumpSourceOwners: settings.bumpSourceOwners ?? settings.autoReviewOwners,
          cache,
          log,
        })),
    announced: loadAnnounced(settings.stateDir),
    cardsFile: path.join(settings.stateDir, 'pr-cards.json'),
    log,
    onMerged: (p) => hub()?.onMerged(p),
    onClosed: (p) => hub()?.onClosed(p),
    onPrs: (prs) => hub()?.inferBumpOwners?.(prs),
    isMerged: (p) => ghIsMerged(p),
  });
}

/** Ports a caller may inject instead of the real runner client and Discord adapter (used by testkit/dev-main.ts). */
export interface Ports {
  log?: Logger;
  runner?: RunnerPort;
  chat?: ChatPort & AuthNotifier;
  version?: HubVersion; // tests and the dev testkit; default: read from this checkout's git
}

export async function start(
  opts: Args,
  ports: Ports = {},
): Promise<{ stop(): Promise<void>; address: { host: string; port: number }; hub: Hub }> {
  const log = ports.log ?? createLogger({ name: 'hub', debug: opts.debug, quiet: opts.quiet, file: opts.logFile });
  const dir = opts.configDir ?? configDir();
  const settings = loadSettings(dir, process.env, (m) => log.child('hub.config').warn(m));
  if (opts.port !== undefined) settings.board.port = opts.port;
  const dev = opts.devInsecureLoopback;
  if (!dev && (!settings.board.tlsCert || !settings.board.tlsKey)) throw new Error(TLS_REQUIRED);
  if (dev) log.warn('DEV MODE: plain HTTP on 127.0.0.1 only, do not expose');
  setStoreWarn((m, f) => log.child('hub.store').warn(m, f));
  ensureOwnerOnlyDir(settings.stateDir);
  ensureOwnerOnlyDir(path.join(settings.stateDir, 'out')); // default fileRoots

  // One effective token path for the client and every deny list (hub included), so the default can never differ.
  settings.runner.tokenFile ??= defaultTokenFile();
  const runner: RunnerPort = ports.runner ?? new RunnerClient({ ...settings.runner, log: log.child('hub.runner') });

  // Undo steps for what start() has built so far; run in reverse if a later step throws.
  const undo: Array<() => unknown> = [];
  try {
    let chat: ChatPort & AuthNotifier;
    let discord: { destroy(): unknown } | null = null;
    let adapter: DiscordAdapter | null = null;
    let bootClient: Awaited<ReturnType<typeof createClient>> | null = null;
    let botName: string | undefined;
    let guildId: string | undefined;
    if (ports.chat) chat = ports.chat;
    else {
      const cfg = loadConfig(dir);
      const client = await createClient(loadToken(dir), log.child('hub.discord'));
      discord = client;
      guildId = cfg.guildId;
      botName = client.user?.displayName; // shortcut: ignores a per-server nickname; read the guild member if one is set
      undo.push(() => client.destroy());
      adapter = new DiscordAdapter({
        client: client as unknown as DClient,
        config: {
          mainChannelId: cfg.mainChannelId,
          userId: cfg.userId,
          guildId: cfg.guildId,
          fileRoots: [...settings.fileRoots, chatFilesDir(settings.stateDir)],
          deny: denyList({
            stateDir: settings.stateDir,
            tokenFile: settings.runner.tokenFile,
            secretFile: settings.drop?.secretFile,
            configDir: dir,
          }),
          gzDir: hubGzDir(settings.stateDir),
          quarantineRoot: settings.quarantineRoot,
          transcribeCommand: settings.transcribeCommand,
          ...(settings.alerts
            ? {
                alerts: {
                  channelId: settings.alerts.channelId,
                  ...(settings.alerts.webhookId ? { webhookId: settings.alerts.webhookId } : {}),
                },
              }
            : {}),
        },
        deps: { log: log.child('hub.discord') },
      });
      chat = adapter;
      bootClient = client;
    }

    const auth = new Auth({
      notifier: chat,
      store: path.join(settings.stateDir, 'sessions.json'),
      startEmptyOnUnreadableStore: opts.discardCorruptSessions,
      log: log.child('hub.auth'),
    });
    const quotaGate = makeLogGate(Date.now, 15 * 60_000); // one line per distinct quota failure per 15 min
    let hubRef: Hub | null = null; // late-bound: the feed is built before the hub
    const { githubUser, agentUser } = settings;
    if (!dev && !(githubUser && agentUser))
      log.warn('PR feed off: set githubUser and agentUser in config.json to enable it');
    const prFeed =
      dev || !githubUser || !agentUser
        ? null
        : makePrFeed({ ...settings, githubUser, agentUser }, () => hubRef, undefined, log.child('hub.prs'));
    const dropSecret = settings.drop ? loadSecret(settings.drop.secretFile) : undefined;
    const hub = new Hub({
      runner,
      chat,
      settings,
      prFeed,
      authCheck: () => checkClaudeAuth(),
      quota: () =>
        readQuota(settings.quotaFile, Date.now(), {
          warn: (msg) => void (quotaGate(msg) && log.child('hub.quota').warn(msg)),
        }),
      auth,
      log: log.child('hub.service'),
      dropSecret,
      configDir: dir,
      version: ports.version ?? readVersion(path.resolve(import.meta.dirname, '..')),
      botName,
      guildId,
    });
    hubRef = hub;
    undo.push(() => hub.stop());
    await hub.start();
    if (adapter) {
      adapter.attach(hub, auth);
      if (bootClient) detachBootLog(bootClient);
      hub.setDiscordUp(true);
    }

    const web = createServer({
      hub,
      auth,
      settings: settings.board,
      log: log.child('hub.web'),
      devInsecureLoopback: dev,
      dropOrigin: settings.drop ? new URL(settings.drop.url).origin : undefined,
    });
    undo.push(() => web.close());
    const address = await web.listen();
    log.info('board listening', { url: `${dev ? 'http' : 'https'}://${address.host}:${address.port}` });

    let stopping: Promise<void> | null = null;
    const stop = (): Promise<void> =>
      (stopping ??= (async () => {
        const errs: unknown[] = [];
        for (const step of [() => web.close(), () => hub.stop(), () => discord?.destroy()]) {
          try {
            await step();
          } catch (e) {
            errs.push(e); // a failing step must not skip the ones after it
            log.error('shutdown step failed', { detail: full(e) });
          }
        }
        if (errs.length) throw errs[0];
      })());
    return { stop, address, hub };
  } catch (e) {
    for (const u of undo.reverse()) {
      try {
        await u();
      } catch (e2) {
        log.error('startup cleanup failed', { detail: full(e2) });
      }
    }
    throw e;
  }
}

/** --dryrun: everything start() needs to read and check, nothing it would listen on, create or write. */
export function dryRun(opts: Args, out: (line: string) => void = (l) => console.log(l)): void {
  const dir = opts.configDir ?? configDir();
  const settings = loadSettings(dir);
  const port = opts.port ?? settings.board.port;
  if (!opts.devInsecureLoopback && (!settings.board.tlsCert || !settings.board.tlsKey)) throw new Error(TLS_REQUIRED);
  loadConfig(dir);
  loadToken(dir);
  out(`[DRYRUN] Configuration in ${dir} is valid; would listen on ${settings.board.host}:${port}`);
}

async function cli(): Promise<void> {
  let log = createLogger({ name: 'hub' });
  let svc: Awaited<ReturnType<typeof start>>;
  try {
    const args = parseArgs(process.argv.slice(2));
    log = createLogger({ name: 'hub', debug: args.debug, quiet: args.quiet, file: args.logFile, dryrun: args.dryrun });
    if (args.dryrun) return dryRun(args);
    svc = await start(args, { log });
  } catch (e) {
    log.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  installCrashHandlers(log, () => svc.stop());
  let down = false;
  const shutdown = () => {
    if (down) return;
    down = true;
    const t = setTimeout(() => process.exit(1), 10_000); // a hung close must not hold the process
    t.unref();
    svc.stop().then(
      () => process.exit(0),
      (e) => {
        log.error('shutdown error', { detail: full(e) });
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void cli();
