// Pull request chips (docs/architecture/design.md sections 2, 8, 12): classifies PRs into Ready / Pending / Reviewing / Editing / Approved.
import type { PrCard, PrState } from './types.ts';
import type { Logger } from '../util/logger.ts';
import { run as realRun } from './review.ts';
import { healthNotices, prUrl, reviewLink } from './health.ts';
import type { HealthNotice } from './health.ts';
import type { Run } from './review.ts';
import { readJson, writeJsonAtomic } from '../util/store.ts';

export interface RawPr {
  repo: string; // owner/name
  number: number;
  url: string;
  title: string;
  author: string;
  isDraft: boolean;
  headSha: string;
  updatedAt: string;
  pushedAt?: string;
  baseRef?: string;
  baseOid?: string; // the base branch's head commit (a stacked PR's base can move while its head stays)
  // The base branch uses a merge queue (cached lookup, only made for a PR that is behind); undefined = not asked or unknown.
  mergeQueue?: boolean;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  mergeStateStatus?: string;
  reviewDecision?: string | null;
  // Queued to merge: in GitHub's merge queue (mergeQueueEntry) or auto-merge enabled (autoMergeRequest).
  queued?: boolean;
  reviewRequestedFrom: string[];
  // Everyone ever asked to review (from the timeline). Converting a PR to draft drops the request, but the owner still follows it.
  everRequestedFrom?: string[];
  // Logins whose latest decisive review is CHANGES_REQUESTED: the owner asking for changes puts the PR in Editing, even if he was never a requested reviewer.
  changesRequestedBy?: string[];
  labels?: string[]; // GitHub label names on the PR
  // The k3s orchestrator's state label (`automated-review/<state>`, docs/operations.md); absent = none, or several (then reviewLabelConflict).
  reviewLabel?: ReviewLabel;
  reviewLabelConflict?: boolean;
  // `automated-review/skipped` (alone, or with `ready`): no automated review is needed; counts as soon as the label is there, not bound to a head.
  reviewSkipped?: boolean;
  // When the automatic review started, from the pending commit status `automated-review/running` that the orchestrator sets on the
  // head commit while it works. Absent = no review running.
  reviewRunningSince?: string;
  // The orchestrator ended the running status with error/failure: its description says why.
  reviewFailed?: { why: string; at: string };
  // The head commit carries the `automated-review/error` status in state ERROR/FAILURE: the head-bound error signal (the label is per PR).
  reviewErrorAtHead?: boolean;
  // Description of that status (the reason name), when it has one.
  reviewErrorWhy?: string;
  // startedAt is an optional addition to the contract: it gives the 'in review' time a real start time.
  checks: {
    name: string;
    status: 'queued' | 'in_progress' | 'completed';
    conclusion: string | null;
    startedAt?: string | null;
  }[];
  agentReview?: { sha: string; findings: number; at?: string; url?: string } | null; // at: when the review was submitted
  // each reviewer's latest APPROVED review: who and on which commit
  approvals?: { login: string; sha: string }[];
  // each reviewer's latest decisive review when it is CHANGES_REQUESTED: who, the review's node id (dedupe key), url and commit
  changesRequests?: { login: string; id: string; url?: string; sha: string }[];
  sentBackAt?: string | null;
  // `Source: <owner>/<repo>@<sha>` lines of a CI bump PR's body, oldest first; `prs` = the source PRs 'owner/repo#n' of that commit
  // (ghFetch fills it; absent = not looked up yet or the lookup failed).
  sources?: { repo: string; sha: string; prs?: string[] }[];
}

const SOURCE_LINE = /^Source: ([\w.-]+\/[\w.-]+)@([0-9a-f]{40})\s*$/gm;
export function parseSources(body: string | undefined): NonNullable<RawPr['sources']> {
  return [...(body ?? '').matchAll(SOURCE_LINE)].map((m) => ({ repo: m[1]!, sha: m[2]! }));
}

export type ReviewLabel = 'pending' | 'reviewing' | 'ready' | 'findings' | 'error';
const REVIEW_LABELS: ReviewLabel[] = ['pending', 'reviewing', 'ready', 'findings', 'error'];
export const SKIPPED_LABEL = 'automated-review/skipped';
export const REVIEW_LABEL_PREFIX = 'automated-review/';
export const ERROR_LABEL = `${REVIEW_LABEL_PREFIX}error`;

export interface PrOptions {
  githubUser: string;
  agentUser: string;
  requiredChecks?: string[];
  /** Repository owners whose PRs the automatic review always covers (default DEFAULT_AUTO_REVIEW_OWNERS); case-insensitive. */
  autoReviewOwners?: string[];
}

/** Owner rule 2026-12-25: in jewzaam-labs the automatic review always runs; for any other owner only a state label shows it does. */
export const DEFAULT_AUTO_REVIEW_OWNERS = ['jewzaam-labs'];

export interface Classified {
  state: PrState;
  tag: string;
  tone: PrCard['tone'];
  detail: string;
  blocking?: string;
  green?: boolean;
  // An approved PR whose review is still under way (label pending / reviewing): the board groups it by this, not by the approval.
  inFlight?: 'pending' | 'reviewing';
}

const REVIEW_CHECK = 'automated-review';
const RUNNING_CONTEXT = 'automated-review/running';
/** A pending running status older than this is a crashed review task's leftover, not a review. */
const RUNNING_MAX_MS = 2 * 3600_000;
/** A PR carrying this label is dismissed from the review lists (and skipped by the automatic review). State lives on GitHub. */
export const DISMISS_LABEL = 'review-dismissed';
/** The legacy label that opts a PR in to the automatic review (no longer set; still read). */
export const AUTO_LABEL = 'automated-review';
const PASSING = new Set(['success', 'neutral', 'skipped']);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const ago = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};
const ms = (iso: string | null | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? 0 : t;
};

function blockingReason(p: RawPr, o: PrOptions): string | undefined {
  const req = o.requiredChecks?.length ? o.requiredChecks : null;
  const checks = req ? p.checks.filter((c) => req.includes(c.name)) : p.checks;
  if (checks.some((c) => c.status === 'completed' && !PASSING.has((c.conclusion ?? '').toLowerCase())))
    return 'checks failing';
  if (p.mergeStateStatus === 'BEHIND') return 'behind base';
  if (p.mergeable === 'CONFLICTING' || p.mergeStateStatus === 'DIRTY') return 'conflict';
  if (checks.some((c) => c.status !== 'completed') || (req && req.some((n) => !p.checks.some((c) => c.name === n))))
    return 'checks pending';
  return undefined;
}

export const AGENT_LABEL_PREFIX = 'agent/';
const AGENT_STATES = ['working', 'done', 'question'] as const;
const agentLabels = (p: Pick<RawPr, 'labels'>) => (p.labels ?? []).filter((l) => l.startsWith(AGENT_LABEL_PREFIX));
// Several agent labels, or one unknown (`agent/foo`), are a conflict: they count as `working`.
const agentConflict = (p: Pick<RawPr, 'labels'>) => {
  const s = agentLabels(p);
  return s.length > 1 || (s.length === 1 && !AGENT_STATES.some((a) => AGENT_LABEL_PREFIX + a === s[0]));
};
/** The agent-state label of a PR; a conflict counts as `working`; undefined = none. */
export function agentState(p: Pick<RawPr, 'labels'>): (typeof AGENT_STATES)[number] | undefined {
  if (agentConflict(p)) return 'working';
  return AGENT_STATES.find((a) => agentLabels(p)[0] === AGENT_LABEL_PREFIX + a);
}

