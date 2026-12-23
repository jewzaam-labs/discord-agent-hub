// Pull request chips (docs/architecture/design.md sections 2, 8, 12): classifies PRs into Ready / Pending / Reviewing / Editing / Approved.
import type { PrCard, PrState } from './types.ts';
import type { Logger } from '../util/logger.ts';
import { run as realRun } from './review.ts';
import type { Run } from './review.ts';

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
  // When the automatic review started, from the pending commit status `automated-review/running` that the review task sets on the
  // head commit while it works (GitHub has no other signal until the review is posted). Absent = no review running.
  reviewRunningSince?: string;
  // The owner clicked Queue / Start now: the hub marked the head with a pending `automated-review/running` status "queued ...". Shown as queued until the review starts (which replaces it).
  reviewQueuedSince?: string;
  // The running status says "forced ...": a re-review of a head that already has a review, requested by the owner.
  reviewRunningForced?: boolean;
  // The review task (or the hub, when it could not start it) ended the running status with error/failure: its description says why.
  reviewFailed?: { why: string; at: string };
  // The repo has .github/workflows/automated-review.yml on its default branch; undefined = unknown (treated as yes).
  // shortcut: a workflow under another file name is not seen, add it to the query when a repo needs it.
  autoReview?: boolean;
  // startedAt is an optional addition to the contract: it gives the 'running <m>m' tag a real start time.
  checks: {
    name: string;
    status: 'queued' | 'in_progress' | 'completed';
    conclusion: string | null;
    startedAt?: string | null;
  }[];
  agentReview?: { sha: string; findings: number; at?: string } | null; // at: when the review was submitted
  // each reviewer's latest APPROVED review: who and on which commit
  approvals?: { login: string; sha: string }[];
  sentBackAt?: string | null;
}

export type ReviewLabel = 'pending' | 'reviewing' | 'ready' | 'findings' | 'error';
const REVIEW_LABELS: ReviewLabel[] = ['pending', 'reviewing', 'ready', 'findings', 'error'];
export const REVIEW_LABEL_PREFIX = 'automated-review/';
export const ERROR_LABEL = `${REVIEW_LABEL_PREFIX}error`;

export interface PrOptions {
  githubUser: string;
  agentUser: string;
  requiredChecks?: string[];
}

export interface Classified {
  state: PrState;
  tag: string;
  tone: PrCard['tone'];
  detail: string;
  blocking?: string;
  green?: boolean;
}

const REVIEW_CHECK = 'automated-review';
const RUNNING_CONTEXT = 'automated-review/running';
/** A pending running status older than this is a crashed review task's leftover, not a review. */
const RUNNING_MAX_MS = 2 * 3600_000;
/** An owner-forced review that has not started after this long is treated as lost: the card falls back to the plain queue. */
const QUEUED_MAX_MS = 30 * 60_000;
/** A PR carrying this label is dismissed from the review lists (and skipped by the automatic review). State lives on GitHub. */
export const DISMISS_LABEL = 'review-dismissed';
/** The label that opts a PR in to the automatic review; a PR in a repo with the workflow is opted in already. */
export const AUTO_LABEL = 'automated-review';
const PASSING = new Set(['success', 'neutral', 'skipped']);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const mins = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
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

