// Truth table of classifyPr (src/service/prs.ts): every input that can change the result as a named dimension, the real classifyPr run over
// the full cross product, and a first-match rule table that is PROVEN against that enumeration (so each `*` is a verified don't-care).
// Used by test/prs-classify-total.test.ts and scripts/classify-table.mjs (which renders docs/operations.md).
import { classifyPr, DISMISS_LABEL, AUTO_LABEL } from '../src/service/prs.ts';
import type { RawPr, PrOptions } from '../src/service/prs.ts';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const MIN = 60_000;
const isoCache = new Map<number, string>();
const iso = (minutesAgo: number) => {
  let s = isoCache.get(minutesAgo);
  if (!s) isoCache.set(minutesAgo, (s = new Date(NOW - minutesAgo * MIN).toISOString()));
  return s;
};
const SHA = 'a'.repeat(40);
const O: PrOptions = { githubUser: 'jewzaam', agentUser: 'thelenorith' };

export type DimName =
  | 'dismissed'
  | 'changesReq'
  | 'draft'
  | 'approvedHead'
  | 'requested'
  | 'everReq'
  | 'autoOwner'
  | 'autoLabel'
  | 'label'
  | 'review'
  | 'conflict'
  | 'running'
  | 'rc'
  | 'failed';
export type Cfg = Record<DimName, string>;

const B = ['0', '1'];
/** Gate dimensions first (decide before the review is looked at), review dimensions after. */
export const DIMS: [DimName, string[]][] = [
  ['dismissed', B], // label review-dismissed
  ['changesReq', B], // owner's latest decisive review is CHANGES_REQUESTED
  ['draft', B],
  ['approvedHead', B], // reviewDecision APPROVED and the owner has a non-dismissed approval (any commit)
  ['requested', B], // owner is a requested reviewer now
  ['everReq', B], // owner was ever requested (timeline)
  ['autoOwner', B], // the repository owner is in autoReviewOwners (automatic review always covers it)
  ['autoLabel', B], // PR carries the `automated-review` label
  ['label', ['none', 'pending', 'reviewing', 'ready', 'findings', 'error', 'skipped', 'skipped+ready']], // the automated-review/<state> label
  ['review', ['none', 'clean', 'findings']], // agent review at the current head: none / without / with findings
  ['conflict', B], // mergeable CONFLICTING and mergeStateStatus DIRTY
  ['running', ['none', 'fresh', 'stale']], // pending automated-review/running status
  ['rc', ['none', 'queued', 'in_progress', 'completed']], // the `automated-review` check run
  ['failed', ['none', 'new', 'old']], // running status ended error/failure (new/old = newer/older than the review)
];
const GATE = DIMS.slice(0, 6);
const REST = DIMS.slice(6);

export function build(c: Cfg): RawPr {
  const on = (k: DimName) => c[k] === '1';
  const labels: string[] = [];
  if (on('dismissed')) labels.push(DISMISS_LABEL);
  if (on('autoLabel')) labels.push(AUTO_LABEL);
  for (const l of c.label === 'none' ? [] : c.label.split('+')) labels.push(`automated-review/${l}`);
  const skipped = c.label.startsWith('skipped');
  const since = { fresh: 5, stale: 180 }[c.running];
  const failedAt = { new: 5, old: 25 }[c.failed];
  return {
    repo: on('autoOwner') ? 'jewzaam-labs/r' : 'o/r',
    number: 1,
    url: 'u',
    title: 't',
    author: 'thelenorith', // not read by classifyPr
    isDraft: on('draft'),
    headSha: SHA,
    updatedAt: iso(10),
    pushedAt: iso(10),
    mergeable: on('conflict') ? 'CONFLICTING' : 'MERGEABLE',
    mergeStateStatus: on('conflict') ? 'DIRTY' : 'CLEAN',
    reviewDecision: on('approvedHead') ? 'APPROVED' : null,
    reviewRequestedFrom: on('requested') ? ['jewzaam'] : [],
    everRequestedFrom: on('everReq') ? ['jewzaam'] : [],
    changesRequestedBy: on('changesReq') ? ['jewzaam'] : [],
    labels,
    ...(c.label !== 'none' && !skipped ? { reviewLabel: c.label as 'pending' } : {}),
    ...(skipped ? { reviewSkipped: true } : {}),
    ...(since ? { reviewRunningSince: iso(since) } : {}),
    ...(failedAt ? { reviewFailed: { why: 'x', at: iso(failedAt) } } : {}),
    checks:
      c.rc === 'none'
        ? []
        : [
            {
              name: 'automated-review',
              status: c.rc as 'queued',
              conclusion: c.rc === 'completed' ? 'success' : null,
              startedAt: iso(3),
            },
          ],
    agentReview: c.review === 'none' ? null : { sha: SHA, findings: c.review === 'findings' ? 2 : 0, at: iso(20) },
    approvals: on('approvedHead') ? [{ login: 'jewzaam', sha: 'b'.repeat(40) }] : [], // older than the head on purpose
  };
}

