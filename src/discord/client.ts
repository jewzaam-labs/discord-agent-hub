// The only place that creates the real discord.js client (everything else talks to the minimal shape the adapter declares).
import { Client, GatewayIntentBits as I } from 'discord.js';

/** Logs in and resolves once the gateway is ready. The token is never logged. */
export async function createClient(token: string): Promise<Client> {
  // rest timeout: uploads crawl on a slow uplink; the 15 s default aborted small screenshots
  const client = new Client({
    intents: [I.Guilds, I.GuildMessages, I.MessageContent, I.GuildMessagePolls],
    rest: { timeout: 120000 },
  });
  await client.login(token);
  return client;
}
