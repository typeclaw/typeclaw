import { afterEach, expect, test } from 'bun:test'

import {
  __resetReviewerRunsForTest,
  __reviewerRunCountForTest,
  hasReviewerRun,
  recordReviewerRun,
} from './github-reviewer-runs'

const DAY_MS = 24 * 60 * 60_000
const head = 'a'.repeat(40)

afterEach(() => __resetReviewerRunsForTest())

test('a run covers its PR head case-insensitively and nothing else', () => {
  recordReviewerRun({ repo: 'Acme/Widgets', pullRequest: 7, headSha: head.toUpperCase() }, 0)

  expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 7, headSha: head }, 1)).toBe(true)
  expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 7, headSha: 'b'.repeat(40) }, 1)).toBe(false)
  expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 8, headSha: head }, 1)).toBe(false)
})

test('a run expires after a day', () => {
  recordReviewerRun({ repo: 'acme/widgets', pullRequest: 7, headSha: head }, 0)

  expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 7, headSha: head }, DAY_MS)).toBe(false)
})

test('recording on one PR reclaims expired runs of PRs never revisited', () => {
  // given: a run on PR 7 that has expired
  recordReviewerRun({ repo: 'acme/widgets', pullRequest: 7, headSha: head }, 0)

  // when: reviews continue on another PR
  recordReviewerRun({ repo: 'acme/widgets', pullRequest: 8, headSha: head }, DAY_MS)

  // then: only the live run remains
  expect(__reviewerRunCountForTest()).toBe(1)
})
