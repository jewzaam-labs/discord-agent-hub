import type { HostProcs } from '../util/proc-stats.ts';
import type { VoiceJoin } from './media.ts';
import type { HubVersion } from '../util/version.ts';
// Shared contracts between the hub's parts. The service owns state; the Discord adapter, the web server and the runner client
// are plug-ins around it. Every plug-in is replaceable by a fake in tests (see testkit/).

// ---------- runner (contract: discord-agent-runner docs/architecture/api.md) ----------
export type SessionState = 'running' | 'pending' | 'stopped';
/** What the board and Discord show: the runner's 'stopped' splits into idle (process alive, no work) and stopped (no process). */
export type ThreadState = SessionState | 'idle';

/** Hard cap on how long a question to the owner may stay open (owner rule, 2026-12-23). */
export const QUESTION_MAX_MS = 30 * 60_000;

export interface Question {
  requestId: string;
  expiresAt?: number; // epoch ms: set by the hub when the question arrives; after it the question is closed
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description: string }[];
  }[];
}

export interface RunnerSession {
  key: string;
  sessionId: string;
  state: SessionState;
  question: Question | null;
  model: string;
  cwd: string;
  live: boolean;
  background: number;
  lastUserMessageAt: string | null;
  lastActivityAt: string | null;
  contextPercent: number | null;
  queued: number;
}

export type RunnerEvent = { seq: number; t: string; key: string } & (
  | { type: 'session.updated'; session: RunnerSession }
  | { type: 'message.accepted'; messageId?: string }
  | { type: 'assistant.text'; text: string; final: boolean }
  | { type: 'assistant.file'; path: string }
  | { type: 'file.refused'; reason: string }
  | { type: 'question.asked'; question: Question }
  | { type: 'question.cleared'; requestId: string; answered: boolean }
  | { type: 'turn.finished'; result: 'success' | 'error' | 'interrupted'; costUsd?: number; contextPercent?: number }
  | { type: 'limit.reached'; resetsAt?: string }
  | { type: 'session.error'; code: string; logRef: string }
);