/** `state|tag` with the numbers and the merge detail of an approved card normalised; NONE = the PR is in no chip. */
export function outcome(c: Cfg): string {
  const r = classifyPr(build(c), NOW, O);
  if (!r) return 'NONE';
  if (r.state === 'approved') return 'approved|*';
  return `${r.state}|${r.tag.replace(/^\d+ important/, 'N important').replace(/\d+m$/, 'Nm')}`;
}

export interface Rule {
  when: Partial<Record<DimName, string[]>>;
  out: string;
  note: string;
}
const REV = ['clean', 'findings'];
const SKIP = ['skipped', 'skipped+ready'];
/** First match wins. Row numbers are the rule numbers. A dimension not listed is a verified don't-care at that row. */
export const RULES: Rule[] = [
  {
    when: {
      requested: ['0'],
      changesReq: ['0'],
      everReq: ['0'],
      approvedHead: ['0'],
      label: ['none', 'pending', 'reviewing', 'ready', 'findings', 'error'],
    },
    out: 'NONE',
    note: 'legit: never asked for the owner, no changes-requested, no approval of his: not his to review',
  },
  { when: { dismissed: ['1'] }, out: 'dismissed|dismissed', note: 'the dismiss label beats everything' },
  {
    when: { changesReq: ['1'], requested: ['0'] },
    out: 'editing|changes requested',
    note: 'owner asked for changes and has not been re-requested',
  },
  { when: { draft: ['1'] }, out: 'editing|draft', note: '' },
  { when: { approvedHead: ['1'] }, out: 'approved|*', note: 'tag = blocking reason or "ready to merge"' },
  {
    when: { label: SKIP, conflict: ['1'] },
    out: 'editing|conflict',
    note: 'skipped: no review needed, but a conflict needs the author',
  },
  {
    when: { label: SKIP },
    out: 'ready|automated-review',
    note: 'skipped counts as soon as the label is there, requested or not (the hub searches for it): no review, running status, check or failure is looked at',
  },
  {
    when: { autoOwner: ['0'], autoLabel: ['0'], label: ['none'], requested: ['1'] },
    out: 'dismissed|no auto review',
    note: 'not covered (other owner, no label): left to the owner',
  },
  {
    when: { autoOwner: ['0'], autoLabel: ['0'], label: ['none'], requested: ['0'] },
    out: 'NONE',
    note: 'legit (pre-existing): known only from the timeline, request dropped, automatic review not shown to cover it',
  },
  { when: { review: REV, conflict: ['1'] }, out: 'editing|conflict', note: 'reviewed head, base moved' },
  {
    when: { review: ['none'], running: ['fresh'] },
    out: 'reviewing|running Nm',
    note: 'running status fresh (<2h), no review at head',
  },
  { when: { rc: ['in_progress'] }, out: 'reviewing|running Nm', note: 'the check run is in progress' },
  { when: { review: ['none'], failed: ['new', 'old'] }, out: 'pending|review failed', note: '' },
  { when: { review: REV, failed: ['new'] }, out: 'pending|review failed', note: 'newer than the review' },
  {
    when: { review: ['none'], label: ['error'] },
    out: 'editing|review error',
    note: 'label only counts without a review at head',
  },
  {
    when: { review: ['none'], label: ['reviewing'] },
    out: 'reviewing|reviewing',
    note: 'label only counts without a review at head',
  },
  { when: { review: ['none'], conflict: ['1'] }, out: 'pending|conflict, skipped', note: '' },
  {
    when: { review: ['none'], conflict: ['0'] },
    out: 'pending|queued',
    note: 'includes labels pending / ready / findings (stale without a review at head)',
  },
  { when: { review: REV, rc: ['queued'] }, out: 'pending|queued', note: 'check queued' },
  { when: { review: ['findings'] }, out: 'editing|N important/critical', note: 'labels ignored: the review decides' },
  {
    when: { review: ['clean'], requested: ['0'] },
    out: 'NONE',
    note: 'legit by owner rule (pre-existing): clean review, owner not currently asked (known from timeline / changes-requested)',
  },
  {
    when: { review: ['clean'], requested: ['1'] },
    out: 'ready|automated-review',
    note: 'labels ignored: the review decides',
  },
];