export function classifyPr(p: RawPr, now: number, o: PrOptions): Classified | null {
  const updated = ms(p.updatedAt);
  // The owner only follows PRs that ask for his review (owner rule 2026-12-17: agents always request it). A draft has dropped the
  // request, so a PR he was ever asked about still counts; one that never asked for him is in no list.
  const requested = p.reviewRequestedFrom.some((u) => same(u, o.githubUser));
  // His changes-requested review stands only until he is asked again: GitHub drops a request once he reviews, so a request that is there now
  // was made after that review (owner 2026-12-17: re-requested and resolved = Ready, setup-k3s#152).
  const changesByOwner = !requested && !!p.changesRequestedBy?.some((u) => same(u, o.githubUser));
  const known = requested || changesByOwner || !!p.everRequestedFrom?.some((u) => same(u, o.githubUser));
  const approvedByOwner =
    p.reviewDecision === 'APPROVED' && !!p.approvals?.some((a) => same(a.login, o.githubUser) && a.sha === p.headSha);
  if (!known && !approvedByOwner) return null;
  // Dismissed (owner, 2026-12-17): kept in its own bucket so it can be restored from the board; nothing else is evaluated for it.
  if (p.labels?.includes(DISMISS_LABEL))
    return { state: 'dismissed', tag: 'dismissed', tone: '', detail: `updated ${ago(now - updated)}` };
  // The owner asked for changes: the authoring agent has work to do, whatever the PR's other state is.
  if (changesByOwner)
    return { state: 'editing', tag: 'changes requested', tone: 'y', detail: `updated ${ago(now - updated)}` };
  // A draft is work in progress (owner rule 2026-12-10: draft = "I am working on it, changes are coming"): Editing until it is ready.
  if (p.isDraft) return { state: 'editing', tag: 'draft', tone: 'y', detail: `updated ${ago(now - updated)}` };
  const sha7 = p.headSha.slice(0, 7);

  // Only the owner's approval of the current head counts; another user's (or a stale) approval must not trigger a merge.
  if (p.reviewDecision === 'APPROVED' && p.approvals?.some((a) => same(a.login, o.githubUser) && a.sha === p.headSha)) {
    const blocking = blockingReason(p, o);
    const req = o.requiredChecks?.length ? o.requiredChecks : null;
    const checks = req ? p.checks.filter((c) => req.includes(c.name)) : p.checks;
    const green =
      !blocking &&
      p.mergeStateStatus === 'CLEAN' &&
      checks.every((c) => c.status === 'completed' && PASSING.has((c.conclusion ?? '').toLowerCase()));
    return { state: 'approved', tag: blocking ?? 'ready to merge', tone: 'pu', detail: `sha ${sha7}`, blocking, green };
  }

  // The automatic review skips a PR with neither the workflow nor the label: it is for the owner to look at, and he can queue it.
  if (!(p.labels?.includes(AUTO_LABEL) || p.autoReview !== false || p.reviewLabel))
    return requested
      ? { state: 'ready', tag: 'manual-review', tone: 'r', detail: `updated ${ago(now - updated)}` }
      : null;

  const rc = p.checks.find((c) => c.name === REVIEW_CHECK);
  const hasReview = p.agentReview?.sha === p.headSha;
  // A conflict needs the author whatever the review says: a stacked PR's base can move after its head was reviewed (owner 2026-12-20, skyfolio#86).
  if (hasReview && (p.mergeable === 'CONFLICTING' || p.mergeStateStatus === 'DIRTY'))
    return { state: 'editing', tag: 'conflict', tone: 'y', detail: `updated ${ago(now - updated)}` };
  // A forced re-review's status (queued / running / failed) beats the old review only while it is newer than that review.
  const newer = (t: number) => !hasReview || t > ms(p.agentReview?.at);
  const runStart = ms(p.reviewRunningSince);
  // A pending status beside a review at this head is a leftover, except a forced re-review ("forced ..." description): that one really runs
  if (runStart && (!hasReview || (p.reviewRunningForced && newer(runStart))) && now - runStart < RUNNING_MAX_MS)
    return { state: 'reviewing', tag: `running ${mins(now - runStart)}m`, tone: 'b', detail: `sha ${sha7}` };
  if (rc?.status === 'in_progress') {
    const started = ms(rc.startedAt) || ms(p.pushedAt) || updated;
    return { state: 'reviewing', tag: `running ${mins(now - started)}m`, tone: 'b', detail: `sha ${sha7}` };
  }
  const forced = ms(p.reviewQueuedSince);
  if (forced && now - forced < QUEUED_MAX_MS && newer(forced))
    return { state: 'pending', tag: 'queued by you', tone: 'b', detail: `sha ${sha7}, waiting for a review slot` };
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
    return { state: 'reviewing', tag: 'reviewing', tone: 'b', detail: `sha ${sha7}` };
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
  // Clean review of the current head, and the owner's review is requested: it needs the user.
  if (!requested) return null;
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

export class PrFeed {
  lastError: string | null = null;
  /** When the last poll that succeeded finished (ms); null before the first one. A failed poll leaves the old list and this time as they were. */
  updatedAt: number | null = null;
  private lastStart = 0;
  private running: Promise<void> | null = null;
  private refreshing: Promise<RefreshResult> | null = null;
  private o: PrOptions & {
    fetch: () => Promise<RawPr[]>;
    now?: () => number;
    onChange?: () => void;
    /** A PR that left the open list and GitHub reports as merged (once per PR; remembered in `announced`). */
    onMerged?: (p: { repo: string; number: number; url: string; title: string }) => void;
    isMerged?: (p: { repo: string; number: number; url: string }) => Promise<boolean>;
    announced?: string[];
    log?: Pick<Logger, 'info' | 'warn'>;
  };
  private list: PrCard[] = [];
  private seen: Set<string>;
  private conflictLogged = new Set<string>();
  private open = new Map<string, { repo: string; number: number; url: string; title: string }>();

  constructor(o: PrFeed['o']) {
    this.o = o;
    this.seen = new Set(o.announced ?? []);
  }

  poll(): Promise<void> {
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
    const before = JSON.stringify([this.list, this.lastError]);
    try {
      const prs = await this.o.fetch();
      const now = (this.o.now ?? Date.now)();
      const cards: PrCard[] = [];
      const conflicting = new Set<string>();
      for (const p of prs) {
        if (p.reviewLabelConflict) {
          const k = `${p.repo}#${p.number}`;
          conflicting.add(k);
          if (!this.conflictLogged.has(k))
            this.o.log?.warn('pr feed', {
              detail: `${k} has several automated-review/ state labels: ignored, legacy signals used`,
            });
        }
        const c = classifyPr(p, now, this.o);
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
          updatedAt: ms(p.updatedAt),
        });
      }
      this.conflictLogged = conflicting; // logged once per PR while it stays conflicting
      await this.detectMerged(prs);
      cards.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.updatedAt - a.updatedAt);
      this.list = cards;
      this.updatedAt = (this.o.now ?? Date.now)();
      if (this.lastError) this.o.log?.info('pr feed', { detail: 'recovered' });
      this.lastError = null;
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 300);
      if (msg !== this.lastError) this.o.log?.warn('pr feed', { detail: String((e as Error).stack ?? e) });
      this.lastError = msg;
    }
    if (JSON.stringify([this.list, this.lastError]) !== before) this.o.onChange?.();
  }

  // A PR that was open on the last poll and is gone now: ask GitHub whether it was merged (not just closed or cut by the 30-PR limit).
  // Remembered before the callback runs, so a throwing consumer cannot make it fire twice. A restart forgets what was open: a merge
  // during the downtime is not announced.
  private async detectMerged(prs: RawPr[]): Promise<void> {
    const now = new Map(
      prs.map((p) => [`${p.repo}#${p.number}`, { repo: p.repo, number: p.number, url: p.url, title: p.title }]),
    );
    const gone = [...this.open].filter(([k]) => !now.has(k));
    this.open = now;
    for (const [k, p] of gone) {
      const key = `merged:${k}`;
      if (this.seen.has(key) || !this.o.isMerged || !this.o.onMerged) continue;
      let merged = false;
      try {
        merged = await this.o.isMerged(p);
      } catch (e) {
        this.o.log?.warn('pr feed', { detail: `merge check failed for ${k}: ${String((e as Error)?.message ?? e)}` });
      }
      if (!merged) continue;
      this.seen.add(key);
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);
      try {
        this.o.onMerged(p);
      } catch (e) {
        this.o.log?.warn('pr feed', { detail: `merged callback failed: ${String((e as Error)?.stack ?? e)}` });
      }
    }
  }

  cards(): PrCard[] {
    return this.list;
  }

  announced(): string[] {
    return [...this.seen];
  }
}

