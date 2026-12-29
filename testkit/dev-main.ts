// Dev entry: node testkit/dev-main.ts [--config-dir <dir>] [--port <n>]
// Plain HTTP on 127.0.0.1, in-memory fake runner, no Discord. Never expose it. The real entry is src/main.ts.
// Without --config-dir it runs in a fresh temp folder (config and state), so it never touches the live hub's files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, start } from '../src/main.ts';
import { FakeRunner } from './fake-runner.ts';
import { NullChat } from './null-chat.ts';

export async function startDev(argv: string[]): ReturnType<typeof start> {
  const runner = new FakeRunner();
  runner.autoReply = true;
  const args = parseArgs(argv);
  if (!args.configDir) {
    args.configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dev-'));
    fs.writeFileSync(
      path.join(args.configDir, 'config.json'),
      JSON.stringify({ stateDir: path.join(args.configDir, 'state') }),
    );
    console.warn(`DEV MODE: scratch config and state in ${args.configDir}`);
  }
  // HUB_DEV_VERSION=<id>|<subject> fakes the version (reload-chip-check restarts the dev hub with another one)
  const [vid, vsub = ''] = (process.env.HUB_DEV_VERSION ?? '').split('|');
  const version = vid ? { id: vid, short: vid.slice(0, 7), subject: vsub } : undefined;
  const svc = await start(
    { ...args, devInsecureLoopback: true },
    { runner, chat: new NullChat(), ...(version ? { version } : {}) },
  );
  for (const t of ['!new demo session', '!new second demo session'])
    await svc.hub.incoming({ threadId: 'main', text: t, origin: 'web' });
  return svc;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startDev(process.argv.slice(2)).then(
    (svc) => {
      const down = () => void svc.stop().finally(() => process.exit(0));
      process.on('SIGINT', down);
      process.on('SIGTERM', down);
    },
    (e) => {
      console.error(`error: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
