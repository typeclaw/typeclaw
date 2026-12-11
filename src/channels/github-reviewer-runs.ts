import { canonicalGithubRepo } from './github-repo'

// Heads a `reviewer` subagent finished reviewing, per PR. `post_github_review`
// reads this so a verdict is backed by a reviewer run on the head it covers
// instead of the parent session's own skim of the diff. Process-local: after a
// restart the parent re-runs the reviewer, which is the documented flow anyway.

const RUN_TTL_MS = 24 * 60 * 60_000

const finishedAtByRun = new Map<string, number>()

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

function runKey(key: { repo: string; pullRequest: number; headSha: string }): string {
  return `${canonicalGithubRepo(key.repo)}#${key.pullRequest}@${key.headSha.toLowerCase()}`
}

export function __reviewerRunCountForTest(): number {
  return finishedAtByRun.size
}

export function __resetReviewerRunsForTest(): void {
  finishedAtByRun.clear()
}
