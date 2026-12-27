// Hub commands (the `!` prefix; `/` text goes to Claude unchanged). parse() returns null for ordinary text.
// fable is allowed for a thread's main session (user decision); the "never fable" rule is for sub-agents inside sessions.
import { QUOTA_GATES } from '../web/public/format.js';
export const MODELS: string[] = ['sonnet', 'haiku', 'opus', 'fable'];

export type Parsed =
  | { name: 'compact'; text: string }
  | { name: 'new' | 'review' | 'rule' | 'in' | 'at' | 'remind' | 'cancel'; text: string }
  | { name: 'todo'; text?: string; done?: boolean }
  | { name: 'model'; model: string }
  | { name: 'quota'; gate: string }
  | { name: 'pr-owner'; pr: string; target?: string; end?: 'silent' | 'notify' }
  | { name: 'prs'; refresh?: boolean }
  | { name: 'threadmsg'; on?: boolean }
  | { name: 'idleprep'; on?: boolean }
  | { name: 'peek' | 'discard'; text?: string }
  | {
      name:
        'stop' | 'help' | 'sessions' | 'close' | 'dump' | 'schedules' | 'pause' | 'resume' | 'signin' | 'signout-all';
    }
  | { name: 'error'; message: string };

// The one command table: !help is generated from it and a test checks every entry parses.
export const COMMANDS: [string, string, string][] = [
  [
    'new',
    ' <title> [in <folder>]',
    'create a thread with its own Claude session (working folder: the source root, or <folder> under it)',
  ],
  [
    'review',
    ' <PR or repo url> [text]',
    'repo[/tree/<branch>] url: review it in its own thread, reported there; [text] guides it (PR reviews run in the external orchestrator)',
  ],
  ['rule', ' <text>', 'new thread curates a global rule (add/change/remove); asks if unclear'],
  ['sessions', '', 'threads with live or resumable sessions: state, model, last activity'],
  [
    'pr-owner',
    ' <PR url or repo#n> [here|main|thread id] [silent|notify]',
    'move a PR to a thread (default: this one) or back to the hub (main); the board then lists it under that thread. silent: its merge or close is shown on the board only, not sent to the session (notify = default). Anywhere',
  ],
  [
    'prs',
    ' [refresh]',
    'PRs awaiting your review, plus all open agent PRs by state; refresh polls GitHub first (at most every 5 s)',
  ],
  [
    'threadmsg',
    ' [on|off]',
    'global switch for thread-to-thread messages (default on; also in the board Owner menu); without an argument it shows the state. Anywhere',
  ],
  ['stop', '', 'thread: interrupt the running turn (the session stays resumable)'],
  ['model', ` <${MODELS.join('|')}>`, "thread: set the model of this thread's session (applies from the next message)"],
  [
    'quota',
    ' <never|5h|7d|both>',
    'thread: run only while that quota window is green; otherwise messages are held and sent when it is green again',
  ],
  [
    'close',
    '',
    'thread: end the session and archive the thread (history kept; a new message in it, or board search, reopens it and resumes the session)',
  ],
  [
    'dump',
    '',
    'thread: persist this thread context (dump skill, memory, NEXT.md, knowledgebase/standards PRs) so it can be closed',
  ],
  [
    'compact',
    ' [focus]',
    'thread: dump (as !dump), write a handoff note, then /compact and continue from the note (also runs by itself at autoCompactPct context)',
  ],
  ['pause', '', 'thread: hold your messages instead of sending them; the title shows the pause'],
  ['resume', '', 'thread: send all held messages as one prompt (alias !unpause)'],
  ['peek', ' [n]', 'thread: list the held messages (alias !queue); !peek 2 shows message 2 in full'],
  ['discard', ' [n]', 'thread: drop held messages, or only n; stays paused'],
  ['in', ' <10m|2h|1h30m> <text>', "thread: send <text> to this thread's session after the delay"],
  [
    'at',
    ' <10am|3:30pm|noon|midnight|YYYY-MM-DD [time]> <text>',
    "thread: send <text> to this thread's session at that time (US Eastern; a date alone is 8am; am/pm required)",
  ],
  ['remind', ' <delay or time as above> <text>', 'a reminder posted here that mentions you; the session never sees it'],
  ['schedules', '', 'pending !in/!at/!remind items here'],
  ['cancel', ' <id>', 'cancel a pending item here'],
  ['todo', ' [text|done]', 'your to-dos'],
  ['signin', '', 'let the board sign-in start again (clears lockout and hourly counters)'],
  [
    'idleprep',
    ' [on|off]',
    'global switch for idle prep: dump and compact big idle threads before the prompt cache expires (default on; also in the board Owner menu); without an argument it shows the state. Anywhere',
  ],
  ['signout-all', '', 'sign every browser out of the board (alias !signoutall)'],
  ['help', '', 'this list. Anything starting with / (/clear, /compact, /context, ...) goes to Claude'],
];

