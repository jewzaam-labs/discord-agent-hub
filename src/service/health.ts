// PR health notices for the authoring agent (the port of the laptop's pr-review-notify.ps1): draft left alone, conflict, behind, failing CI,
// owner's changes-requested review. Pure: the feed asks per PR, the hub delivers and dedupes by `key`. Session texts are hub text only:
// no check name, branch name or any other free text from GitHub is interpolated. What is: the PR link (rebuilt from the validated repo
// and number, never taken from GitHub), 7-hex commit ids (validated), the owner login (hub config) and a review link that matches
// GH_URL (no whitespace or free text can pass it).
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
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ms = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};
const REPO = /^[\w.-]+\/[\w.-]+$/;
const HEX = /^[0-9a-f]{7,64}$/i;
const GH_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+[\w#/-]*$/;
/** A review link from GitHub, or '' when it does not look like one. */
export const reviewLink = (u: string | undefined): string => (u && GH_URL.test(u) ? u : '');

/** The PR link rebuilt from its repo and number (never GitHub's url field); '' when repo or number do not look right. */
export const prUrl = (p: { repo: string; number: number }): string =>
  REPO.test(p.repo) && Number.isInteger(p.number) ? `https://github.com/${p.repo}/pull/${p.number}` : '';

/** The agent-state flow: the PR carries an `agent/*` label (working, question or done). A draft is normal there. */
export const isAgentFlowPr = (p: { labels?: string[] }): boolean => !!p.labels?.some((l) => l.startsWith('agent/'));

export function healthNotices(
  p: RawPr,
  now: number,
  o: { githubUser: string; agentUser: string },
  tracked: boolean,
): HealthNotice[] {
  const out: HealthNotice[] = [];
  // Only the authoring agent's own PRs: the texts tell the session to rebase, force-push, mark ready; a missing author fails closed.
  if (!p.author || !same(p.author, o.agentUser)) return out;
  const pr = `${p.repo}#${p.number}`;
  const head = p.headSha;
  // Dismissed PRs still get health notices: dismiss only keeps the automated review off.
  if (!head) return out;
  const url = prUrl(p);
  if (!url || !HEX.test(head)) return out;
  const sha7 = head.slice(0, 7);
  const who = plain(o.githubUser, 40);
  const idle = (now - ms(p.updatedAt)) / MIN;

  // 1-2: a draft nobody asked a reviewer for
  // An agent/* label means the agent-state flow: a draft is normal there (agent/working) and the review notices drive the next step.
  if (p.isDraft && p.reviewRequestedFrom.length === 0 && ms(p.updatedAt) > 0 && !isAgentFlowPr(p)) {
    if (idle >= 15 && idle < 180)
      out.push({
        key: `draft:${pr}@${head}`,
        pr,
        session: `${url} is a draft with no reviewer requested and has had no update for 15 minutes. Rules for PRs: a draft means you are still working on it. When your updates are pushed, mark it ready (gh pr ready <pr>) and request ${who}'s review (gh pr edit <pr> --add-reviewer ${who}). Automatic review runs only on ready PRs, and nobody looks at a draft. If you are done, do both now; if you are still working, you can ignore this note and finish the same way when you are done.`,
      });
    if (idle >= 180) {
      const h = Math.floor(idle / 60);
      out.push({
        key: `draft3h:${pr}@${head}`,
        pr,
        session: `${url} is STILL a draft with no reviewer requested, ${h} hours after its last update. Nobody reviews a draft. If your work on it is finished, mark it ready (gh pr ready <pr>) and request ${who}'s review (gh pr edit <pr> --add-reviewer ${who}) now. If you are not finished, finish and do both. If you are abandoning it, say so here.`,
        user: `⏰ [${pr}](<${url}>) is still a draft with no reviewer requested, ${h} hours after its last update.`,
      });
    }
  }
  if (!tracked) return out;

  // 3: conflict, once per head AND base commit (a stacked PR's base can move while its head stays put)
  if (p.mergeable === 'CONFLICTING')
    out.push({
      key: `conflict:${pr}@${head}+${p.baseOid ?? ''}`,
      pr,
      session: `${url} at ${sha7} conflicts with its base branch; it is not reviewed until that is resolved. Rebase onto the base branch (linear, no merge commits) and push.`,
    });
  // 4: behind, not conflicting, base without a merge queue (unknown = no notice)
  else if (p.mergeStateStatus === 'BEHIND' && p.mergeQueue === false)
    out.push({
      key: `behind:${pr}@${head}`,
      pr,
      session: `${url} at ${sha7} is behind its base branch and cannot be merged until it is rebased, even though it shows as ready. Rebase onto the base branch (linear, no merge commits), push with --force-with-lease, then mark it ready and re-request review (gh pr edit <pr> --add-reviewer ${who}).`,
    });
  // 5: failing CI on the head; the automated review's own checks are not CI. Check names are external text: never put into a session text.
  const bad = p.checks.some(
    (c) =>
      !c.name.startsWith('automated-review') &&
      c.status === 'completed' &&
      ['failure', 'timed_out', 'startup_failure'].includes((c.conclusion ?? '').toLowerCase()),
  );
  if (bad)
    out.push({
      key: `ci:${pr}@${head}`,
      pr,
      session: `CI failing on ${url} at ${sha7}. Run \`gh pr checks ${url}\`, fix it and push.`,
    });
  // 6: the owner's changes-requested review, once per review
  for (const r of p.changesRequests ?? [])
    if (same(r.login, o.githubUser)) {
      const link = reviewLink(r.url);
      out.push({
        key: `changes:${r.id}`,
        pr,
        session: `${who} requested changes on ${url}${HEX.test(r.sha) ? ` at ${r.sha.slice(0, 7)}` : ''}:${link ? ` ${link}` : ''}\nfix the requested changes`,
      });
    }
  return out;
}