export function classifyPr(p: RawPr, now: number, o: PrOptions): Classified | null {
  const updated = ms(p.updatedAt);
  // The owner only follows PRs that ask for his review (owner rule 2026-12-17: agents always request it). A draft has dropped the
  // request, so a PR he was ever asked about still counts; one that never asked for him is in no list.
  const requested = p.reviewRequestedFrom.some((u) => same(u, o.githubUser));
  // His changes-requested review stands only until he is asked again: GitHub drops a request once he reviews, so a request that is there now
  // was made after that review (owner 2026-12-17: re-requested and resolved = Ready, setup-k3s#152).
  const changesByOwner = !requested && !!p.changesRequestedBy?.some((u) => same(u, o.githubUser));
  const known = requested || changesByOwner || !!p.everRequestedFrom?.some((u) => same(u, o.githubUser));
  const approvedByOwner = p.reviewDecision === 'APPROVED' && !!p.approvals?.some((a) => same(a.login, o.githubUser));
  const ownPr = !!p.author && same(p.author, o.githubUser); // his own PR needs no request: it is his to follow (owner 2026-12-31)
  if (!known && !approvedByOwner && !p.reviewSkipped && !ownPr) return null; // a skipped PR is the owner's whether or not he was asked
  // Dismissed (owner, 2026-12-17): kept in its own bucket so it can be restored from the board; nothing else is evaluated for it.
  if (p.labels?.includes(DISMISS_LABEL))
    return { state: 'dismissed', tag: 'dismissed', tone: '', detail: `updated ${ago(now - updated)}` };
  // The owner asked for changes: the authoring agent has work to do, whatever the PR's other state is.
  if (changesByOwner)
    return { state: 'editing', tag: 'changes requested', tone: 'y', detail: `updated ${ago(now - updated)}` };
  // Agent state labels (owner rule 2026-12-29): question = the owner must step in; working = the agent is changing it; done = finished,
  // the review bot reviews it even as a draft (falls through). Several agent labels count as working.
  const agent = agentState(p);
  if (agent === 'question')
    return { state: 'ready', tag: 'question', tone: 'r', detail: 'agent asks, see PR comments' };
  if (agent === 'working')
    return { state: 'editing', tag: 'agent working', tone: 'y', detail: `updated ${ago(now - updated)}` };
  // A draft is work in progress (owner rule 2026-12-10: draft = "I am working on it, changes are coming"): Editing until it is ready.
  if (p.isDraft && agent !== 'done')
    return { state: 'editing', tag: 'draft', tone: 'y', detail: `updated ${ago(now - updated)}` };

  // Only the owner's approval counts (another user's must not trigger a merge). Not tied to the head: the ruleset dismisses an approval on a
  // push that changes the diff and keeps it on a rebase, so GitHub's reviewDecision plus his non-dismissed approval is trusted
  // (owner 2026-12-24, setup-k3s#208).
  if (approvedByOwner) {
    const blocking = blockingReason(p, o);
    const req = o.requiredChecks?.length ? o.requiredChecks : null;
    const checks = req ? p.checks.filter((c) => req.includes(c.name)) : p.checks;
    const green =
      !blocking &&
      p.mergeStateStatus === 'CLEAN' &&
      checks.every((c) => c.status === 'completed' && PASSING.has((c.conclusion ?? '').toLowerCase()));
    const inFlight = p.reviewLabel === 'pending' || p.reviewLabel === 'reviewing' ? p.reviewLabel : undefined;
    return {
      state: 'approved',
      tag: blocking ?? 'ready to merge',
      tone: 'pu',
      detail: `updated ${ago(now - updated)}`,
      blocking,
      green,
      ...(inFlight ? { inFlight } : {}),
    };
  }

  // The automatic review covers every PR of an auto-review owner; any other PR only once it carries a state label (or the legacy label),
  // else it is for the owner to look at.
  const repoOwner = p.repo.split('/')[0] ?? '';
  const covered = (o.autoReviewOwners ?? DEFAULT_AUTO_REVIEW_OWNERS).some((x) => same(x, repoOwner));
  // Skipped (owner 2026-12-27): no automated review is needed, so the PR is the owner's to look at as soon as the label is there, requested or not (setup-k3s image bumps).
  if (p.reviewSkipped) {
    if (p.mergeable === 'CONFLICTING' || p.mergeStateStatus === 'DIRTY')
      return { state: 'editing', tag: 'conflict', tone: 'y', detail: `updated ${ago(now - updated)}` };
    return { state: 'ready', tag: AUTO_LABEL, tone: 'g', detail: `updated ${ago(now - updated)}` };
  }
  if (!(covered || p.labels?.includes(AUTO_LABEL) || p.reviewLabel))
    return requested
      ? { state: 'dismissed', tag: 'no auto review', tone: 'r', detail: `updated ${ago(now - updated)}` }
      : null;

  const rc = p.checks.find((c) => c.name === REVIEW_CHECK);
  const hasReview = p.agentReview?.sha === p.headSha;
  // A conflict needs the author whatever the review says: a stacked PR's base can move after its head was reviewed (owner 2026-12-20, skyfolio#86).
  if (hasReview && (p.mergeable === 'CONFLICTING' || p.mergeStateStatus === 'DIRTY'))
    return { state: 'editing', tag: 'conflict', tone: 'y', detail: `updated ${ago(now - updated)}` };
  // A failed status beats the old review only while it is newer than that review.
  const newer = (t: number) => !hasReview || t > ms(p.agentReview?.at);
  const runStart = ms(p.reviewRunningSince);
  // A pending status beside a review at this head is a leftover
  if (runStart && !hasReview && now - runStart < RUNNING_MAX_MS)
    return { state: 'reviewing', tag: 'reviewing', tone: 'b', detail: `in review ${ago(now - runStart)}` };
  if (rc?.status === 'in_progress') {
    const started = ms(rc.startedAt) || ms(p.pushedAt) || updated;
    return { state: 'reviewing', tag: 'reviewing', tone: 'b', detail: `in review ${ago(now - started)}` };
  }
  const failedAt = ms(p.reviewFailed?.at);
  if (p.reviewFailed && newer(failedAt))
    return {
      state: 'pending',
      tag: 'review failed',
      tone: 'r',
      detail: `${p.reviewFailed.why}${failedAt ? `, ${ago(now - failedAt)} ago` : ''}`,
    };
  // The orchestrator's labels (per PR, not per head): a review at this head outranks them, so only labels that speak for a head without
  // a review count here. ready / findings / pending without a review at the head are stale after a push: the legacy "queued" below applies.
  if (!hasReview && p.reviewLabel === 'error')
    return {
      state: 'editing',
      tag: 'review error',
      tone: 'r',
      detail: `remove the ${ERROR_LABEL} label to retry, or push`,
    };
  if (!hasReview && p.reviewLabel === 'reviewing')
    return { state: 'reviewing', tag: 'reviewing', tone: 'b', detail: `in review ${ago(now - updated)}` };
  if (rc?.status === 'queued' || !hasReview) {
    const conflict = p.mergeable === 'CONFLICTING' || p.mergeStateStatus === 'DIRTY';
    return conflict
      ? { state: 'pending', tag: 'conflict, skipped', tone: 'y', detail: `updated ${ago(now - updated)}` }
      : { state: 'pending', tag: 'queued', tone: 'b', detail: `updated ${ago(now - updated)}` };
  }
  const findings = p.agentReview?.findings ?? 0;
  if (findings > 0) {
    const sent = ms(p.sentBackAt);
    return {
      state: 'editing',
      tag: `${findings} important/critical`,
      tone: 'y',
      detail: sent ? `sent back ${ago(now - sent)} ago` : `updated ${ago(now - updated)}`,
    };
  }
  // Clean review of a draft: the review bot marks it ready next, so it is not the owner's yet (a draft has dropped his request).
  if (p.isDraft) return { state: 'pending', tag: 'marking ready', tone: 'b', detail: `updated ${ago(now - updated)}` };
  // Clean review of the current head, and the owner's review is requested: it needs the user.
  if (!requested && !ownPr) return null;
  return { state: 'ready', tag: AUTO_LABEL, tone: 'g', detail: `updated ${ago(now - updated)}` };
}

