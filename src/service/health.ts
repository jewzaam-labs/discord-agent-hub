// PR health notices for the authoring agent (the port of the laptop's pr-review-notify.ps1): draft left alone, conflict, behind, failing CI,
// owner's changes-requested review. Pure: the feed asks per PR, the hub delivers and dedupes by `key`. All texts are hub text; external
// names (checks, branches) go through plain() and are capped.
import { plain } from '../util/plain.ts';
import type { RawPr } from './prs.ts';

export interface HealthNotice {
  /** Dedupe key, kind-prefixed; the same key is never sent twice. */
  key: string;
  /** 'owner/repo#n': the owning thread is looked up with it. */
  pr: string;
  /** What the authoring session is told (no prefix). */
  session: string;
  /** Present: also a user-facing post in the owning thread (Main when unknown), and a PR with no live session still gets it. */
  user?: string;
}

const MIN = 60_000;
const NAMES_MAX = 8;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ms = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};
const GH_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+[\w#/-]*$/;
/** A review link from GitHub, or '' when it does not look like one. */
export const reviewLink = (u: string | undefined): string => (u && GH_URL.test(u) ? u : '');

export function healthNotices(p: RawPr, now: number, o: { githubUser: string }, tracked: boolean): HealthNotice[] {
  const out: HealthNotice[] = [];
  const pr = `${p.repo}#${p.number}`;
  const head = p.headSha;
  if (!head || p.labels?.includes('review-dismissed')) return out;
  const sha7 = head.slice(0, 7);
  const base = plain(p.baseRef ?? '', 80) || 'its base branch';
  const who = plain(o.githubUser, 40);
  const idle = (now - ms(p.updatedAt)) / MIN;

  // 1-2: a draft nobody asked a reviewer for
  if (p.isDraft && p.reviewRequestedFrom.length === 0 && ms(p.updatedAt) > 0) {
    if (idle >= 15 && idle < 180)
      out.push({
        key: `draft:${pr}@${head}`,
        pr,
        session: `${p.url} is a draft with no reviewer requested and has had no update for 15 minutes. Rules for PRs: a draft means you are still working on it. When your updates are pushed, mark it ready (gh pr ready <pr>) and request ${who}'s review (gh pr edit <pr> --add-reviewer ${who}). Automatic review runs only on ready PRs, and nobody looks at a draft. If you are done, do both now; if you are still working, you can ignore this note and finish the same way when you are done.`,
      });
    if (idle >= 180) {
      const h = Math.floor(idle / 60);
      out.push({
        key: `draft3h:${pr}@${head}`,
        pr,
        session: `${p.url} is STILL a draft with no reviewer requested, ${h} hours after its last update. Nobody reviews a draft. If your work on it is finished, mark it ready (gh pr ready <pr>) and request ${who}'s review (gh pr edit <pr> --add-reviewer ${who}) now. If you are not finished, finish and do both. If you are abandoning it, say so here.`,
        user: `⏰ [${pr}](<${p.url}>) is still a draft with no reviewer requested, ${h} hours after its last update.`,
      });
    }
  }
  if (!tracked) return out;

  // 3: conflict, once per head AND base commit (a stacked PR's base can move while its head stays put)
  if (p.mergeable === 'CONFLICTING')
    out.push({
      key: `conflict:${pr}@${head}+${p.baseOid ?? ''}`,
      pr,
      session: `${p.url} at ${sha7} conflicts with ${base}; it is not reviewed until that is resolved. Rebase onto ${base} (linear, no merge commits) and push.`,
    });
  // 4: behind, not conflicting, base without a merge queue (unknown = no notice)
  else if (p.mergeStateStatus === 'BEHIND' && p.mergeQueue === false)
    out.push({
      key: `behind:${pr}@${head}`,
      pr,
      session: `${p.url} at ${sha7} is behind ${base} and cannot be merged until it is rebased, even though it shows as ready. Rebase onto ${base} (linear, no merge commits), push with --force-with-lease, then mark it ready and re-request review (gh pr edit <pr> --add-reviewer ${who}).`,
    });
  // 5: failing CI on the head; the automated review's own checks are not CI
  const bad = [
    ...new Set(
      p.checks
        .filter(
          (c) =>
            !c.name.startsWith('automated-review') &&
            c.status === 'completed' &&
            ['failure', 'timed_out', 'startup_failure'].includes((c.conclusion ?? '').toLowerCase()),
        )
        .map((c) => plain(c.name, 60)),
    ),
  ];
  if (bad.length)
    out.push({
      key: `ci:${pr}@${head}`,
      pr,
      session: `CI failing on ${p.url} at ${sha7}: ${bad.slice(0, NAMES_MAX).join(', ')}${bad.length > NAMES_MAX ? ', ...' : ''}. Fix it and push.`,
    });
  // 6: the owner's changes-requested review, once per review
  for (const r of p.changesRequests ?? [])
    if (same(r.login, o.githubUser)) {
      const link = reviewLink(r.url);
      out.push({
        key: `changes:${r.id}`,
        pr,
        session: `${who} requested changes on ${p.url} at ${r.sha.slice(0, 7)}:${link ? ` ${link}` : ''}\nfix the requested changes`,
      });
    }
  return out;
}
