// The only place that creates the real discord.js client (everything else talks to the minimal shape the adapter declares).
import { Client, GatewayIntentBits as I } from 'discord.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BootFn = (...a: any[]) => void;
const bootLogs = new WeakMap<Client, [string, BootFn][]>();

/** Removes the temporary login-window listeners; call once the adapter is attached. */
export function detachBootLog(client: Client): void {
  for (const [ev, fn] of bootLogs.get(client) ?? []) client.off(ev, fn);
  bootLogs.delete(client);
}

/** Logs in and resolves once the gateway is ready. The token is never logged. */
export async function createClient(token: string, log: (...a: unknown[]) => void = console.error): Promise<Client> {
  // rest timeout: uploads crawl on a slow uplink; the 15 s default aborted small screenshots
  const client = new Client({
    intents: [I.Guilds, I.GuildMessages, I.MessageContent, I.GuildMessagePolls],
    rest: { timeout: 120000 },
  });
  // Logs only until the adapter attaches and takes over the same events (see detachBootLog).
  const boot: [string, BootFn][] = [
    ['error', (e: Error) => log('discord client error:', e.message)],
    ['shardError', (e: Error, id: number) => log(`discord shard ${id} error:`, e.message)],
    [
      'shardDisconnect',
      (ev: { code: number }, id: number) => log(`discord shard ${id} disconnected (code ${ev.code})`),
    ],
  ];
  for (const [ev, fn] of boot) client.on(ev, fn);
  bootLogs.set(client, boot);
  try {
    await client.login(token);
  } catch (e) {
    await client.destroy(); // a failed login must not leave the client (and its sockets and timers) alive
    throw e;
  }
  return client;
}
