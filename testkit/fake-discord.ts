// Stand-in for the slice of discord.js the adapter uses (see the D* interfaces in src/discord/adapter.ts). No network.
// Lives in testkit/, not test/: `node --test test/**` must not run it.
import { EventEmitter } from 'node:events';
import type { DAttachment, DChannel, DClient, DInteraction, DMessage, SendOptions } from '../src/discord/adapter.ts';

let seq = 1000;
const nid = (): string => String(++seq);

export class FakeMessage implements DMessage {
  id = nid();
  channelId: string;
  guildId: string | null = null;
  content: string;
  author: { id: string; bot?: boolean };
  type?: number;
  system?: boolean;
  attachments: Map<string, DAttachment>;
  poll: { messageId: string; ended: boolean; resultsFinalized: boolean; end(): Promise<void> } | null = null;
  pollData: unknown;
  opts: SendOptions = {};
  deleted = false;
  channel: FakeChannel;
  constructor(
    channel: FakeChannel,
    o: { content?: string; author: { id: string; bot?: boolean }; attachments?: DAttachment[]; poll?: unknown },
  ) {
    this.channel = channel;
    this.channelId = channel.id;
    this.content = o.content ?? '';
    this.author = o.author;
    this.attachments = new Map((o.attachments ?? []).map((a, i) => [String(i), a]));
    if (o.poll) {
      this.pollData = o.poll;
      this.poll = {
        messageId: this.id,
        ended: false,
        resultsFinalized: false,
        end: async () => {
          this.poll!.ended = true;
        },
      };
    }
  }
  get components(): unknown[] {
    return (this.opts.components as unknown[]) ?? [];
  }
}

export class FakeChannel implements DChannel {
  sent: FakeMessage[] = [];
  typing = 0;
  renames: string[] = [];
  archived = false;
  failNextSend: Error | null = null; // set to make the next send reject once
  failSendWithFiles: Error | null = null; // reject every send that carries files
  threads = {
    create: async (o: { name: string; type: number; autoArchiveDuration: number }): Promise<FakeChannel> => {
      const t = this.world.makeThread(o.name, this.id);
      t.created = o;
      return t;
    },
  };
  messages = {
    delete: async (id: string): Promise<void> => {
      const m = this.sent.find((x) => x.id === id);
      if (!m) throw Object.assign(new Error('Unknown Message'), { code: 10008, status: 404 });
      m.deleted = true;
    },
  };
  created?: { name: string; type: number; autoArchiveDuration: number };
  world: FakeDiscord;
  id: string;
  name: string;
  parentId: string | null;
  constructor(world: FakeDiscord, id: string, name: string, parentId: string | null = null) {
    this.world = world;
    this.id = id;
    this.name = name;
    this.parentId = parentId;
  }
  isThread(): boolean {
    return !!this.parentId;
  }
  async setArchived(v: boolean): Promise<void> {
    this.archived = v;
  }
  async setName(n: string): Promise<void> {
    this.name = n;
    this.renames.push(n);
  }
  async sendTyping(): Promise<void> {
    this.typing++;
  }
  async send(o: SendOptions): Promise<FakeMessage> {
    if (this.failNextSend) {
      const e = this.failNextSend;
      this.failNextSend = null;
      throw e;
    }
    if (this.failSendWithFiles && o.files?.length) throw this.failSendWithFiles;
    const m = new FakeMessage(this, { content: o.content, author: { id: 'bot', bot: true }, poll: o.poll });
    m.opts = o;
    this.sent.push(m);
    return m;
  }
  /** Plain text of everything the bot sent, in order. */
  get texts(): string[] {
    return this.sent.map((m) => m.opts.content ?? '');
  }
}

export class FakeInteraction implements DInteraction {
  id = nid();
  updated: { flags?: number; components?: unknown[]; content?: string }[] = [];
  deferred = 0;
  onUpdate?: (o: { components?: unknown[] }) => void; // lets the source message follow its updates, as Discord does
  customId: string;
  user: { id: string };
  message: { id?: string; components: unknown[] };
  constructor(customId: string, user: { id: string }, message: { id?: string; components: unknown[] }) {
    this.customId = customId;
    this.user = user;
    this.message = message;
  }
  isButton(): boolean {
    return true;
  }
  async update(o: { flags?: number; components?: unknown[]; content?: string }): Promise<void> {
    this.updated.push(o);
    this.onUpdate?.(o);
  }
  async deferUpdate(): Promise<void> {
    this.deferred++;
  }
}

export class FakeDiscord extends EventEmitter implements DClient {
  channelMap = new Map<string, FakeChannel>();
  main: FakeChannel;
  channels = { fetch: async (id: string): Promise<FakeChannel | null> => this.channelMap.get(id) ?? null };
  o: { channelId?: string; userId?: string };
  constructor(o: { channelId?: string; userId?: string } = {}) {
    super();
    this.o = o;
    this.main = new FakeChannel(this, o.channelId ?? 'main-ch', 'main');
    this.channelMap.set(this.main.id, this.main);
  }
  get userId(): string {
    return this.o.userId ?? 'U1';
  }
  makeThread(name: string, parentId = this.main.id): FakeChannel {
    const t = new FakeChannel(this, nid(), name, parentId);
    this.channelMap.set(t.id, t);
    return t;
  }
  /** A message arriving from `from` (default: the allowlisted user). Emits messageCreate. */
  say(
    channel: FakeChannel,
    content: string,
    o: { from?: { id: string; bot?: boolean }; attachments?: DAttachment[]; type?: number; system?: boolean } = {},
  ): FakeMessage {
    const m = new FakeMessage(channel, { content, author: o.from ?? { id: this.userId }, attachments: o.attachments });
    if (o.type !== undefined) m.type = o.type;
    if (o.system) m.system = true;
    this.emit('messageCreate', m);
    return m;
  }
  vote(msg: FakeMessage, text: string, userId = this.userId, add = true): void {
    this.emit(add ? 'messagePollVoteAdd' : 'messagePollVoteRemove', { text, poll: msg.poll }, userId);
  }
  /** The poll ran out: Discord finalizes it and sends messageUpdate. */
  endPoll(msg: FakeMessage): void {
    msg.poll!.resultsFinalized = true;
    this.emit('messageUpdate', msg, msg);
  }
  /** A button press on `msg` (default: from the owner). */
  press(msg: FakeMessage, customId: string, userId = this.userId): FakeInteraction {
    const i = new FakeInteraction(customId, { id: userId }, { id: msg.id, components: msg.components });
    i.onUpdate = (o) => {
      if (o.components) msg.opts.components = o.components;
    };
    this.emit('interactionCreate', i);
    return i;
  }
}