const ORDER: PrState[] = ['ready', 'pending', 'reviewing', 'editing', 'approved', 'dismissed'];

/** The least time between two real polls (manual refreshes beyond it get the current state back); GitHub's GraphQL budget is shared and a poll costs ~21 points. */
export const MIN_POLL_GAP_MS = 5000;

export interface RefreshResult {
  /** True when no new poll was started: one was already running or the last one began less than MIN_POLL_GAP_MS ago. */
  throttled: boolean;
  updatedAt: number | null;
  error: string | null;
}

/** The poll interval backs off exponentially while polls fail (interval * 2^failures), up to this. */
export const MAX_BACKOFF_MS = 10 * 60_000;
/** A repeated failure is logged at most this often (the first one and the recovery always are). */
const FAIL_LOG_GAP_MS = 60_000;
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

export class PrFeed {
  lastError: string | null = null;
  /** The last poll hit the page bound: the list is incomplete (not a failure). */
  incomplete = false;
  /** Consecutive failed polls (a poll that got only part of the data counts); 0 = the last poll was complete. */
  failures = 0;
  /** When the current run of failures began (ms); null while fine. */
  failingSince: number | null = null;
  /** The earliest the timer polls again while failing (backoff, or GitHub's retry-after); null while fine. */
  nextTryAt: number | null = null;
  private lastFailLog = 0;
  /** When the last poll that succeeded finished (ms); null before the first one. A failed poll leaves the old list and this time as they were. */
  updatedAt: number | null = null;
  private lastStart = 0;
  private running: Promise<void> | null = null;
  private refreshing: Promise<RefreshResult> | null = null;
  private o: PrOptions & {
    /** The result may carry `errors` (parts that failed, the rest is real data) and `retryAfterMs` (rate limit): see PrFetchResult. */
    fetch: () => Promise<RawPr[]>;
    pollIntervalMs?: number;
    now?: () => number;
    onChange?: () => void;
    /** A PR that left the open list and GitHub reports as merged (once per PR; remembered in `announced`). */
    onMerged?: (p: { repo: string; number: number; url: string; title: string }) => void;
    /** The lookup for a vanished PR: true = merged, 'closed' = closed without merging, false = anything else (still open: the list was only incomplete). */
    isMerged?: (p: { repo: string; number: number; url: string }) => Promise<boolean | 'closed'>;
    /** A PR that left the open list and GitHub reports as CLOSED, not merged (once per PR; remembered in `announced`). */
    onClosed?: (p: { repo: string; number: number; url: string; title: string }) => void;
    announced?: string[];
    /** Every poll's PRs (bump PRs carry `sources`). */
    onPrs?: (prs: RawPr[]) => void;
    log?: Pick<Logger, 'info' | 'warn'>;
    /** The last good card list is kept here (a file in the state dir) and served, marked stale, until the first poll of this run succeeds. */
    cardsFile?: string;
  };
  /** When the persisted cards were last refreshed (ms); null = never. Not `updatedAt`: that stays null until a poll of this run succeeded. */
  asOf: number | null = null;
  private lastCounts = '';
  private lastStats: PrFetchResult['stats'];
  private list: PrCard[] = [];
  private findingsList: { key: string; url: string; sha: string; mine: boolean; review?: string }[] = [];
  private healthList: HealthNotice[] = [];
  private errorsList: { key: string; url: string; sha: string; mine: boolean; why?: string }[] = [];
  private seen: Set<string>;
  private conflictLogged = new Set<string>();
  private agentConflictLogged = new Set<string>();
  private open = new Map<string, { repo: string; number: number; url: string; title: string }>();

  constructor(o: PrFeed['o']) {
    this.o = o;
    this.seen = new Set(o.announced ?? []);
    const f = o.cardsFile ? readJson<{ asOf?: number; cards?: PrCard[] }>(o.cardsFile) : undefined;
    if (f && Array.isArray(f.cards)) {
      this.list = f.cards.filter((c) => c && typeof c.key === 'string').map((c) => ({ ...c, stale: true }));
      this.asOf = typeof f.asOf === 'number' ? f.asOf : null;
    }
  }

  /** `scheduled`: the timer's poll, which waits out the failure backoff; any other caller (an action, a refresh) polls now. */
  poll(scheduled = false): Promise<void> {
    if (scheduled && this.nextTryAt !== null && (this.o.now ?? Date.now)() < this.nextTryAt)
      return this.running ?? Promise.resolve();
    this.lastStart = (this.o.now ?? Date.now)();
    const p = this.pollOnce().finally(() => {
      if (this.running === p) this.running = null;
    });
    this.running = p;
    return p;
  }

  /**
   * The manual refresh: one real poll for any number of concurrent callers, none within MIN_POLL_GAP_MS of the last one.
   * A caller that arrives while a poll runs (the timer's too) waits for it and gets throttled: true.
   */
  refresh(): Promise<RefreshResult> {
    if (this.refreshing) return this.refreshing;
    const p = (async (): Promise<RefreshResult> => {
      const gap = (this.o.now ?? Date.now)() - this.lastStart;
      let throttled = true;
      if (this.running) await this.running;
      else if (gap >= MIN_POLL_GAP_MS) {
        throttled = false;
        await this.poll();
      }
      return { throttled, updatedAt: this.updatedAt, error: this.lastError };
    })().finally(() => {
      this.refreshing = null;
    });
    this.refreshing = p;
    return p;
  }

