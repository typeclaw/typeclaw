import { describe, expect, test } from 'bun:test'

import type { AgentSession } from '@/agent'

import { bodyFingerprint, type CronJobRunStats, type CronRunEntry, promptFingerprint } from './run-stats'
import {
  createCronRunMeter,
  evaluateSelfReviseSignals,
  maintenanceBackoffMs,
  maintenanceDue,
  maintenanceOutcome,
  renderMaintenancePrompt,
  type SelfReviseSignal,
} from './self-revise'

const NOW = Date.parse('2026-12-07T00:00:00Z')
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const PROMPT = 'check the feed and post new items'
const NOOP: SelfReviseSignal = { kind: 'noop-rate', rate: 1 }

function runs(count: number, entry: Partial<CronRunEntry> = {}): CronRunEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    at: NOW - (count - i) * HOUR,
    tokens: 1_000,
    calls: 5,
    noop: false,
    prompt: promptFingerprint(PROMPT),
    ...entry,
  }))
}

// An agent total that dwarfs any job's tokens, so the weekly-share signal stays quiet.
const busyAgent = async () => 1_000_000_000

async function signalKinds(stats: CronJobRunStats, agentTokensSince = busyAgent): Promise<string[]> {
  return (await evaluateSelfReviseSignals({ stats, now: NOW, agentTokensSince })).map((s) => s.kind)
}

describe('evaluateSelfReviseSignals', () => {
  test('a job with healthy runs fires no signal', async () => {
    expect(await signalKinds({ runs: runs(20) })).toEqual([])
  })

  test('no-op rate fires at 50% and not below', async () => {
    expect(await signalKinds({ runs: [...runs(10, { noop: true }), ...runs(10)] })).toEqual(['noop-rate'])
    expect(await signalKinds({ runs: [...runs(9, { noop: true }), ...runs(11)] })).toEqual([])
  })

  test('median model calls fire at 20 and not below', async () => {
    expect(await signalKinds({ runs: runs(10, { calls: 20 }) })).toEqual(['calls'])
    expect(await signalKinds({ runs: runs(10, { calls: 19 }) })).toEqual([])
  })

  test("weekly share fires at 10% of the agent's tokens and not below", async () => {
    // 10 runs x 1,000 tokens = 10,000 job tokens in the window
    expect(await signalKinds({ runs: runs(10) }, async () => 100_000)).toEqual(['weekly-share'])
    expect(await signalKinds({ runs: runs(10) }, async () => 100_001)).toEqual([])
  })

  test('weekly share names the window it actually compared', async () => {
    const stats = { runs: runs(10) }
    const signals = await evaluateSelfReviseSignals({ stats, now: NOW, agentTokensSince: async () => 10_000 })
    expect(signals).toEqual([{ kind: 'weekly-share', share: 1, hours: 10 }])
  })

  test('weekly share compares against the agent total over the same window, capped at a week', async () => {
    const windows: number[] = []
    const old = { at: NOW - 30 * 24 * HOUR, tokens: 1_000, calls: 5, noop: false, prompt: 'x' }
    await evaluateSelfReviseSignals({
      stats: { runs: [old, ...runs(5)] },
      now: NOW,
      agentTokensSince: async (since) => {
        windows.push(since)
        return 1
      },
    })
    expect(windows).toEqual([NOW - 7 * 24 * HOUR])
  })

  test('waste signals need at least five runs', async () => {
    expect(await signalKinds({ runs: runs(4, { noop: true, calls: 50 }) }, async () => 1)).toEqual([])
    expect(await signalKinds({ runs: runs(5, { noop: true, calls: 50 }) }, async () => 1)).toEqual([
      'noop-rate',
      'calls',
      'weekly-share',
    ])
  })

  test('a self-revision fires the signal for its next nine runs only', async () => {
    const revisedAt = NOW - 10 * HOUR - 1
    expect(await signalKinds({ runs: runs(20), lastSelfRevisionAt: NOW - 9 * HOUR - 1 })).toEqual(['recent-revision'])
    expect(await signalKinds({ runs: runs(20), lastSelfRevisionAt: revisedAt })).toEqual([])
  })

  test('a recent revision renders before and since numbers', async () => {
    const before = runs(6, { prompt: promptFingerprint('old prompt'), calls: 19 }).map((r) => ({
      ...r,
      at: r.at - 6 * HOUR,
    }))
    const stats = { runs: [...before, ...runs(3, { calls: 8 })], lastSelfRevisionAt: NOW - 4 * HOUR }
    const signals = await evaluateSelfReviseSignals({ stats, now: NOW, agentTokensSince: busyAgent })
    expect(signals.map((s) => s.kind)).toEqual(['recent-revision'])
    const turn = renderMaintenancePrompt('feed', [NOOP, ...signals], stats, { prompt: PROMPT }, true)
    expect(turn).toContain('6 runs, median 1000 tokens and 19 model calls per run')
    expect(turn).toContain('3 runs, median 1000 tokens and 8 model calls per run')
  })
})