export function ruleFor(c: Cfg): number {
  return (
    RULES.findIndex((r) => (Object.entries(r.when) as [DimName, string[]][]).every(([k, v]) => v.includes(c[k]))) + 1
  );
}

function* product(dims: [DimName, string[]][]): Generator<Partial<Cfg>> {
  const idx = dims.map(() => 0);
  for (;;) {
    yield Object.fromEntries(dims.map(([n, v], i) => [n, v[idx[i] ?? 0]]));
    let i = dims.length - 1;
    for (; i >= 0; i--) {
      idx[i] = (idx[i] ?? 0) + 1;
      if (idx[i] !== dims[i]?.[1].length) break;
      idx[i] = 0;
    }
    if (i < 0) return;
  }
}

/**
 * The cross product. stride > 1 (quick mode, for the test) samples every stride-th review combination (all state labels of a sampled one are
 * kept) of gate combos that never reach the review code, and every 25th of the ones reaching it except the canonical (requested, no changes, ever asked).
 */
export const allConfigs = (stride = 1): Cfg[] => {
  const rest = [...product(REST)];
  const ids = new Map<string, number>();
  const id = rest.map((r) => {
    const k = Object.entries(r)
      .filter(([n]) => n !== 'label')
      .join();
    if (!ids.has(k)) ids.set(k, ids.size);
    return ids.get(k) ?? 0;
  });
  const out: Cfg[] = [];
  for (const g of product(GATE)) {
    const reaches =
      g.dismissed === '0' &&
      g.draft === '0' &&
      g.approvedHead === '0' &&
      !(g.changesReq === '1' && g.requested === '0') &&
      (g.requested === '1' || g.changesReq === '1' || g.everReq === '1');
    const canonical = reaches && g.requested === '1' && g.changesReq === '0' && g.everReq === '1';
    const step = stride === 1 || canonical ? 1 : reaches ? 25 : stride;
    rest.forEach((r, i) => {
      if ((id[i] ?? 0) % step === 0) out.push({ ...g, ...r } as Cfg);
    });
  }
  return out;
};

/** Run the real classifyPr over the space and compare with the first-match rules. stride > 1 samples the review dimensions of gate combos that never reach the review code. */
export function prove(configs: Cfg[] = allConfigs(), real: string[] = []) {
  const used = new Map<number, number>();
  const mismatches: string[] = [];
  let checked = 0;
  for (const [k, c] of configs.entries()) {
    const n = ruleFor(c);
    used.set(n, (used.get(n) ?? 0) + 1);
    const got = (real[k] ??= outcome(c));
    if (n === 0 || RULES[n - 1]?.out !== got) mismatches.push(`${JSON.stringify(c)} rule ${n} real ${got}`);
    checked++;
  }
  return { checked, mismatches, used };
}

const cell = (v?: string[]) => (v ? v.join('\\|') : '*');
const outCell = (o: string) => (o === 'NONE' ? '**NONE**' : o.replace('|', ' / '));

export function renderRules(): string {
  const names = DIMS.map(([n]) => n);
  const head = `| # | ${names.join(' | ')} | result (chip / tag) | note |`;
  const rows = RULES.map(
    (r, i) => `| ${i + 1} | ${names.map((n) => cell(r.when[n])).join(' | ')} | ${outCell(r.out)} | ${r.note} |`,
  );
  return [head, `|${' --- |'.repeat(names.length + 3)}`, ...rows].join('\n');
}