  private async pollOnce(): Promise<void> {
    const before = JSON.stringify([this.list, this.lastError, this.failures, this.nextTryAt]);
    const t0 = (this.o.now ?? Date.now)();
    try {
      const prs = await this.o.fetch();
      try {
        this.o.onPrs?.(prs);
      } catch (e) {
        this.o.log?.warn('pr feed', { detail: `onPrs failed: ${String((e as Error)?.message ?? e)}` });
      }
      const now = (this.o.now ?? Date.now)();
      const cards: PrCard[] = [];
      const conflicting = new Set<string>();
      const agentConflicting = new Set<string>();
      const findings: PrFeed['findingsList'] = [];
      const errors: PrFeed['errorsList'] = [];
      const health: HealthNotice[] = [];
      for (const p of prs) {
        // the label is per PR, not per head: after a push it is stale until a review of the new head exists (same signal as classifyPr's hasReview)
        if (
          p.reviewLabel === 'findings' &&
          !p.labels?.includes(DISMISS_LABEL) &&
          p.headSha &&
          prUrl(p) &&
          p.agentReview?.sha === p.headSha
        )
          findings.push({
            key: `${p.repo}#${p.number}`,
            url: prUrl(p),
            sha: p.headSha,
            mine: same(p.author, this.o.agentUser),
            ...(reviewLink(p.agentReview.url) ? { review: p.agentReview.url } : {}),
          });
        // the label is per PR: it speaks for this head only with the head-bound error status too (else it is stale after a push);
        // a review at the head outranks both
        if (
          p.reviewLabel === 'error' &&
          p.reviewErrorAtHead &&
          !p.labels?.includes(DISMISS_LABEL) &&
          p.headSha &&
          prUrl(p) &&
          p.agentReview?.sha !== p.headSha
        ) {
          const why = (p.reviewErrorWhy ?? p.reviewFailed?.why)?.replace(/\s+/g, ' ').trim();
          errors.push({
            key: `${p.repo}#${p.number}`,
            url: prUrl(p),
            sha: p.headSha,
            mine: same(p.author, this.o.agentUser),
            ...(why ? { why: why.length > 140 ? `${why.slice(0, 139)}…` : why } : {}),
          });
        }
        if (p.reviewLabelConflict) {
          const k = `${p.repo}#${p.number}`;
          conflicting.add(k);
          if (!this.conflictLogged.has(k))
            this.o.log?.warn('pr feed', {
              detail: `${k} has several automated-review/ state labels: ignored, legacy signals used`,
            });
        }
        if (agentConflict(p)) {
          const k = `${p.repo}#${p.number}`;
          agentConflicting.add(k);
          if (!this.agentConflictLogged.has(k))
            this.o.log?.warn('pr feed', { detail: `${k} has several agent/ state labels: treated as agent/working` });
        }
        const c = classifyPr(p, now, this.o);
        health.push(...healthNotices(p, now, this.o, !!c));
        if (!c) continue;
        cards.push({
          key: `${p.repo}#${p.number}`,
          url: p.url,
          repo: p.repo,
          number: p.number,
          title: p.title,
          state: c.state,
          tag: c.tag,
          tone: c.tone,
          detail: c.detail,
          ...(p.queued ? { queued: true } : {}),
          ...(c.inFlight ? { inFlight: c.inFlight } : {}),
          updatedAt: ms(p.updatedAt),
        });
      }
      this.agentConflictLogged = agentConflicting;
      this.conflictLogged = conflicting; // logged once per PR while it stays conflicting
      await this.detectMerged(prs);
      // A partial poll never shrinks the list: a part that failed keeps its previous cards (marked stale), and so does a PR whose detail is not read yet.
      const part = prs as PrFetchResult;
      this.lastStats = part.stats;
      // present = in the fresh data: if the classifier dropped it, that is real and is not undone
      const present = new Set(prs.map((p) => `${p.repo}#${p.number}`));
      const have = new Set(cards.map((c) => c.key));
      const missing = new Set(part.missing ?? []);
      for (const c of this.list)
        if (!have.has(c.key) && (missing.has(c.key) || (part.errors?.length && !present.has(c.key))))
          cards.push({ ...c, stale: true });
      cards.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.updatedAt - a.updatedAt);
      this.list = cards;
      this.findingsList = findings;
      this.errorsList = errors;
      this.healthList = health;
      const truncated = !!(prs as PrFetchResult).truncated;
      if (truncated && !this.incomplete)
        this.o.log?.warn('pr feed', { detail: `search hit the ${MAX_PAGES}-page bound: the PR list is incomplete` });
      this.incomplete = truncated;
      if (part.errors?.length) this.failed(part.errors.join('; '), part.retryAfterMs);
      else {
        this.updatedAt = this.asOf = (this.o.now ?? Date.now)();
        if (this.o.cardsFile && !missing.size)
          try {
            writeJsonAtomic(this.o.cardsFile, { asOf: this.asOf, cards: this.list });
          } catch (e) {
            this.o.log?.warn('pr feed', {
              detail: `could not save the PR cards: ${String((e as Error)?.message ?? e)}`,
            });
          }
        this.logPoll(t0);
        if (this.failures) this.o.log?.info('pr feed', { detail: `recovered after ${this.failures} failed poll(s)` });
        this.lastError = null;
        this.failures = 0;
        this.failingSince = this.nextTryAt = null;
      }
    } catch (e) {
      this.failed(String((e as Error).message ?? e), (e as { retryAfterMs?: number }).retryAfterMs);
    }
    if (JSON.stringify([this.list, this.lastError, this.failures, this.nextTryAt]) !== before) this.o.onChange?.();
  }

  /** One INFO line per poll when the counts changed (per kind, per state); a failed poll is warned about in `failed` and in ghFetch (what failed, what was kept). */
  private logPoll(t0: number): void {
    if (!this.lastStats) return; // a fetch without stats (not ghFetch) has no kinds to report
    const st = new Map<string, number>();
    for (const c of this.list) st.set(c.state, (st.get(c.state) ?? 0) + 1);
    const k = this.lastStats?.kinds;
    const counts = `${this.list.length} cards (${[...st].map(([s, n]) => `${s} ${n}`).join(', ') || 'none'}); searched ${
      k
        ? Object.entries(k)
            .map(([s, n]) => `${s} ${n}`)
            .join(', ')
        : 'n/a'
    }`;
    if (counts === this.lastCounts) return;
    this.lastCounts = counts;
    this.o.log?.info('pr feed', {
      detail: `poll: ${counts}; ${this.lastStats?.pages ?? 0} page(s), ${(this.o.now ?? Date.now)() - t0} ms`,
    });
  }

  private failed(why: string, retryAfterMs?: number): void {
    const now = (this.o.now ?? Date.now)();
    const msg = why.slice(0, 300);
    this.failures++;
    this.failingSince ??= now;
    this.lastError = msg;
    const backoff = Math.min(MAX_BACKOFF_MS, (this.o.pollIntervalMs ?? 60_000) * 2 ** this.failures);
    this.nextTryAt = now + Math.max(backoff, retryAfterMs ?? 0);
    if (this.failures === 1 || now - this.lastFailLog >= FAIL_LOG_GAP_MS) {
      this.lastFailLog = now;
      this.o.log?.warn('pr feed', {
        detail: `failed ${this.failures}x in a row since ${clock(this.failingSince)}: ${msg}; next try ${clock(this.nextTryAt)}`,
      });
    }
  }

  // A PR that was open on the last poll and is gone now: ask GitHub whether it was merged (not just closed; a search failure keeps the cached list, so a partial list never makes a PR look gone).
  // Remembered before the callback runs, so a throwing consumer cannot make it fire twice. A restart forgets what was open: a merge
  // during the downtime is not announced.
  private async detectMerged(prs: RawPr[]): Promise<void> {
    const now = new Map(
      prs.map((p) => [`${p.repo}#${p.number}`, { repo: p.repo, number: p.number, url: p.url, title: p.title }]),
    );
    const gone = [...this.open].filter(([k]) => !now.has(k));
    this.open = now;
    for (const [k, p] of gone) {
      if (this.seen.has(`merged:${k}`) || this.seen.has(`closed:${k}`) || !this.o.isMerged) continue;
      let end: boolean | 'closed' = false;
      try {
        end = await this.o.isMerged(p);
      } catch (e) {
        this.o.log?.warn('pr feed', { detail: `merge check failed for ${k}: ${String((e as Error)?.message ?? e)}` });
      }
      const cb = end === true ? this.o.onMerged : end === 'closed' ? this.o.onClosed : undefined;
      if (!cb) continue;
      this.seen.add(`${end === true ? 'merged' : 'closed'}:${k}`);
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);
      try {
        cb(p);
      } catch (e) {
        this.o.log?.warn('pr feed', { detail: `merged/closed callback failed: ${String((e as Error)?.stack ?? e)}` });
      }
    }
  }

  cards(): PrCard[] {
    return this.list;
  }

  /** PRs carrying `automated-review/findings` at their current head (not dismissed), as of the last poll. */
  findings(): { key: string; url: string; sha: string; mine: boolean; review?: string }[] {
    return this.findingsList;
  }

  /** PRs with the `automated-review/error` label and error status at their current head, no review there (not dismissed), as of the last poll; `why` is the failure reason when known. */
  errors(): { key: string; url: string; sha: string; mine: boolean; why?: string }[] {
    return this.errorsList;
  }

  /** Notices for the authoring agent (conflict, behind, CI, draft left alone, changes requested), as of the last poll; dismissed PRs have none. */
  health(): HealthNotice[] {
    return this.healthList;
  }

  announced(): string[] {
    return [...this.seen];
  }
}