const GROUPS: [string, string[]][] = [
  ['Main channel', ['new', 'review', 'rule', 'sessions', 'prs', 'pr-owner', 'threadmsg', 'idleprep']],
  ['Session control', ['stop', 'model', 'quota', 'close', 'dump', 'compact']],
  ['Hold messages', ['pause', 'resume', 'peek', 'discard']],
  ['Scheduling', ['in', 'at', 'remind', 'schedules', 'cancel']],
  ['To-dos', ['todo']],
  ['Board access', ['signin', 'signout-all']],
  ['Other', ['help']],
];

const line = ([n, a, d]: [string, string, string]): string => `!${n}${a} - ${d}`;
export const HELP: string = GROUPS.map(
  ([title, names]) =>
    `**${title}**\n${names.map((n) => line(COMMANDS.find((c) => c[0] === n) ?? [n, '', '?'])).join('\n')}`,
).join('\n\n');

const NUM = /^#?\d+$/;

// Over-long text is refused, never cut: a truncated scheduled instruction would run with its end missing.
const capped = (name: string, arg: string, max: number, ok: Parsed): Parsed =>
  arg.length > max ? { name: 'error', message: `!${name} text is ${arg.length} characters; the limit is ${max}` } : ok;

export function parse(text: string): Parsed | null {
  const m = /^!([\w-]+)[ \t]*([\s\S]*)$/.exec(String(text).trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const arg = m[2]!.trim();
  switch (name) {
    case 'stop':
    case 'help':
    case 'sessions':
    case 'close':
    case 'dump':
    case 'schedules':
    case 'pause':
    case 'signin':
      return { name };
    case 'prs':
      return /^refresh$/i.test(arg) ? { name, refresh: true } : { name };
    case 'threadmsg':
      return /^(on|off)$/i.test(arg)
        ? { name, on: arg.toLowerCase() === 'on' }
        : arg
          ? { name: 'error', message: '!threadmsg takes on, off, or nothing (shows the state)' }
          : { name };
    case 'idleprep':
      return /^(on|off)$/i.test(arg)
        ? { name, on: arg.toLowerCase() === 'on' }
        : arg
          ? { name: 'error', message: '!idleprep takes on, off, or nothing (shows the state)' }
          : { name };
    case 'signout-all':
    case 'signoutall':
      return { name: 'signout-all' };
    case 'compact':
      return capped(name, arg, 500, { name, text: arg });
    case 'in':
    case 'at':
    case 'remind':
      return arg
        ? capped(name, arg, 2000, { name, text: arg })
        : { name: 'error', message: `!${name} needs a time and a message: !${name} <when> <text>` };
    case 'todo':
    case 'todos':
      return /^(done|completed)$/i.test(arg)
        ? { name: 'todo', done: true }
        : capped(name, arg, 500, { name: 'todo', text: arg });
    case 'resume':
    case 'unpause':
      return { name: 'resume' };
    case 'peek':
    case 'queue':
    case 'discard': {
      const n = name === 'discard' ? 'discard' : 'peek';
      if (!arg) return { name: n };
      return NUM.test(arg)
        ? { name: n, text: arg.replace('#', '') }
        : { name: 'error', message: `!${name} takes a message number from !peek, or nothing` };
    }
    case 'cancel':
      return NUM.test(arg)
        ? { name, text: arg.replace('#', '') }
        : { name: 'error', message: '!cancel needs an id from !schedules: !cancel 3' };
    case 'rule':
      return arg
        ? capped(name, arg, 1500, { name, text: arg })
        : { name: 'error', message: '!rule needs the rule text: !rule <text>' };
    case 'new':
      return arg
        ? capped(name, arg, 2000, { name, text: arg })
        : { name: 'error', message: '!new needs a title: !new <title> [in <folder>]' };
    case 'review':
      return arg
        ? capped(name, arg, 2000, { name, text: arg })
        : {
            name: 'error',
            message:
              '!review needs a GitHub pull request or repository URL: !review https://github.com/<owner>/<repo>[/pull/<n>] [text]',
          };
    case 'pr-owner': {
      const words = arg.split(/\s+/).filter(Boolean);
      const end = words.length > 1 && /^(silent|notify)$/i.test(words.at(-1)!) ? words.pop()!.toLowerCase() : undefined;
      const [pr = '', target, ...rest] = words;
      if (!pr || rest.length)
        return {
          name: 'error',
          message:
            '!pr-owner needs a PR and optionally where it goes: !pr-owner <PR url or repo#n> [here|main|thread id] [silent|notify]',
        };
      return {
        name: 'pr-owner',
        pr,
        ...(target ? { target } : {}),
        ...(end ? { end: end as 'silent' | 'notify' } : {}),
      };
    }
    case 'model': {
      const model = arg.toLowerCase();
      if (!MODELS.includes(model)) return { name: 'error', message: `!model takes one of: ${MODELS.join(', ')}` };
      return { name, model };
    }
    case 'quota': {
      const lower = arg.toLowerCase();
      const gate = lower === 'never' ? 'always' : lower; // the board calls it Never
      if (!QUOTA_GATES.includes(gate))
        return { name: 'error', message: `!quota takes one of: ${QUOTA_GATES.join(', ')}` };
      return { name, gate };
    }
    default:
      return { name: 'error', message: `unknown command !${name}. Try !help` };
  }
}