// ---------- GitHub (GraphQL; field names checked against GitHub's public schema, octokit/graphql-schema) ----------
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*$/; // the logins are pasted into the query text

const FIELDS = `number url title isDraft labels(first: 20) { nodes { name } } headRefOid baseRefName updatedAt mergeable mergeStateStatus reviewDecision mergeQueueEntry { id } autoMergeRequest { enabledAt }
  author { login } repository { nameWithOwner autoReviewWorkflow: object(expression: "HEAD:.github/workflows/automated-review.yml") { __typename } }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }
  timelineItems(last: 30, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent { requestedReviewer { ... on User { login } } } } }
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { contexts(first: 100) { nodes {
    __typename ... on CheckRun { name status conclusion startedAt } ... on StatusContext { context state createdAt description } } } } } } }
  reviews(last: 30) { nodes { body submittedAt state author { login } commit { oid } } }
  reviewThreads(last: 30) { nodes { isResolved comments(first: 1) { nodes { body } } } }`;

interface GqlPr {
  number: number;
  url: string;
  title: string;
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
  updatedAt: string;
  mergeable: RawPr['mergeable'];
  mergeStateStatus: string;
  reviewDecision: string | null;
  mergeQueueEntry?: { id: string } | null;
  autoMergeRequest?: { enabledAt: string | null } | null;
  labels?: { nodes: ({ name: string } | null)[] };
  author: { login: string } | null;
  repository: { nameWithOwner: string; autoReviewWorkflow?: { __typename: string } | null };
  reviewRequests: { nodes: ({ requestedReviewer: { login?: string; slug?: string } | null } | null)[] };
  timelineItems?: { nodes: ({ requestedReviewer?: { login?: string } | null } | null)[] };
  commits: {
    nodes: ({
      commit: { committedDate: string; statusCheckRollup: { contexts: { nodes: (GqlContext | null)[] } } | null };
    } | null)[];
  };
  reviews: {
    nodes: ({
      body: string;
      submittedAt: string | null;
      state?: string;
      author?: { login: string } | null;
      commit: { oid: string } | null;
    } | null)[];
  };
  reviewThreads: { nodes: ({ isResolved: boolean; comments: { nodes: ({ body: string } | null)[] } } | null)[] };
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
  let queuedSince: string | undefined;
  let forcedRun = false;
  let failed: RawPr['reviewFailed'];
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
      if (c.state === 'PENDING') {
        if (/^queued/i.test(c.description ?? '')) queuedSince = c.createdAt;
        else {
          runningSince = c.createdAt;
          forcedRun = /^forced/i.test(c.description ?? '');
        }
      } else if (c.state === 'ERROR' || c.state === 'FAILURE')
        failed = { why: c.description || 'review failed', at: c.createdAt ?? '' };
    } else if (c.__typename === 'StatusContext')
      checks.push({
        name: c.context,
        status: c.state === 'PENDING' || c.state === 'EXPECTED' ? 'in_progress' : 'completed',
        conclusion:
          c.state === 'SUCCESS' ? 'success' : c.state === 'PENDING' || c.state === 'EXPECTED' ? null : 'failure',
      });
  }
  // Latest automated review; its findings are the "#### C0:"/"#### I1:" headers in the body plus open threads that start with one.
  const marked = g.reviews.nodes.filter((r): r is NonNullable<typeof r> => !!r && MARKER.test(r.body) && !!r.commit);
  marked.sort((a, b) => Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? '') || 0);
  const last = marked.at(-1);
  let agentReview: RawPr['agentReview'] = null;
  if (last?.commit) {
    const inBody = last.body.split('\n').filter((l) => /^#### [CI][0-9]+:/.test(l)).length;
    const open = g.reviewThreads.nodes.filter(
      (t) => t && !t.isResolved && FINDING.test(t.comments.nodes[0]?.body ?? ''),
    ).length;
    agentReview = { sha: last.commit.oid, findings: inBody + open, at: last.submittedAt ?? undefined };
  }
  // Latest decisive review per author (comments do not change a verdict); keep the approving ones.
  const latest = new Map<string, NonNullable<(typeof g.reviews.nodes)[number]>>();
  const byTime = g.reviews.nodes
    .filter(
      (r): r is NonNullable<typeof r> =>
        !!r?.author && (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED' || r.state === 'DISMISSED'),
    )
    .sort((a, b) => Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? '') || 0);
  for (const r of byTime) latest.set(r.author!.login.toLowerCase(), r);
  const changesRequestedBy = [...latest.values()].flatMap((r) =>
    r.state === 'CHANGES_REQUESTED' ? [r.author!.login] : [],
  );
  const approvals = [...latest.values()].flatMap((r) =>
    r.state === 'APPROVED' && r.commit ? [{ login: r.author!.login, sha: r.commit.oid }] : [],
  );
  const labels = (g.labels?.nodes ?? []).flatMap((n) => (n ? [n.name] : []));
  const stateLabels = REVIEW_LABELS.filter((l) => labels.includes(REVIEW_LABEL_PREFIX + l));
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
    mergeable: g.mergeable,
    mergeStateStatus: g.mergeStateStatus,
    reviewDecision: g.reviewDecision,
    queued: !!(g.mergeQueueEntry || g.autoMergeRequest),
    ...(runningSince ? { reviewRunningSince: runningSince } : {}),
    ...(forcedRun ? { reviewRunningForced: true } : {}),
    ...(queuedSince ? { reviewQueuedSince: queuedSince } : {}),
    ...(failed ? { reviewFailed: failed } : {}),
    autoReview: g.repository.autoReviewWorkflow === undefined ? undefined : !!g.repository.autoReviewWorkflow,
    labels,
    ...(stateLabels.length === 1 ? { reviewLabel: stateLabels[0] } : {}),
    ...(stateLabels.length > 1 ? { reviewLabelConflict: true } : {}),
    changesRequestedBy,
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
  };
}