// ---------- GitHub (GraphQL; field names checked against GitHub's public schema, octokit/graphql-schema) ----------
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*$/; // the logins are pasted into the query text

// Tier 1 (every poll): what the classifier needs and that changes without the PR's updatedAt moving (checks, labels, requests).
// mergeable / mergeStateStatus are the slow fields (GitHub computes them on demand: ~3 s of a 20-PR page, measured), so they are asked apart (MERGE_FIELDS).
// The reviews, threads and timeline (bodies, the expensive part) are tier 2, fetched per PR only when its head or updatedAt moved (DETAIL).
const LIST_FIELDS = `id number url title isDraft labels(first: 20) { nodes { name } } headRefOid baseRefName updatedAt reviewDecision mergeQueueEntry { id } autoMergeRequest { enabledAt }
  author { login } repository { nameWithOwner }
  reviewRequests(first: 10) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { contexts(first: 50) { nodes {
    __typename ... on CheckRun { name status conclusion startedAt } ... on StatusContext { context state createdAt description } } } } } } }`;
const MERGE_FIELDS = `id mergeable mergeStateStatus baseRefOid`;
const DETAIL_FIELDS = `id body
  timelineItems(last: 30, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent { requestedReviewer { ... on User { login } } } } }
  reviews(last: 30) { nodes { id url body submittedAt state author { login } commit { oid } } }
  reviewThreads(last: 30) { nodes { isResolved comments(first: 1) { nodes { body } } } }`;

interface GqlPr {
  id?: string;
  number: number;
  url: string;
  title: string;
  body?: string;
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
  updatedAt: string;
  mergeable: RawPr['mergeable'];
  mergeStateStatus: string;
  baseRefOid?: string;
  mergeQueue?: boolean;
  reviewDecision: string | null;
  mergeQueueEntry?: { id: string } | null;
  autoMergeRequest?: { enabledAt: string | null } | null;
  labels?: { nodes: ({ name: string } | null)[] };
  author: { login: string } | null;
  repository: { nameWithOwner: string };
  reviewRequests: { nodes: ({ requestedReviewer: { login?: string; slug?: string } | null } | null)[] };
  timelineItems?: { nodes: ({ requestedReviewer?: { login?: string } | null } | null)[] };
  commits: {
    nodes: ({
      commit: { committedDate: string; statusCheckRollup: { contexts: { nodes: (GqlContext | null)[] } } | null };
    } | null)[];
  };
  reviews?: {
    nodes: ({
      id?: string;
      url?: string;
      body: string;
      submittedAt: string | null;
      state?: string;
      author?: { login: string } | null;
      commit: { oid: string } | null;
    } | null)[];
  };
  reviewThreads?: { nodes: ({ isResolved: boolean; comments: { nodes: ({ body: string } | null)[] } } | null)[] };
}
type GqlContext =
  | { __typename: 'CheckRun'; name: string; status: string; conclusion: string | null; startedAt: string | null }
  | { __typename: 'StatusContext'; context: string; state: string; createdAt?: string; description?: string | null };

const MARKER = /^(Automated review on behalf of|Review generated with) /;
const FINDING = /^#### [CI][0-9]+:/m;

const toStatus = (s: string): 'queued' | 'in_progress' | 'completed' =>
  s === 'COMPLETED' ? 'completed' : s === 'IN_PROGRESS' ? 'in_progress' : 'queued';

export function toRawPr(g: GqlPr): RawPr {
  const commit = g.commits.nodes[0]?.commit;
  const checks: RawPr['checks'] = [];
  let runningSince: string | undefined;
  let failed: RawPr['reviewFailed'];
  let errorWhy: string | undefined;
  let errorAtHead = false;
  for (const c of commit?.statusCheckRollup?.contexts.nodes ?? []) {
    if (!c) continue;
    if (c.__typename === 'CheckRun')
      checks.push({
        name: c.name,
        status: toStatus(c.status),
        conclusion: c.conclusion?.toLowerCase() ?? null,
        startedAt: c.startedAt,
      });
    else if (c.__typename === 'StatusContext' && c.context === RUNNING_CONTEXT) {
      if (c.state === 'PENDING') runningSince = c.createdAt;
      else if (c.state === 'ERROR' || c.state === 'FAILURE')
        failed = { why: c.description || 'review failed', at: c.createdAt ?? '' };
    } else if (c.__typename === 'StatusContext') {
      if (c.context === 'automated-review/error' && (c.state === 'ERROR' || c.state === 'FAILURE')) {
        errorAtHead = true;
        errorWhy = c.description || undefined;
      }
      checks.push({
        name: c.context,
        status: c.state === 'PENDING' || c.state === 'EXPECTED' ? 'in_progress' : 'completed',
        conclusion:
          c.state === 'SUCCESS' ? 'success' : c.state === 'PENDING' || c.state === 'EXPECTED' ? null : 'failure',
      });
    }
  }
  // Latest automated review; its findings are the "#### C0:"/"#### I1:" headers in the body plus open threads that start with one.
  const reviews = g.reviews?.nodes ?? [];
  const marked = reviews.filter((r): r is NonNullable<typeof r> => !!r && MARKER.test(r.body) && !!r.commit);
  marked.sort((a, b) => Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? '') || 0);
  const last = marked.at(-1);
  let agentReview: RawPr['agentReview'] = null;
  if (last?.commit) {
    const inBody = last.body.split('\n').filter((l) => /^#### [CI][0-9]+:/.test(l)).length;
    const open = (g.reviewThreads?.nodes ?? []).filter(
      (t) => t && !t.isResolved && FINDING.test(t.comments.nodes[0]?.body ?? ''),
    ).length;
    agentReview = {
      sha: last.commit.oid,
      findings: inBody + open,
      at: last.submittedAt ?? undefined,
      ...(last.url ? { url: last.url } : {}),
    };
  }
  // Latest decisive review per author (comments do not change a verdict); keep the approving ones.
  const latest = new Map<string, NonNullable<(typeof reviews)[number]>>();
  const byTime = reviews
    .filter(
      (r): r is NonNullable<typeof r> =>
        !!r?.author && (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED' || r.state === 'DISMISSED'),
    )
    .sort((a, b) => Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? '') || 0);
  for (const r of byTime) latest.set(r.author!.login.toLowerCase(), r);
  const changesRequestedBy = [...latest.values()].flatMap((r) =>
    r.state === 'CHANGES_REQUESTED' ? [r.author!.login] : [],
  );
  const changesRequests = [...latest.values()].flatMap((r) =>
    r.state === 'CHANGES_REQUESTED' && r.id && r.commit
      ? [{ login: r.author!.login, id: r.id, ...(r.url ? { url: r.url } : {}), sha: r.commit.oid }]
      : [],
  );
  const approvals = [...latest.values()].flatMap((r) =>
    r.state === 'APPROVED' && r.commit ? [{ login: r.author!.login, sha: r.commit.oid }] : [],
  );
  const sources = parseSources(g.body);
  const labels = (g.labels?.nodes ?? []).flatMap((n) => (n ? [n.name] : []));
  const stateLabels = REVIEW_LABELS.filter((l) => labels.includes(REVIEW_LABEL_PREFIX + l));
  // skipped alone, or with `ready`, is skipped; with any other state label it is the several-labels case
  const skipped = labels.includes(SKIPPED_LABEL);
  const effSkipped = skipped && stateLabels.every((l) => l === 'ready');
  const conflict = skipped ? !effSkipped : stateLabels.length > 1;
  return {
    repo: g.repository.nameWithOwner,
    number: g.number,
    url: g.url,
    title: g.title,
    author: g.author?.login ?? '',
    isDraft: g.isDraft,
    headSha: g.headRefOid,
    updatedAt: g.updatedAt,
    pushedAt: commit?.committedDate, // shortcut: the commit date stands in for the push time (Commit.pushedDate was removed); upgrade with a pushed event
    baseRef: g.baseRefName,
    ...(g.baseRefOid ? { baseOid: g.baseRefOid } : {}),
    ...(g.mergeQueue !== undefined ? { mergeQueue: g.mergeQueue } : {}),
    mergeable: g.mergeable,
    mergeStateStatus: g.mergeStateStatus,
    reviewDecision: g.reviewDecision,
    queued: !!(g.mergeQueueEntry || g.autoMergeRequest),
    ...(runningSince ? { reviewRunningSince: runningSince } : {}),
    ...(failed ? { reviewFailed: failed } : {}),
    ...(errorAtHead ? { reviewErrorAtHead: true } : {}),
    ...(errorWhy ? { reviewErrorWhy: errorWhy } : {}),
    labels,
    ...(!skipped && stateLabels.length === 1 ? { reviewLabel: stateLabels[0] } : {}),
    ...(conflict ? { reviewLabelConflict: true } : {}),
    ...(effSkipped ? { reviewSkipped: true } : {}),
    changesRequestedBy,
    changesRequests,
    everRequestedFrom: (g.timelineItems?.nodes ?? []).flatMap((n) =>
      n?.requestedReviewer?.login ? [n.requestedReviewer.login] : [],
    ),
    reviewRequestedFrom: g.reviewRequests.nodes.flatMap((n) => {
      const r = n?.requestedReviewer;
      return r?.login ? [r.login] : r?.slug ? [r.slug] : [];
    }),
    checks,
    agentReview,
    approvals,
    ...(sources.length ? { sources } : {}),
  };
}

