import { canonicalGithubRepo } from './github-repo'

// Heads a `reviewer` subagent finished reviewing, per PR. `post_github_review`
// reads this so a verdict is backed by a reviewer run on the head it covers
// instead of the parent session's own skim of the diff. Process-local: after a
// restart the parent re-runs the reviewer, which is the documented flow anyway.

const RUN_TTL_MS = 24 * 60 * 60_000

const finishedAtByRun = new Map<string, number>()

export type DecisiveReviewerVerdict = 'approve' | 'request-changes'
export type UnpostedReviewerVerdict = { verdict: DecisiveReviewerVerdict; headSha: string }

// A decisive reviewer verdict the spawning session has not posted yet. Posting
// an `approve` as a plain PR comment left PRs with no review state until a human
// asked again, so a flat reply on that PR is refused once while one is pending.
const unpostedVerdicts = new Map<string, UnpostedReviewerVerdict & { recordedAt: number }>()

export function recordReviewerRun(
  key: { repo: string; pullRequest: number; headSha: string },
  now: number = Date.now(),
): void {
  for (const [run, finishedAt] of finishedAtByRun) {
    if (now - finishedAt >= RUN_TTL_MS) finishedAtByRun.delete(run)
  }
  finishedAtByRun.set(runKey(key), now)
}

export function hasReviewerRun(
  key: { repo: string; pullRequest: number; headSha: string },
  now: number = Date.now(),
): boolean {
  const finishedAt = finishedAtByRun.get(runKey(key))
  return finishedAt !== undefined && now - finishedAt < RUN_TTL_MS
}

// The session's latest reviewer verdict on the PR supersedes any earlier one: a
// `comment` verdict owes no formal review, so it drops a pending one from an
// earlier head instead of leaving that verdict to be posted on the wrong head.
export function recordUnpostedReviewerVerdict(
  key: { sessionId: string; repo: string; pullRequest: number },
  verdict: DecisiveReviewerVerdict | 'comment',
  headSha: string,
  now: number = Date.now(),
): void {
  for (const [pending, { recordedAt }] of unpostedVerdicts) {
    if (now - recordedAt >= RUN_TTL_MS) unpostedVerdicts.delete(pending)
  }
  if (verdict === 'comment') unpostedVerdicts.delete(unpostedKey(key))
  else unpostedVerdicts.set(unpostedKey(key), { verdict, headSha: headSha.toLowerCase(), recordedAt: now })
}

// A formal review or dismissal on the PR, from any session, discharges every
// session's pending verdict for it.
export function clearUnpostedReviewerVerdicts(key: { repo: string; pullRequest: number }): void {
  const suffix = `::${prKey(key)}`
  for (const pending of unpostedVerdicts.keys()) {
    if (pending.endsWith(suffix)) unpostedVerdicts.delete(pending)
  }
}

// Returns and forgets the pending verdict, so the refusal it backs fires once:
// when `post_github_review` itself refuses the verdict, the reply still goes out.
export function takeUnpostedReviewerVerdict(
  key: { sessionId: string; repo: string; pullRequest: number },
  now: number = Date.now(),
): UnpostedReviewerVerdict | undefined {
  const k = unpostedKey(key)
  const pending = unpostedVerdicts.get(k)
  unpostedVerdicts.delete(k)
  if (pending === undefined || now - pending.recordedAt >= RUN_TTL_MS) return undefined
  return { verdict: pending.verdict, headSha: pending.headSha }
}

function runKey(key: { repo: string; pullRequest: number; headSha: string }): string {
  return `${canonicalGithubRepo(key.repo)}#${key.pullRequest}@${key.headSha.toLowerCase()}`
}

function unpostedKey(key: { sessionId: string; repo: string; pullRequest: number }): string {
  return `${key.sessionId}::${prKey(key)}`
}

function prKey(key: { repo: string; pullRequest: number }): string {
  return `${canonicalGithubRepo(key.repo)}#${key.pullRequest}`
}

export function __reviewerRunCountForTest(): number {
  return finishedAtByRun.size
}

export function __resetReviewerRunsForTest(): void {
  finishedAtByRun.clear()
  unpostedVerdicts.clear()
}