/** The owner's question: label x review at the head, other inputs at their plain values (requested, auto-review owner, nothing running). */
export function renderLabelTable(): string {
  const base: Cfg = Object.fromEntries(DIMS.map(([n, v]) => [n, v[0]])) as Cfg;
  const labels = DIMS.find(([n]) => n === 'label')?.[1] ?? [];
  const rows: string[] = [];
  for (const label of labels)
    for (const review of ['none', 'clean', 'findings']) {
      const c = { ...base, requested: '1', everReq: '1', autoOwner: '1', label, review };
      rows.push(`| ${label} | ${review} | ${outCell(outcome(c))} | ${outCell(outcome({ ...c, requested: '0' }))} |`);
    }
  return [
    '| state label | agent review at head | result | result when the owner is no longer a requested reviewer |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

export const ORDER_TEXT = [
  'Not requested of the owner (now or ever), no changes-requested by him, no approval of his, not skipped: **NONE** (not his PR).',
  '`review-dismissed` label: dismissed.',
  'Owner requested changes and was not re-requested: editing / changes requested.',
  'Draft: editing / draft.',
  'Owner approved (GitHub says APPROVED, his approval not dismissed; any commit): approved.',
  '`automated-review/skipped` label (alone or with `ready`; with any other state label it is the several-labels case, ignored): merge conflict: editing / conflict; ready / automated-review whether or not the owner is requested. No review is looked at.',
  'Not covered by the automatic review (owner not in `autoReviewOwners`, no `automated-review` label, no state label): manual (no auto review) if requested, else **NONE**.',
  'Agent review at the head and a merge conflict: editing / conflict.',
  'Running status fresh (no review at head) or the check run in progress: reviewing / running.',
  'Running status ended with an error (newer than the review): pending / review failed.',
  'No review at head and label `error`: editing / review error; label `reviewing`: reviewing / reviewing.',
  'No review at head, or the check queued: pending / queued (or conflict, skipped).',
  'Review at head with findings: editing / N important/critical.',
  'Clean review at head: ready / automated-review if the owner is requested, else **NONE**.',
];

export function renderDoc(): string {
  const { checked, mismatches } = prove();
  if (mismatches.length) throw new Error(`rules disagree with classifyPr: ${mismatches.slice(0, 3).join('; ')}`);
  return [
    '### Decision order',
    '',
    'First match wins. `classifyPr` returns one of the six chips, or nothing (**NONE**: the PR is in no chip).',
    '',
    ...ORDER_TEXT.map((t, i) => `${i + 1}. ${t}`),
    '',
    '### Label and review at the head',
    '',
    'A state label never decides while an agent review exists at the head: the review does. Without one, only `error` and `reviewing` speak for the head; `pending`, `ready` and `findings` are stale and show Pending / queued.',
    'Plain case: owner requested, repository owner in `autoReviewOwners`, no conflict, nothing running, no check.',
    '',
    renderLabelTable(),
    '',
    '### Full enumeration',
    '',
    `Columns are the inputs (0/1 unless a name is given); \`*\` is a don't-care. Generated by \`scripts/classify-table.mjs\`, which runs the real \`classifyPr\` over all ${checked.toLocaleString('en')} combinations of these inputs and fails if any row disagrees (so every \`*\` is proven). Rows are first-match, in the order above.`,
    'Inputs: `dismissed` label review-dismissed; `changesReq` owner latest review is changes-requested; `draft`; `approvedHead` owner approved (any commit); `requested` owner is a requested reviewer now; `everReq` owner was ever requested; `autoOwner` the repository owner is in `autoReviewOwners`; `autoLabel` PR has the `automated-review` label; `label` the `automated-review/<state>` label (several = ignored = none, except `skipped+ready` = skipped); `review` agent review at the head (none, clean, findings); `conflict` merge conflict; `running` pending running status (fresh, stale = over 2 h); `rc` the `automated-review` check; `failed` running status ended in error (new/old relative to the review).',
    'Not read by `classifyPr`: author, title, pushedAt for any rule except the check start time, other reviewers, `reviewLabelConflict` (the feed drops the label then, so it equals `label` none).',
    '',
    renderRules(),
  ].join('\n');
}