// Open PRs that request githubUser's review or are authored by agentUser or githubUser, in the configured owners (docs/operations.md, "PR feed").
// Cost model: GitHub 502s on heavy queries and the GraphQL budget (5000 points/h) is shared, so a poll is several SMALL requests, in sequence:
//   tier 1: one search per kind (review-requested, authored), sorted updated-desc, PAGE PRs a page, pages followed until hasNextPage is false
//           (safety bound MAX_PAGES: past it the list is flagged `truncated`, never cut silently), cheap fields only;
//   tier 2: reviews / threads / timeline of the PRs whose head or updatedAt moved (or whose detail is older than DETAIL_TTL_MS), DETAIL_BATCH per
//           request, at most MAX_DETAIL_REQUESTS per poll (the rest is picked up by the next poll, newest first, so a cold start with many PRs converges
//           over a few polls);
// Every request is retried on a transient failure; progress is kept in the cache, so a failed part leaves the rest of the poll intact.
export const PAGE = 20; // GitHub allows 100; 20 keeps a page light: LIST_FIELDS at 50 got 502/504 intermittently (58 open PRs, polls of 19-74 s)
export const MAX_PAGES = 50; // runaway bound: 1000 PRs per kind (PAGE x MAX_PAGES)
const DETAIL_BATCH = 4;
const MAX_DETAIL_REQUESTS = 6;
const MERGE_BATCH = 20;
const MERGE_TTL_MS = 2 * 60_000; // the base can move without the PR changing: merge state is re-read this often at the latest
const DETAIL_TTL_MS = 15 * 60_000; // resolving a thread need not move updatedAt: a PR's detail is re-read this often at the latest
const MAX_SOURCE_LOOKUPS = 6; // REST calls per poll for bump PRs' Source commits (the rest waits for the next poll)
const MERGE_QUEUE_TTL_MS = 6 * 3600_000; // fail closed: an unknown answer is treated as 'has a queue'
const MERGE_QUEUE_UNKNOWN_TTL_MS = 10 * 60_000; // a failed lookup is not repeated on every poll
const RETRY_DELAYS_MS = [1000, 3000]; // jittered +-25%
const REQUEST_TIMEOUT_MS = 30_000;
const NODE_ID = /^[A-Za-z0-9_=-]+$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The one trust rule for `Source:` lines: only a PR by a listed author (case-insensitive, none listed = off), and only repos of a covered owner. Used before the lookups and when assigning. */
export function trustedSources(
  p: RawPr,
  bumpAuthors: string[] = [],
  owners: string[] = [],
): NonNullable<RawPr['sources']> {
  if (!p.author || !bumpAuthors.some((a) => same(a, p.author))) return [];
  return (p.sources ?? []).filter((s) => owners.some((x) => same(x, s.repo.split('/')[0]!)));
}

/** A failed GitHub request: transient ones are retried, a rate limit carries how long to stay away. */
export class GhError extends Error {
  readonly transient: boolean;
  readonly retryAfterMs?: number;
  constructor(message: string, transient = false, retryAfterMs?: number) {
    super(message);
    this.transient = transient;
    this.retryAfterMs = retryAfterMs;
  }
}

type Detail = Pick<GqlPr, 'body' | 'timelineItems' | 'reviews' | 'reviewThreads'>;
/** What survives between polls. One per feed (makePrFeed makes it); a ghFetch without one starts cold every time. */
export interface PrFetchCache {
  searches: Map<string, GqlPr[]>;
  /** Per kind: the stored search list hit MAX_PAGES (stays with the list when a later search of that kind fails). */
  truncated: Map<string, boolean>;
  details: Map<string, { head: string; updatedAt: string; at: number; d: Detail }>;
  merge: Map<
    string,
    {
      head: string;
      updatedAt: string;
      at: number;
      mergeable: RawPr['mergeable'];
      mergeStateStatus: string;
      baseOid?: string;
    }
  >;
  mergeQueues: Map<string, { at: number; has?: boolean }>; // 'owner/repo base'; no `has` = the lookup failed (unknown)
  /** 'owner/repo@sha' -> the PRs ('owner/repo#n') that contain the commit; an empty answer is looked up again after DETAIL_TTL_MS. */
  sourcePrs: Map<string, { at: number; prs: string[] }>;
}
export const newPrCache = (): PrFetchCache => ({
  searches: new Map(),
  truncated: new Map(),
  details: new Map(),
  merge: new Map(),
  mergeQueues: new Map(),
  sourcePrs: new Map(),
});
/** The PRs of one poll; `errors` lists the parts that failed (the PRs are then the last good data for those parts), `retryAfterMs` a rate limit. */
export type PrFetchResult = RawPr[] & {
  errors?: string[];
  retryAfterMs?: number;
  backlog?: boolean;
  truncated?: boolean;
  /** Open PRs whose detail was never read (not in the list yet): the feed keeps their previous cards. */
  missing?: string[];
  /** Per search kind: PRs listed; pages fetched this poll; kinds whose list was only partly refreshed (the previous entries were kept). */
  stats?: { kinds: Record<string, number>; pages: number; kept: string[] };
};
// `backlog`: more PRs changed than one poll reads; not a failure, the next regular poll continues.
// `truncated`: a search hit MAX_PAGES, the list is incomplete; not a failure either, the feed logs it and `!prs` says so.

interface GhOpts {
  run?: Run;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}
const TRANSIENT =
  /HTTP (50[234])|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EOF|socket hang up|connection reset|timed out|unexpected end/i;

