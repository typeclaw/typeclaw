import { afterEach, describe, expect, test } from 'bun:test'

import { checkFalseReceipt, checkUnpostedReviewerVerdict } from './github-false-receipt'
import {
  recordResolvedThread,
  recordReview,
  recordReviewOutput,
  recordVerifiedDismissal,
  resetReviewTurn,
} from './github-review-turn-ledger'
import { __resetReviewerRunsForTest, recordUnpostedReviewerVerdict } from './github-reviewer-runs'

const S = 'ses_fr'
const WS = 'acme/widgets'

afterEach(() => {
  resetReviewTurn(S)
  __resetReviewerRunsForTest()
})

function base(over: Partial<Parameters<typeof checkFalseReceipt>[0]> = {}): Parameters<typeof checkFalseReceipt>[0] {
  return {
    sessionId: S,
    adapter: 'github',
    workspace: WS,
    chat: 'pr:12',
    thread: null,
    text: '',
    continueAfterReply: false,
    resolveReviewThread: false,
    ...over,
  }
}

describe('checkFalseReceipt — scope gates', () => {
  test('non-github adapter is always allowed', () => {
    expect(checkFalseReceipt(base({ adapter: 'slack-bot', text: 'Approved!' })).kind).toBe('allow')
  })

  test('non-pr github chat is allowed', () => {
    expect(checkFalseReceipt(base({ chat: 'issue:12', text: 'Approved!' })).kind).toBe('allow')
  })
})

describe('checkFalseReceipt — verdict false receipts', () => {
  test('terminal "Approved" with no review this turn is BLOCKED', () => {
    expect(checkFalseReceipt(base({ text: 'Approved!' })).kind).toBe('block')
  })

  test('terminal "Approved" AFTER a real APPROVE review is allowed', async () => {
    await recordReview({ sessionId: S, workspace: WS, prNumber: 12, verdict: 'APPROVE' })
    expect(checkFalseReceipt(base({ text: 'Approved — thanks!' })).kind).toBe('allow')
  })

  test('a real REQUEST_CHANGES does not satisfy an approve claim', async () => {
    await recordReview({ sessionId: S, workspace: WS, prNumber: 12, verdict: 'REQUEST_CHANGES' })
    expect(checkFalseReceipt(base({ text: 'Approved!' })).kind).toBe('block')
  })

  test('terminal "requesting changes" with no review is BLOCKED', () => {
    expect(checkFalseReceipt(base({ text: 'Requesting changes here.' })).kind).toBe('block')
  })

  test('continue_after_reply:true downgrades a hard verdict claim to a warn', () => {
    expect(checkFalseReceipt(base({ text: 'Approved!', continueAfterReply: true })).kind).toBe('warn')
  })

  test('soft signal warns, never blocks', () => {
    expect(checkFalseReceipt(base({ text: 'looks good' })).kind).toBe('warn')
  })

  test('unrelated text is allowed', () => {
    expect(checkFalseReceipt(base({ text: 'Can you rebase onto main?' })).kind).toBe('allow')
  })
})

describe('checkUnpostedReviewerVerdict', () => {
  const owed = { sessionId: S, repo: 'Acme/Widgets', pullRequest: 12 }
  const headA = 'a'.repeat(40)
  const reply = (over: Partial<Parameters<typeof checkUnpostedReviewerVerdict>[0]> = {}) =>
    checkUnpostedReviewerVerdict({
      sessionId: S,
      adapter: 'github',
      workspace: WS,
      chat: 'pr:12',
      continueAfterReply: false,
      ...over,
    })

  test('a terminal reply while an approve verdict is unposted is refused once with its head, then allowed', () => {
    // given: the reviewer approved head A and no formal review landed
    recordUnpostedReviewerVerdict(owed, 'approve', headA)

    // when / then: the first reply is pointed at post_github_review for head A, a retry goes through
    const first = reply()
    expect(first).toContain('post_github_review')
    expect(first).toContain(headA)
    expect(reply()).toBeNull()
  })

  test('a later comment verdict on another head drops the earlier approve', () => {
    recordUnpostedReviewerVerdict(owed, 'approve', headA)

    recordUnpostedReviewerVerdict(owed, 'comment', 'b'.repeat(40))

    expect(reply()).toBeNull()
  })

  test('a formal review landed by a sibling session clears the owed verdict', async () => {
    recordUnpostedReviewerVerdict(owed, 'request-changes', headA)

    await recordReviewOutput({ sessionId: 'ses_sibling', workspace: WS, prNumber: 12, state: 'REQUEST_CHANGES' })

    expect(reply()).toBeNull()
  })

  test('a verified dismissal clears the owed verdict so the thread close-out goes out', async () => {
    recordUnpostedReviewerVerdict(owed, 'approve', headA)

    await recordVerifiedDismissal({ sessionId: S, workspace: WS, prNumber: 12 })

    expect(reply()).toBeNull()
  })

  test('a status reply that keeps the turn alive does not consume the owed verdict', () => {
    recordUnpostedReviewerVerdict(owed, 'approve', headA)

    expect(reply({ continueAfterReply: true })).toBeNull()
    expect(reply()).not.toBeNull()
  })

  test('the false-receipt check used by recovered text never consumes the owed verdict', () => {
    recordUnpostedReviewerVerdict(owed, 'approve', headA)

    expect(checkFalseReceipt(base({ text: '추가 결함은 발견하지 못했습니다.' })).kind).toBe('allow')
    expect(reply()).not.toBeNull()
  })

  test('another session or PR is not refused by the owed verdict', () => {
    recordUnpostedReviewerVerdict(owed, 'approve', headA)

    expect(reply({ sessionId: 'ses_other' })).toBeNull()
    expect(reply({ chat: 'pr:13' })).toBeNull()
  })
})

describe('checkFalseReceipt — resolve false receipts', () => {
  test('"resolved" ack in a thread without the flag is BLOCKED', () => {
    expect(checkFalseReceipt(base({ thread: '555', text: 'That resolves it, thanks!' })).kind).toBe('block')
  })

  test('"resolved" ack WITH the flag is allowed', () => {
    expect(
      checkFalseReceipt(base({ thread: '555', text: 'That resolves it, thanks!', resolveReviewThread: true })).kind,
    ).toBe('allow')
  })

  test('"resolved" ack after the thread was resolved this turn is allowed', () => {
    recordResolvedThread({ sessionId: S, workspace: WS, prNumber: 12, rootCommentId: '555' })
    expect(checkFalseReceipt(base({ thread: '555', text: 'That resolves it, thanks!' })).kind).toBe('allow')
  })

  test('a resolve claim on a PR root (no thread) is allowed (not a thread close-out)', () => {
    expect(checkFalseReceipt(base({ thread: null, text: 'That resolves it.' })).kind).toBe('allow')
  })
})