describe('renderMaintenancePrompt', () => {
  test('names public/ instead of workspace/ for a job whose role cannot see workspace/', () => {
    const stats = { runs: runs(5, { noop: true }) }
    const masked = renderMaintenancePrompt('feed', [NOOP], stats, { prompt: PROMPT }, false)
    expect(masked).toContain('public/cron/feed/')
    expect(masked).not.toContain('workspace/cron/feed/')
    expect(renderMaintenancePrompt('feed', [NOOP], stats, { prompt: PROMPT }, true)).toContain('workspace/cron/feed/')
  })
})

describe('maintenanceDue', () => {
  const body = { prompt: PROMPT }
  const unchanged = (at: number, streak: number) => ({
    at,
    body: bodyFingerprint(body),
    outcome: 'unchanged' as const,
    streak,
  })

  test('needs a waste signal; a recent revision alone is not one', () => {
    expect(maintenanceDue([], { runs: [] }, body, NOW)).toBe(false)
    expect(maintenanceDue([{ kind: 'recent-revision' }], { runs: [] }, body, NOW)).toBe(false)
    expect(maintenanceDue([NOOP], { runs: [] }, body, NOW)).toBe(true)
  })

  test('waits out the daily revision limit', () => {
    expect(maintenanceDue([NOOP], { runs: [], lastSelfRevisionAt: NOW - DAY + 1 }, body, NOW)).toBe(false)
    expect(maintenanceDue([NOOP], { runs: [], lastSelfRevisionAt: NOW - DAY }, body, NOW)).toBe(true)
  })

  test('backs off after turns that changed nothing, doubling up to 14 days', () => {
    expect([1, 2, 3, 4, 5, 9].map(maintenanceBackoffMs)).toEqual([DAY, 2 * DAY, 4 * DAY, 8 * DAY, 14 * DAY, 14 * DAY])
    const stats = (streak: number, ago: number) => ({ runs: [], maintenance: unchanged(NOW - ago, streak) })
    expect(maintenanceDue([NOOP], stats(1, DAY - 1), body, NOW)).toBe(false)
    expect(maintenanceDue([NOOP], stats(1, DAY), body, NOW)).toBe(true)
    expect(maintenanceDue([NOOP], stats(3, 4 * DAY - 1), body, NOW)).toBe(false)
    expect(maintenanceDue([NOOP], stats(3, 4 * DAY), body, NOW)).toBe(true)
  })

  test('a changed body starts over', () => {
    const stats = { runs: [], maintenance: unchanged(NOW, 4) }
    expect(maintenanceDue([NOOP], stats, { prompt: 'another prompt' }, NOW)).toBe(true)
  })
})

describe('maintenanceOutcome', () => {
  const before = { prompt: PROMPT }
  const gated = { prompt: PROMPT, check: ['sh', '-c', 'a.sh'] }
  const live = { ok: true, live: true }

  test('names what actually changed', () => {
    expect(maintenanceOutcome(before, before, live)).toBe('unchanged')
    expect(maintenanceOutcome(before, gated, live)).toBe('check-installed')
    expect(maintenanceOutcome(gated, { ...gated, check: ['sh', '-c', 'b.sh'] }, live)).toBe('check-updated')
    expect(maintenanceOutcome(gated, before, live)).toBe('check-removed')
    expect(maintenanceOutcome(before, { prompt: 'shorter' }, live)).toBe('prompt-only')
  })

  test('an edit the scheduler never loaded did not take effect', () => {
    expect(maintenanceOutcome(before, gated, { ok: true, live: false })).toBe('not-activated')
  })

  test('a failed turn that changed nothing is a failure; a removed job is unchanged', () => {
    expect(maintenanceOutcome(before, before, { ok: false, live: true })).toBe('failed')
    expect(maintenanceOutcome(before, undefined, live)).toBe('unchanged')
  })
})

describe('createCronRunMeter', () => {
  test('sums assistant usage and counts a run with no effect tool as a no-op', () => {
    const { session, emit } = fakeSession()
    const meter = createCronRunMeter()
    const stop = meter.observe(session)
    emit(assistantEnd(300))
    emit({ type: 'tool_execution_end', toolName: 'bash', isError: false })
    emit({ type: 'tool_execution_end', toolName: 'channel_send', isError: true })
    emit(assistantEnd(200))
    expect(meter.result()).toEqual({ tokens: 500, calls: 2, noop: true })

    emit({ type: 'tool_execution_end', toolName: 'channel_send', isError: false })
    expect(meter.result().noop).toBe(false)

    stop()
    emit(assistantEnd(1_000))
    expect(meter.result().tokens).toBe(500)
  })
})

function fakeSession(): { session: AgentSession; emit: (event: unknown) => void } {
  const listeners = new Set<(event: unknown) => void>()
  const session = {
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as AgentSession
  return { session, emit: (event) => listeners.forEach((listener) => listener(event)) }
}

function assistantEnd(totalTokens: number): unknown {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      usage: { input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens, cost: { total: 0 } },
    },
  }
}