async function ghOnce(query: string, o: GhOpts): Promise<Record<string, any>> {
  const r = await (o.run ?? realRun)('gh', ['api', 'graphql', '-i', '-f', `query=${query}`], {
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (r.timedOut) throw new GhError('gh timed out', true);
  // -i prints the response headers first, then the body; an older gh or a stub may print the body only.
  const m = /^HTTP\/[\d.]+ (\d{3})[^\n]*\r?\n([\s\S]*?)\r?\n\r?\n/.exec(r.stdout);
  const status = m ? Number(m[1]) : 0;
  const head = m?.[2] ?? '';
  const body = m ? r.stdout.slice(m[0].length) : r.stdout;
  const header = (n: string) => new RegExp(`^${n}:\\s*(.+)$`, 'im').exec(head)?.[1]?.trim();
  const retry = header('retry-after');
  const reset = header('x-ratelimit-reset');
  const limited = (): GhError => {
    const wait = retry ? Number(retry) * 1000 : reset ? Number(reset) * 1000 - (o.now ?? Date.now)() : 60_000;
    return new GhError('GitHub rate limit', false, Math.min(Math.max(wait, 1000) || 60_000, 3600_000));
  };
  if (r.code !== 0) {
    const line = r.stderr.trim().split('\n')[0]?.slice(0, 200) || (m ? `HTTP ${status}` : `exit ${r.code}`);
    if (
      status === 429 ||
      (status === 403 && (retry || header('x-ratelimit-remaining') === '0' || /rate limit/i.test(body + line)))
    )
      throw limited();
    throw new GhError(`gh failed: ${line}`, TRANSIENT.test(line) || (status >= 502 && status <= 504));
  }
  let json: { data?: Record<string, any> | null; errors?: { type?: string; message?: string }[] };
  try {
    json = JSON.parse(body);
  } catch {
    throw new GhError('gh returned unreadable JSON', true); // truncated or empty body: a dropped connection, usually gone on a retry
  }
  if (json.errors?.some((e) => e.type === 'RATE_LIMITED' || /rate limit/i.test(e.message ?? ''))) throw limited();
  if (!json.data) throw new GhError('gh returned no data', true);
  return json.data;
}

/** One GraphQL request, retried twice (1 s, 3 s, jittered) on a transient failure. A rate limit is not retried. */
export async function ghGraphql(query: string, o: GhOpts = {}): Promise<Record<string, any>> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ghOnce(query, o);
    } catch (e) {
      const d = RETRY_DELAYS_MS[attempt];
      if (!(e instanceof GhError) || !e.transient || d === undefined) throw e;
      const wait = d * (0.75 + 0.5 * (o.random ?? Math.random)());
      await (o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(wait);
    }
  }
}

