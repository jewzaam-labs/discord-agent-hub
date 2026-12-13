// Dev entry: node testkit/dev-main.ts [--config-dir <dir>] [--port <n>]
// Plain HTTP on 127.0.0.1, in-memory fake runner, no Discord. Never expose it. The real entry is src/main.ts.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, start } from '../src/main.ts';
import { FakeRunner } from './fake-runner.ts';
import { NullChat } from './null-chat.ts';

export async function startDev(argv: string[]): ReturnType<typeof start> {
  const runner = new FakeRunner();
  runner.autoReply = true;
  const svc = await start({ ...parseArgs(argv), devInsecureLoopback: true }, { runner, chat: new NullChat() });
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