/** A rejected browser voice upload; status is the HTTP status the web layer answers with. */
export class VoiceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** HTTP error from the runner (status 409 = no such open question, 410 = replay buffer too old, ...). */
export class RunnerError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface RunnerPort {
  health(): Promise<boolean>;
  listSessions(): Promise<RunnerSession[]>;
  putSession(
    key: string,
    body: { model: string; cwd: string; appendSystemPrompt?: string; sessionId?: string },
  ): Promise<RunnerSession>;
  send(key: string, text: string, attachments?: string[]): Promise<void>;
  answer(key: string, requestId: string, answers: Record<string, string>): Promise<void>;
  /** The question expired: the session is told `message` (the runner denies the tool request). An old runner answers 400. */
  expire(key: string, requestId: string, message: string): Promise<void>;
  interrupt(key: string): Promise<void>;
  stop(key: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** Streams events with seq > since to onEvent until the stream ends or signal aborts. Rejects with RunnerError(410) when since is too old. */
  events(
    since: number | undefined,
    onEvent: (e: RunnerEvent) => void,
    signal: AbortSignal,
    onOpen?: () => void, // called once the stream response has opened with a non-error status
  ): Promise<void>;
}

// ---------- board model (what the service publishes to the browser) ----------
export interface BoardSession {
  id: string; // Discord thread id (= runner key)
  name: string; // thread name without status icons
  state: ThreadState;
  asking: boolean; // an AskUserQuestion is open (the hourglass prefix in Discord)
  model: string;
  lastUserMessageAt: number | null; // ms; the only sort key inside a group
  lastUserText?: string; // the user's last message, truncated (hover preview)
  scheduleCount: number; // open schedules
  todoCount: number; // open to-dos
  voice: number; // voice recordings in flight: being transcribed plus one per recording being made now (voiceRecording is the second part)
  voiceRecording: number; // of voice: recordings being made right now
  background: number;
  review?: string; // reviewKey for !review threads
  folder: string; // drop folder name for the thread (see util/folder-name.ts)
  contextPercent: number | null; // share of the context window in use (runner mirror); null until reported
  paused: boolean; // !pause: incoming messages are held
  held: number; // messages held while paused or quota-held
  quotaGate: string; // 'always' | '5h' | '7d' | 'both'
  quotaHeld: boolean; // the gate is not met: messages are held until the quota is green again
  prepped?: boolean; // compacted while idle (idle prep): the handoff waits for the next message, the board hides the context percentage
}

export interface ScheduleItem {
  id: number;
  kind: 'session' | 'remind';
  threadId: string; // a thread id, or 'main'
  due: number; // ms epoch
  text: string;
  status: 'open' | 'fired' | 'cancelled' | 'failed'; // failed: out of retries, kept until restored or cancelled
  closedAt?: number; // ms epoch; set when fired or cancelled (kept one hour for the "Show last hour" list)
  tries?: number;
  origin?: 'agent' | 'limit'; // agent: set by the thread's own session (scripts/schedule.mjs); limit: the hub's continue after a usage limit; absent = the owner
  createdAt?: number; // ms epoch; agent items only
}

export interface TodoItem {
  id: number;
  threadId: string; // a thread id, or 'main'
  text: string;
  created: number;
  agent?: boolean; // added by the thread's own session (scripts/todo.mjs); the text already starts with AGENT_TODO_PREFIX
  done?: number; // ms epoch when completed (kept one hour for the popover, 30 days for `!todo done`)
}

export type PrState = 'ready' | 'pending' | 'reviewing' | 'editing' | 'approved' | 'dismissed';

export interface PrCard {
  key: string; // owner/repo#n
  url: string;
  repo: string;
  number: number;
  title: string;
  state: PrState;
  tag: string; // short label in the card ('automated-review', 'manual-review', 'queued', 'checks failing', ...)
  tone: 'g' | 'y' | 'b' | 'pu' | 'r' | ''; // tag colour as in the mock
  inFlight?: 'pending' | 'reviewing'; // approved while the review label says pending / reviewing: grouped by the label, not Ready
  queued?: boolean; // queued to merge (merge queue or auto-merge): the board adds a 'queued' label
  detail: string; // second line ('updated 6m', 'in review 4m', 'sent back 22m ago')
  updatedAt: number;
  stale?: boolean; // carried over from an earlier poll or a restart: the last refresh of this PR failed or has not happened yet
  threadId?: string; // the open thread whose session opened the PR (from the PR url in its final reply)
  threadName?: string;
}

export interface QuotaWindow {
  percentLeft: number;
  resetsAt: number | null;
  label: string; // '7-day'
  windowMs?: number | null; // length of the quota window; with resetsAt it places "now" inside the window
}

export interface Quota extends QuotaWindow {
  fiveHour?: QuotaWindow; // only when the plan has a 5-hour window; the board then shows both
  asOf?: number; // set only when the file is older than the writer interval allows (the writer is stalled): ms epoch of the last write, the board marks the chip stale
}

export interface BoardState {
  now: number;
  main: { name: 'Main'; voice: number; voiceRecording: number };
  sessions: BoardSession[]; // unsorted; the page groups and sorts
  schedules: ScheduleItem[]; // open, plus fired/cancelled from the last hour
  todos: TodoItem[]; // open, plus done from the last hour
  prs: PrCard[];
  prsUpdatedAt?: number | null; // when the PR feed last polled successfully (ms); the refresh button's tooltip
  prsError?: string | null; // why the last poll failed (the chips then show the last good data); null/absent = fine
  prsFailures?: number; // consecutive failed polls; 0/absent = fine (the refresh button turns red)
  prsFailingSince?: number | null; // ms: when the current run of failures began
  prsNextTryAt?: number | null; // ms: when the timer polls again while failing (backoff)
  quota: Quota | null; // null = hide
  health: { runner: boolean; discord: boolean; drop: boolean | null };
  unread: Record<string, number>; // thread id or 'main' -> messages the owner has not read; absent = none
  closed: { id: string; name: string; closedAt: number }[]; // closed threads that can be reopened (board search)
  botName: string; // the name Discord shows for the bot: the board labels its messages with it
  order: string[]; // open thread ids in the owner's list order (every open thread)
  groups: ThreadGroup[]; // owner's thread groups in display order; members are open threads, never 'main'
  discordGuildId: string | null; // for 'Open in Discord' links; null in dev mode
  idlePrep: boolean; // global switch: idle prep may start (Owner menu, !idleprep)
  interThread: boolean; // global switch: threads may message each other (Owner menu, !threadmsg)
  version?: HubVersion; // the code this hub runs; a change after a restart makes the board offer a reload
}

/** A named, collapsible set of threads in the board's list (flat: no nesting). Members keep the order shown inside the group. */
export interface ThreadGroup {
  id: string;
  name: string;
  members: string[];
}

/** Owner preferences kept on the hub so every browser and sign-in sees the same: board settings and read markers. */
export interface Prefs {
  settings: { width: string; colors: Record<string, string>; unreadOnly: boolean; imageScale: string } | null; // null = never saved (browsers keep their own)
  read: Record<string, { id: string; t: number }>; // thread id or 'main' -> last message read
  pins?: Record<string, Pin[]>; // thread id or 'main' -> pinned messages, oldest pin first; absent = none
  alarms?: Record<string, Alarm[]>; // thread id or 'main' -> fired owner reminders not yet cleared, oldest first; absent = none
}

/** A fired owner reminder (schedule kind 'remind') that stays on the board until the owner clears it. */
export interface Alarm {
  id: number; // the schedule id it came from
  t: number; // ms epoch it fired
  text: string;
}

/** A pinned chat message: a snapshot, so the pin still shows after the message left the loaded history. */
export interface Pin {
  id: string;
  role: 'user' | 'assistant' | 'voice';
  t: number; // ms epoch of the message
  text: string;
}

export interface ChatMessage {
  id: string;
  threadId: string; // thread id or 'main'
  role: 'user' | 'assistant' | 'system' | 'inject' | 'voice' | 'question';
  text: string;
  t: number; // ms epoch
  origin?: 'web' | 'discord';
  quiet?: boolean; // shown in the history but never counted as unread (quota setting replies and notes)
  pending?: boolean; // voice bubble waiting for its transcript
  rid?: string; // voice bubble whose audio is still on the hub (pending or failed): the board offers it as a download
  files?: { name: string; path: string; size?: number; sha256?: string; w?: number; h?: number }[]; // w, h: pixels of an image
  question?: Question; // role 'question'
  answers?: Record<string, string>; // role 'question': what was answered from the board (question text -> chosen labels, joined)
  expired?: boolean; // role 'question': nobody answered before question.expiresAt; the card is greyed and an answer is refused
  closed?: boolean; // role 'question': no longer open (answered elsewhere, cancelled or the turn ended); the card stays but is read-only
}

export type HubEvent =
  | { type: 'state'; state: BoardState }
  | { type: 'chat'; message: ChatMessage } // new message, or the same id again with updated fields (voice bubble resolved)
  | { type: 'typing'; threadId: string; on: boolean }
  | { type: 'prefs'; prefs: Prefs };

// ---------- command results ----------
export type CommandResult =
  | { kind: 'text'; text: string; failed?: boolean; quiet?: boolean } // failed: the message was not delivered (the board keeps the draft); quiet: logged but never unread
  | { kind: 'schedules'; scope: string; items: ScheduleItem[]; byThread: boolean } // Discord renders Components V2 lists
  | { kind: 'todos'; scope: string; items: TodoItem[]; byThread: boolean; done: boolean }
  | { kind: 'none' };

// ---------- ports the service drives (Discord adapter implements ChatPort) ----------
export interface ChatPort {
  /** Creates a thread under the main channel; returns its id. */
  createThread(title: string): Promise<string>;
  /** Applies the status prefix (running/pending/stopped icon, hourglass when asking) to the thread name, skipping no-op renames. */
  /** Discord thread title: only slow-changing markers (paused, question, scheduled); live state is board-only (renames are rate limited). */
  setThreadStatus(threadId: string, s: { name: string; asking: boolean; scheduled: boolean }): Promise<void>;
  archiveThread(threadId: string): Promise<void>;
  unarchiveThread(threadId: string): Promise<void>;
  /** Posts to a thread or to 'main'. mention: ping the owner. files: absolute paths to attach. */
  /** `skip`: leading chunks a failed attempt already delivered. A rejection may carry `sent`, the chunks delivered so far. */
  /** silent: Discord SUPPRESS_NOTIFICATIONS (the message is posted but does not ping). */
  say(
    target: string,
    msg: { text: string; files?: string[]; mention?: boolean; silent?: boolean; skip?: number },
  ): Promise<void>;
  /** Shows an open question (poll or buttons). The user's answer arrives through service.answer(). */
  ask(threadId: string, q: Question): Promise<void>;
  cancelAsk(threadId: string): Promise<void>;
  typing(threadId: string, on: boolean): void;
  /** Posts a rendered command result (lists with buttons). */
  sayResult(target: string, r: CommandResult): Promise<void>;
}

/** What the adapter hands the service for text typed (or transcribed) in Discord or the board. */
export interface Incoming {
  threadId: string; // thread id or 'main'
  text: string; // already prepared: voice transcribed, attachments saved and described
  origin: 'web' | 'discord';
  attachments?: string[]; // absolute paths the session may read
  threadName?: string; // the Discord channel name, used to register a hand-made thread
}

/** The service API used by the Discord adapter, the web server and the main entry point. */
export interface HubApi {
  /** A webhook message in the alerts channel or a Discord reconnect: rings the doorbell; the alerts are read from Prometheus. Absent when alerts are not configured. */
  alertsDoorbell?(): void;
  /** Top CPU and memory consumers rolled up per thread: a shared point-in-time snapshot (a fresh read takes a few seconds). */
  hostProcs(): Promise<HostProcs>;
  setDiscordUp(up: boolean): void;
  snapshot(): BoardState;
  history(threadId: string): ChatMessage[];
  chatFile(threadId: string, msgId: string, n: number): { path: string; name: string } | { error: string };
  /** The audio of a recording still on the hub as one file (lossless join), or why there is none. */
  voiceAudio(threadId: string, rid: string): Promise<VoiceJoin>;
  prefs(): Prefs;
  /** Merges validated board settings into the owner's prefs. */
  setSettings(s: { width?: string; colors?: Record<string, string>; unreadOnly?: boolean; imageScale?: string }): void;
  /** Global switch for thread-to-thread messages (default on). */
  setInterThread(on: boolean): void;
  /** Global switch for idle prep (default on). */
  setIdlePrep(on: boolean): void;
  /** Sets the list order. Unknown or closed ids are ignored; open threads not listed keep their place below. */
  setOrder(ids: string[]): void;
  /** Replaces the thread groups. Closed or unknown threads and 'main' are dropped; a thread joins at most one group. */
  setGroups(groups: ThreadGroup[]): void;
  /** Renames a thread (board, folder mapping and Discord). ok false: nothing usable in the name. */
  rename(threadId: string, name: string): Promise<{ ok: boolean; text: string }>;
  /** Moves the read marker of a thread to message `upTo` (null = nothing read). Without `force` it never moves back. False: unknown message. */
  markRead(threadId: string, upTo: string | null, force: boolean): boolean;
  /** Pins (on) or unpins a chat message of the thread. 'unknown': unknown message, a kind that cannot be pinned, or a voice message still waiting for its transcript; 'full': the thread already has MAX_PINS pins. Pinning twice keeps one pin. */
  setPin(threadId: string, msgId: string, on: boolean): 'ok' | 'unknown' | 'full';
  /** Clears one fired alarm of the thread. false: no such alarm. */
  clearAlarm(threadId: string, id: number): boolean;
  /** The board's "+" button: `!new <title>` without a message in Main. ok: the new thread's id; else text is the reason. */
  newThreadFromBoard(title: string): Promise<{ ok: boolean; text: string; threadId?: string }>;
  /** Reopens a thread closed with !close: unarchives it; its next message resumes the same Claude session. */
  reopen(threadId: string): Promise<{ ok: boolean; text: string }>;
  dismissReview(url: string): Promise<{ ok: boolean; text: string }>;
  restoreReview(url: string): Promise<{ ok: boolean; text: string }>;
  /** The board's refresh button / !prs refresh: re-polls the PR feed now (throttled, one in flight) and returns when it is done. */
  refreshPrs(): Promise<{ ok: boolean; throttled: boolean; updatedAt: number | null; error: string | null }>;
  subscribe(fn: (e: HubEvent) => void): () => void;
  /** Ordinary text or a `!command`. Resolves when handled (not when the agent replied). */
  incoming(i: Incoming): Promise<CommandResult>;
  answer(threadId: string, requestId: string, answers: Record<string, string>): Promise<boolean>;
  /** True when the question expired unanswered (an answer to it is refused, never delivered late). */
  questionExpired(threadId: string, requestId: string): boolean;
  stop(threadId: string): Promise<void>;
  cancelSchedule(id: number): boolean;
  restoreSchedule(id: number): boolean;
  setTodoDone(id: number, done: boolean): boolean;
  /** Voice recorded in the browser: shows a pending bubble, transcribes, delivers. Rejects over the limits. */
  voice(threadId: string, bytes: Uint8Array): Promise<void>;
  /** One finished segment of a long browser recording: kept, transcribed in the background, in order. Idempotent per n. */
  voicePart(threadId: string, rid: string, n: number, bytes: Uint8Array): Promise<void>;
  /** The recording has `parts` segments (0..parts-1): delivers the joined transcript once every part has one. */
  voiceFinish(threadId: string, rid: string, parts: number): Promise<void>;
  /** Throws the recording away (cancelled or discarded on the board). */
  voiceDrop(threadId: string, rid: string): Promise<void>;
  /** A browser is recording now (first call) or still is (every 30 s); a stop, finish or drop ends it, 90 s of silence too. */
  voiceStart(threadId: string, rid: string): Promise<void>;
  voiceStop(threadId: string, rid: string): Promise<void>;
  /** A file from the composer: saved under the quarantine folder; the opaque handle goes with the next message (as `attachments`, origin web). */
  saveUpload(
    threadId: string,
    name: string,
    bytes: Uint8Array,
  ): Promise<{ handle: string; name: string; size: number; sha256: string }>;
  /** Token + URL for the browser to talk to the drop (upload or read), or null when no drop is configured. */
  dropToken(
    threadId: string,
    op: 'upload' | 'read',
    file?: { name: string; size: number; sha256?: string },
  ): { url: string; token: string; folder: string } | null;
  /** True when threadId is "main" or a live thread id. */
  hasThread(threadId: string): boolean;
  dropConfigured(): boolean;
}

// ---------- board sign-in (web/auth.ts implements AuthPort; the adapter implements AuthNotifier) ----------
export interface SignInRequest {
  id: string;
  codes: [string, string, string]; // candidate codes shown as buttons, shuffled; one matches the board's pairing code
  userAgent: string; // unverified, from the requesting browser
  source: string; // remote address
  expiresAt: number;
}

export interface AuthNotifier {
  /** Posts the request with three code buttons and Deny; returns an opaque reference for deleteRequest. */
  postRequest(r: SignInRequest): Promise<string>;
  deleteRequest(ref: string): Promise<void>;
  /** Tells the owner (main channel) something about sign-in, e.g. the lockout. */
  notify(text: string): Promise<void>;
}

export interface AuthPort {
  /** The owner pressed a code button or Deny. */
  resolve(requestId: string, choice: { code: string } | { deny: true }): Promise<void>;
  /** !signin: clear lockout and hourly counters, reserve a fresh slot. */
  ownerRecover(): void;
  /** !signout-all: invalidate every board session. */
  signOutAll(): number;
}

// ---------- configuration (config.json next to secrets.env; see config.ts) ----------
export interface HubSettings {
  board: {
    host: string; // bind address
    port: number;
    tlsCert?: string; // paths
    tlsKey?: string;
    origin?: string; // public https origin for Origin checks, e.g. https://hub.home:8443
  };
  runner: { url: string; tokenFile?: string };
  drop?: { url: string; secretFile: string; folderRoot?: string };
  alerts?: {
    channelId: string;
    webhookId?: string;
    threadName: string;
    prometheusUrl: string;
  };
  transcribeCommand: string[]; // argv with '{file}' placeholder
  quarantineRoot: string;
  sourceRoot: string;
  fileRoots: string[]; // roots for [[file:]] and assistant.file
  stateDir: string;
  maxLiveSessions: number;
  // GitHub identities: no defaults. Without both the PR feed is off; without githubUser review posts are not on anyone's behalf.
  githubUser?: string; // whose review requests drive the PR chips
  agentUser?: string; // the account that authors agent PRs
  prOwners: string[]; // users/orgs searched for PRs (default: githubUser and agentUser)
  bumpAuthors?: string[]; // logins whose PR bodies' `Source:` lines may assign the PR to a thread (CI bots, `<app>[bot]`); absent = off
  bumpSourceOwners?: string[]; // repository owners whose commits a `Source:` line may name (default: autoReviewOwners; does not affect PR classification)
  autoReviewOwners: string[]; // repository owners whose PRs the automatic review always covers (default: jewzaam-labs)
  // External locations (config.ts fills the defaults; each is checked when the command that needs it runs)
  reviewScriptsDir?: string; // holds pack-findings.ps1 (vendored in scripts/)
  memoryScript?: string; // memory.ps1 named in the !dump prompt
  registryScript?: string; // registry.ps1 named in the !dump prompt
  handoffDir?: string; // folder for !compact handoff notes (default <sourceRoot>/work/handoff)
  questionTimeoutMin?: number; // minutes an agent's question stays open (1..30, default 30; the hard cap is QUESTION_MAX_MS)
  questionTimeoutSec?: number; // test override only (env HUB_QUESTION_TIMEOUT_SEC): seconds, never above the cap
  autoCompactPct?: number; // context percent that starts an automatic !compact (config.ts default 70, 0 = off)
  idlePrepMinutes?: number; // minutes idle after which a big thread is dumped and compacted while the prompt cache is warm (hub default 50, 0 = off)
}