export async function ghFetch(
  o: {
    githubUser: string;
    agentUser: string;
    owners?: string[];
    autoReviewOwners?: string[];
    bumpAuthors?: string[];
    bumpSourceOwners?: string[];
    cache?: PrFetchCache;
    log?: Pick<Logger, 'warn'>;
  } & GhOpts,
): Promise<PrFetchResult> {
  const owners = o.owners ?? [o.githubUser, o.agentUser];
  for (const l of [o.githubUser, o.agentUser, ...owners])
    if (!LOGIN.test(l)) throw new Error('invalid login in configuration');
  const cache = o.cache ?? newPrCache();
  const now = (o.now ?? Date.now)();
  const autoOwners = o.autoReviewOwners ?? DEFAULT_AUTO_REVIEW_OWNERS;
  if (autoOwners.some((l) => !LOGIN.test(l))) throw new Error('invalid login in configuration');
  const scope = (l: string[]) => l.map((owner) => `user:${owner}`).join(' ');
  const users = scope(owners);
  const errors: string[] = [];
  let retryAfterMs: number | undefined;
  const fail = (what: string, e: unknown): void => {
    errors.push(`${what}: ${String((e as Error)?.message ?? e)}`);
    if (e instanceof GhError && e.retryAfterMs) retryAfterMs = Math.max(retryAfterMs ?? 0, e.retryAfterMs);
  };

  // tier 1: the two searches, one after the other
  // skipped: open PRs labelled automated-review/skipped in the covered owners are the owner's even with no review request (they are in Ready until merged)
  const kinds: [string, string, string][] = [
    ['review-requested', `review-requested:${o.githubUser}`, users],
    ['authored', `author:${o.agentUser}`, users],
    // the owner's own PRs (no review request possible on them); one more search because GitHub's search has no OR for author:
    ...(same(o.githubUser, o.agentUser)
      ? []
      : [['owner-authored', `author:${o.githubUser}`, users] as [string, string, string]]),
    // no covered owner = no skipped search (an empty scope would search all of GitHub)
    ...(autoOwners.length
      ? [['skipped', `label:\\"${SKIPPED_LABEL}\\"`, scope(autoOwners)] as [string, string, string]]
      : []),
  ];
  let failedSearches = 0;
  let pages = 0;
  const kept: string[] = [];
  const gid = (g: GqlPr) => g.id ?? `${g.repository.nameWithOwner}#${g.number}`;
  for (const [kind, q, who] of kinds) {
    const found: GqlPr[] = [];
    let hitBound = false;
    let page = 0;
    try {
      let after = '';
      for (; ; page++) {
        const data = await ghGraphql(
          `query { s: search(query: "is:pr is:open archived:false ${who} ${q} sort:updated-desc", type: ISSUE, first: ${PAGE}${after}) { pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${LIST_FIELDS} } } } }`,
          o,
        );
        pages++;
        found.push(
          ...((data.s?.nodes ?? []) as (GqlPr | null)[]).filter(
            (g): g is GqlPr =>
              !!g?.number &&
              (kind !== 'skipped' || autoOwners.some((x) => same(x, g.repository.nameWithOwner.split('/')[0] ?? ''))),
          ),
        );
        const pi = data.s?.pageInfo as { hasNextPage?: boolean; endCursor?: string } | undefined;
        if (!pi?.hasNextPage || !pi.endCursor || !NODE_ID.test(pi.endCursor)) break;
        if (page + 1 >= MAX_PAGES) {
          hitBound = true;
          break;
        }
        after = `, after: "${pi.endCursor}"`;
      }
      cache.searches.set(kind, found);
      cache.truncated.set(kind, hitBound);
    } catch (e) {
      failedSearches++;
      fail(`${kind} search`, e);
      // A failed page never shrinks the list: what this poll read is fresher, the rest of the previous list stays (a PR that is really gone drops out at the next complete poll).
      const have = new Set(found.map(gid));
      const old = (cache.searches.get(kind) ?? []).filter((g) => !have.has(gid(g)));
      if (old.length || found.length) cache.searches.set(kind, [...found, ...old]);
      kept.push(kind);
      o.log?.warn('pr feed', {
        detail: `${kind} search failed on page ${page + 1} (${String((e as Error)?.message ?? e).slice(0, 120)}): kept ${old.length} earlier PR(s), ${found.length} refreshed`,
      });
    }
  }
  if (failedSearches === kinds.length) {
    const e = new GhError(errors[0] ?? 'gh failed', true, retryAfterMs);
    throw e;
  }
  const open = new Map<string, GqlPr>();
  for (const list of cache.searches.values())
    for (const g of list) open.set(g.id ?? `${g.repository.nameWithOwner}#${g.number}`, g);

  // merge state, apart from the list (slow field); each PR's last good value is kept when a request fails
  const mergeStale = [...open.entries()].filter(([id, g]) => {
    const m = cache.merge.get(id);
    return !m || m.head !== g.headRefOid || m.updatedAt !== g.updatedAt || now - m.at > MERGE_TTL_MS;
  });
  for (let i = 0; i < mergeStale.length; i += MERGE_BATCH) {
    const part = mergeStale.slice(i, i + MERGE_BATCH).filter(([id]) => NODE_ID.test(id));
    if (!part.length) continue;
    try {
      const data = await ghGraphql(
        `query { nodes(ids: [${part.map(([id]) => `"${id}"`).join(', ')}]) { ... on PullRequest { ${MERGE_FIELDS} } } }`,
        o,
      );
      for (const m of (data.nodes ?? []) as ({
        id: string;
        mergeable: RawPr['mergeable'];
        mergeStateStatus: string;
        baseRefOid?: string;
      } | null)[]) {
        const g = m && open.get(m.id);
        if (m && g)
          cache.merge.set(m.id, {
            head: g.headRefOid,
            updatedAt: g.updatedAt,
            at: now,
            mergeable: m.mergeable,
            mergeStateStatus: m.mergeStateStatus,
            ...(m.baseRefOid ? { baseOid: m.baseRefOid } : {}),
          });
      }
    } catch (e) {
      fail('merge state', e);
      break;
    }
  }

  // merge queue of the base branch, only for PRs that are behind (the behind notice is not sent on a queue); cached per repo and base, no `fail`:
  // an unknown answer just means no notice
  for (const [id, g] of open) {
    const base = g.baseRefName;
    if (cache.merge.get(id)?.mergeStateStatus !== 'BEHIND' || !REPO.test(g.repository.nameWithOwner) || !base) continue;
    const k = `${g.repository.nameWithOwner} ${base}`;
    const known = cache.mergeQueues.get(k);
    if (known && now - known.at <= (known.has === undefined ? MERGE_QUEUE_UNKNOWN_TTL_MS : MERGE_QUEUE_TTL_MS))
      continue;
    const [owner, name] = g.repository.nameWithOwner.split('/');
    try {
      const data = await ghGraphql(
        `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { mergeQueue(branch: ${JSON.stringify(base)}) { id } } }`,
        o,
      );
      if (!data.repository) throw new Error('no repository in the answer'); // not an answer about this repo: unknown
      cache.mergeQueues.set(k, { at: now, has: !!data.repository.mergeQueue });
    } catch (e) {
      // unknown (no `has`): no behind notice; not looked up again for a few minutes, other repos still are
      cache.mergeQueues.set(k, { at: now });
      o.log?.warn('pr feed', { detail: `merge queue lookup failed for ${k}: ${String((e as Error)?.message ?? e)}` });
    }
  }

  // tier 2: detail of the PRs that changed
  const stale = [...open.entries()].filter(([id, g]) => {
    const d = cache.details.get(id);
    return !d || d.head !== g.headRefOid || d.updatedAt !== g.updatedAt || now - d.at > DETAIL_TTL_MS;
  });
  for (let i = 0, n = 0; i < stale.length && n < MAX_DETAIL_REQUESTS; i += DETAIL_BATCH, n++) {
    const part = stale.slice(i, i + DETAIL_BATCH).filter(([id]) => NODE_ID.test(id));
    if (!part.length) continue;
    try {
      const data = await ghGraphql(
        `query { nodes(ids: [${part.map(([id]) => `"${id}"`).join(', ')}]) { ... on PullRequest { ${DETAIL_FIELDS} } } }`,
        o,
      );
      for (const d of (data.nodes ?? []) as (({ id: string } & Detail) | null)[]) {
        const g = d && open.get(d.id);
        if (d && g) cache.details.set(d.id, { head: g.headRefOid, updatedAt: g.updatedAt, at: now, d });
      }
    } catch (e) {
      fail('review detail', e);
      break;
    }
  }
  // Catch-up, not a failure: the next regular poll reads the rest (never routed through `errors`).
  const backlog = stale.length > MAX_DETAIL_REQUESTS * DETAIL_BATCH;

  // merged / closed PRs drop out of the caches at once
  for (const m of [cache.details, cache.merge]) for (const id of m.keys()) if (!open.has(id)) m.delete(id);
  const out: PrFetchResult = [];
  const missing: string[] = [];
  for (const [id, g] of open) {
    const d = cache.details.get(id);
    if (!d) {
      missing.push(`${g.repository.nameWithOwner}#${g.number}`); // never read yet (its detail failed or waits): its previous card is kept
      continue;
    }
    const mg = cache.merge.get(id);
    const mq = cache.mergeQueues.get(`${g.repository.nameWithOwner} ${g.baseRefName}`);
    out.push(
      toRawPr({
        ...g,
        mergeable: mg?.mergeable ?? 'UNKNOWN',
        mergeStateStatus: mg?.mergeStateStatus ?? 'UNKNOWN',
        ...(mg?.baseOid ? { baseRefOid: mg.baseOid } : {}),
        ...(mq?.has !== undefined ? { mergeQueue: mq.has } : {}),
        ...d.d,
      }),
    );
  }
  // bump PRs: the PRs behind each `Source:` commit (REST, cached per commit, at most MAX_SOURCE_LOOKUPS calls a poll; a failure is not a poll error)
  let lookups = 0;
  for (const p of out)
    for (const s of trustedSources(p, o.bumpAuthors, o.bumpSourceOwners)) {
      const k = `${s.repo}@${s.sha}`;
      let hit = cache.sourcePrs.get(k);
      if (!hit || (!hit.prs.length && now - hit.at > DETAIL_TTL_MS)) {
        if (lookups >= MAX_SOURCE_LOOKUPS) continue;
        lookups++;
        try {
          const r = await (o.run ?? realRun)(
            'gh',
            [
              'api',
              `repos/${s.repo}/commits/${s.sha}/pulls`,
              '--jq',
              '[.[] | .base.repo.full_name + "#" + (.number | tostring)]',
            ],
            { timeoutMs: REQUEST_TIMEOUT_MS },
          );
          if (r.timedOut || r.code !== 0)
            throw new Error(r.stderr.trim().split('\n')[0]?.slice(0, 200) || `exit ${r.code}`);
          const prs: unknown = JSON.parse(r.stdout);
          if (!Array.isArray(prs)) throw new Error('not a list');
          hit = { at: now, prs: prs.filter((x): x is string => typeof x === 'string') };
          cache.sourcePrs.set(k, hit);
        } catch (e) {
          o.log?.warn('pr feed', { detail: `source lookup failed for ${k}: ${String((e as Error)?.message ?? e)}` });
          continue;
        }
      }
      s.prs = hit.prs;
    }
  if (errors.length) out.errors = errors;
  if (backlog) out.backlog = true;
  if (missing.length) out.missing = missing;
  out.stats = {
    kinds: Object.fromEntries(kinds.map(([k]) => [k, cache.searches.get(k)?.length ?? 0])),
    pages,
    kept,
  };
  if ([...cache.truncated.values()].some(Boolean)) out.truncated = true;
  if (retryAfterMs) out.retryAfterMs = retryAfterMs;
  return out;
}

/** What GitHub says became of a PR that left the open list: true = MERGED, 'closed' = CLOSED unmerged, false = open or unknown (one GraphQL point; only asked for such a PR). */
export async function ghIsMerged(p: { url: string }, run: Run = realRun): Promise<boolean | 'closed'> {
  const r = await run('gh', ['pr', 'view', p.url, '--json', 'state', '--jq', '.state'], { timeoutMs: 30_000 });
  if (r.timedOut || r.code !== 0)
    throw new Error(`gh pr view failed: ${r.stderr.trim().split('\n')[0]?.slice(0, 200) || `exit ${r.code}`}`);
  const s = r.stdout.trim();
  return s === 'MERGED' ? true : s === 'CLOSED' ? 'closed' : false;
}