// Open PRs that request githubUser's review or are authored by agentUser, in the configured owners.
// GraphQL points per hour (5000) are shared by every tool on the account and the hub polls every minute: two searches with
// all owners OR'ed (repeated user: qualifiers), 30 PRs each and the newest 30 review threads cost 21 points (measured with
// rateLimit(dryRun: true)), about 1300 an hour. shortcut: no paging, more than 30 matching PRs are cut; page when that happens.
export async function ghFetch(o: {
  githubUser: string;
  agentUser: string;
  owners?: string[];
  run?: Run;
}): Promise<RawPr[]> {
  const owners = o.owners ?? [o.githubUser, o.agentUser];
  for (const l of [o.githubUser, o.agentUser, ...owners])
    if (!LOGIN.test(l)) throw new Error('invalid login in configuration');
  const users = owners.map((owner) => `user:${owner}`).join(' ');
  const searches = [
    `r: search(query: "is:pr is:open ${users} review-requested:${o.githubUser}", type: ISSUE, first: 30) { ...S }`,
    `a: search(query: "is:pr is:open ${users} author:${o.agentUser}", type: ISSUE, first: 30) { ...S }`,
  ];
  const query = `query { ${searches.join('\n')} }\nfragment S on SearchResultItemConnection { nodes { ... on PullRequest { ${FIELDS} } } }`;
  const r = await (o.run ?? realRun)('gh', ['api', 'graphql', '-f', `query=${query}`], { timeoutMs: 60_000 });
  if (r.timedOut) throw new Error('gh timed out');
  if (r.code !== 0) throw new Error(`gh failed: ${r.stderr.trim().split('\n')[0]?.slice(0, 200) || `exit ${r.code}`}`);
  let data: Record<string, { nodes: (GqlPr | null)[] }> | null;
  try {
    data = (JSON.parse(r.stdout) as { data: typeof data }).data;
  } catch {
    throw new Error('gh returned unreadable JSON');
  }
  if (!data) throw new Error('gh returned no data');
  const byKey = new Map<string, RawPr>();
  for (const conn of Object.values(data))
    for (const g of conn.nodes) if (g?.number) byKey.set(`${g.repository.nameWithOwner}#${g.number}`, toRawPr(g));
  return [...byKey.values()];
}

/** Whether GitHub says this PR is merged (one GraphQL point; only asked for a PR that just left the open list). */
export async function ghIsMerged(p: { url: string }, run: Run = realRun): Promise<boolean> {
  const r = await run('gh', ['pr', 'view', p.url, '--json', 'state', '--jq', '.state'], { timeoutMs: 30_000 });
  if (r.timedOut || r.code !== 0)
    throw new Error(`gh pr view failed: ${r.stderr.trim().split('\n')[0]?.slice(0, 200) || `exit ${r.code}`}`);
  return r.stdout.trim() === 'MERGED';
}
