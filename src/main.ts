// Entry point: node src/main.ts [--dev-insecure-loopback] [--fake-runner] [--no-discord] [--config-dir <dir>] [--port <n>]
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { denyList, hubGzDir } from './discord/files.ts';
import { configDir, loadConfig, loadSettings, loadToken } from './config.ts';
import { DiscordAdapter } from './discord/adapter.ts';
import type { DClient } from './discord/adapter.ts';
import { createClient } from './discord/client.ts';
import { loadSecret } from './drop/config.ts';
import { RunnerClient, defaultTokenFile } from './runner/client.ts';
import { Hub } from './service/hub.ts';
import { PrFeed, ghFetch } from './service/prs.ts';
import { loadAnnounced } from './service/state.ts';
import { readQuota } from './service/quota.ts';
import type { RawPr } from './service/prs.ts';
import type { AuthNotifier, ChatPort, CommandResult, Question, RunnerPort, SessionState } from './service/types.ts';
import { ensureOwnerOnlyDir, setStoreWarn } from './util/store.ts';
import { Auth } from './web/auth.ts';
import { createServer } from './web/server.ts';

export interface Args {
  devInsecureLoopback: boolean;
  fakeRunner: boolean;
  noDiscord: boolean;
  configDir?: string;
  port?: number;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { devInsecureLoopback: false, fakeRunner: false, noDiscord: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${x} needs a value`);
      return v;
    };
    if (x === '--dev-insecure-loopback') a.devInsecureLoopback = true;
    else if (x === '--fake-runner') a.fakeRunner = true;
    else if (x === '--no-discord') a.noDiscord = true;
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

const err = (...a: unknown[]) => console.error(...a);

/** Stands in for Discord under --no-discord: one stderr line per call. */
export class NullChat implements ChatPort, AuthNotifier {
  private n = 0;
  async createThread(title: string): Promise<string> {
    const id = `dev-${++this.n}`;
    err(`[chat] createThread ${id} "${title}"`);
    return id;
  }
  async setThreadStatus(id: string, s: { name: string; state: SessionState; asking: boolean }): Promise<void> {
    err(`[chat] status ${id} ${s.state}${s.asking ? ' asking' : ''} "${s.name}"`);
  }
  async archiveThread(id: string): Promise<void> {
    err(`[chat] archive ${id}`);
  }
  async say(target: string, m: { text: string; files?: string[]; mention?: boolean }): Promise<void> {
    err(`[chat] say ${target}: ${m.text.slice(0, 200)}${m.files?.length ? ` (+${m.files.length} files)` : ''}`);
  }
  async ask(id: string, q: Question): Promise<void> {
    err(`[chat] ask ${id} ${q.requestId}`);
  }
  async cancelAsk(id: string): Promise<void> {
    err(`[chat] cancelAsk ${id}`);
  }
  typing(): void {}
  async sayResult(target: string, r: CommandResult): Promise<void> {
    err(`[chat] result ${target} ${r.kind}`);
  }
  async postRequest(r: { id: string }): Promise<string> {
    err(`[chat] sign-in request ${r.id}`); // the pairing code is shown in the browser only
    return r.id;
  }
  async deleteRequest(ref: string): Promise<void> {
    err(`[chat] sign-in request ${ref} removed`);
  }
  async notify(text: string): Promise<void> {
    err(`[chat] notify: ${text}`);
  }
}

/** The PR feed with its remembered announcements and the late-bound merge signal. */
export function makePrFeed(
  settings: ReturnType<typeof loadSettings>,
  hub: () => { onApprovedGreen(p: RawPr): void } | null,
  fetch: () => Promise<RawPr[]> = () => ghFetch({ githubUser: settings.githubUser, agentUser: settings.agentUser }),
): PrFeed {
  return new PrFeed({
    githubUser: settings.githubUser,
    agentUser: settings.agentUser,
    debounceMs: 180_000,
    fetch,
    announced: loadAnnounced(settings.stateDir),
    onApprovedGreen: (p) => hub()?.onApprovedGreen(p),
  });
}

export async function start(opts: Args): Promise<{ stop(): Promise<void>; address: { host: string; port: number } }> {
  const dir = opts.configDir ?? configDir();
  const settings = loadSettings(dir);
  if (opts.port !== undefined) settings.board.port = opts.port;
  const dev = opts.devInsecureLoopback;
  if (!dev && (!settings.board.tlsCert || !settings.board.tlsKey)) {
    throw new Error(
      'HTTPS is required: set board.tlsCert and board.tlsKey in config.json (or use --dev-insecure-loopback for local development)',
    );
  }
  if (dev) console.warn('DEV MODE: plain HTTP on 127.0.0.1 only, do not expose');
  setStoreWarn(err);
  ensureOwnerOnlyDir(settings.stateDir);
  ensureOwnerOnlyDir(path.join(settings.stateDir, 'out')); // default fileRoots

  // One effective token path for the client and every deny list (hub included), so the default can never differ.
  settings.runner.tokenFile ??= defaultTokenFile();
  let runner: RunnerPort;
  if (opts.fakeRunner) {
    const { FakeRunner } = await import('../testkit/fake-runner.ts');
    const fake = new FakeRunner();
    fake.autoReply = true;
    runner = fake;
  } else runner = new RunnerClient(settings.runner);

  let chat: ChatPort & AuthNotifier;
  let discord: { destroy(): unknown } | null = null;
  let adapter: DiscordAdapter | null = null;
  if (opts.noDiscord) chat = new NullChat();
  else {
    const cfg = loadConfig(dir);
    const client = await createClient(loadToken(dir));
    discord = client;
    adapter = new DiscordAdapter({
      client: client as unknown as DClient,
      config: {
        mainChannelId: cfg.mainChannelId,
        userId: cfg.userId,
        guildId: cfg.guildId,
        fileRoots: settings.fileRoots,
        deny: denyList({
          stateDir: settings.stateDir,
          tokenFile: settings.runner.tokenFile,
          secretFile: settings.drop?.secretFile,
          configDir: dir,
        }),
        gzDir: hubGzDir(settings.stateDir),
        quarantineRoot: settings.quarantineRoot,
        transcribeCommand: settings.transcribeCommand,
      },
      deps: { log: err },
    });
    chat = adapter;
  }

  const auth = new Auth({ notifier: chat, store: path.join(settings.stateDir, 'sessions.json'), log: err });
  let hubRef: Hub | null = null; // late-bound: the feed is built before the hub
  const prFeed = opts.fakeRunner || dev ? null : makePrFeed(settings, () => hubRef);
  const dropSecret = settings.drop ? loadSecret(settings.drop.secretFile) : undefined;
  const hub = new Hub({
    runner,
    chat,
    settings,
    prFeed,
    quota: () => readQuota(settings.quotaFile, Date.now()),
    auth,
    log: err,
    dropSecret,
    configDir: dir,
  });
  hubRef = hub;
  await hub.start();
  if (adapter) {
    adapter.attach(hub, auth);
    hub.setDiscordUp(true);
  }

  const web = createServer({
    hub,
    auth,
    settings: settings.board,
    log: err,
    devInsecureLoopback: dev,
    dropOrigin: settings.drop ? new URL(settings.drop.url).origin : undefined,
  });
  const address = await web.listen();
  err(`board listening on ${dev ? 'http' : 'https'}://${address.host}:${address.port}`);

  if (opts.fakeRunner && opts.noDiscord) {
    for (const t of ['!new demo session', '!new second demo session'])
      await hub.incoming({ threadId: 'main', text: t, origin: 'web' });
  }

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      const errs: unknown[] = [];
      for (const step of [() => web.close(), () => hub.stop(), () => discord?.destroy()]) {
        try {
          await step();
        } catch (e) {
          errs.push(e); // a failing step must not skip the ones after it
          err('shutdown step failed:', (e as Error).message);
        }
      }
      if (errs.length) throw errs[0];
    })());
  return { stop, address };
}

async function cli(): Promise<void> {
  let svc: Awaited<ReturnType<typeof start>>;
  try {
    svc = await start(parseArgs(process.argv.slice(2)));
  } catch (e) {
    err(`error: ${(e as Error).message}`);
    process.exit(1);
  }
  let down = false;
  const shutdown = () => {
    if (down) return;
    down = true;
    const t = setTimeout(() => process.exit(1), 10_000); // a hung close must not hold the process
    t.unref();
    svc.stop().then(
      () => process.exit(0),
      (e) => {
        err('shutdown error:', (e as Error).message);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void cli();
