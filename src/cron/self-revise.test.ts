import { describe, expect, test } from 'bun:test'

import type { AgentSession } from '@/agent'

import { type CronJobRunStats, type CronRunEntry, promptFingerprint } from './run-stats'
import { createCronRunMeter, evaluateSelfReviseSignals, renderSelfReviseBlock } from './self-revise'

const NOW = Date.parse('2026-12-07T00:00:00Z')
const HOUR = 60 * 60 * 1000
const PROMPT = 'check the feed and post new items'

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
  test('a job with healthy runs fires no signal and renders no block', async () => {
    const stats = { runs: runs(20) }
    const signals = await evaluateSelfReviseSignals({ stats, now: NOW, agentTokensSince: busyAgent })
    expect(signals).toEqual([])
    expect(renderSelfReviseBlock('feed', signals, stats, { prompt: PROMPT }, true)).toBeUndefined()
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
    expect(renderSelfReviseBlock('feed', signals, stats, { prompt: PROMPT }, true)).toContain(
      "of the agent's tokens over the last 10 hours",
    )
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
    const block = renderSelfReviseBlock('feed', signals, stats, { prompt: PROMPT }, true)
    expect(block).toContain('6 runs, median 1000 tokens and 19 model calls per run')
    expect(block).toContain('3 runs, median 1000 tokens and 8 model calls per run')
    expect(block).toContain('workspace/cron/feed/')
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

describe('renderSelfReviseBlock check guidance', () => {
  test('suggests adding a check only to a job that has none', async () => {
    const stats = { runs: runs(10, { noop: true }) }
    const signals = await evaluateSelfReviseSignals({ stats, now: NOW, agentTokensSince: busyAgent })

    const plain = renderSelfReviseBlock('feed', signals, stats, { prompt: PROMPT }, true)
    const gated = renderSelfReviseBlock('feed', signals, stats, { prompt: PROMPT, check: ['sh', '-c', 'x.sh'] }, true)

    expect(plain).toContain('"check": ["sh", "-c", "workspace/cron/feed/check.sh"]')
    expect(gated).not.toContain('"check": [')
  })

  test('a job whose role cannot see workspace/ keeps data in public/ and its logic inline', async () => {
    const stats = { runs: runs(10, { noop: true }) }
    const signals = await evaluateSelfReviseSignals({ stats, now: NOW, agentTokensSince: busyAgent })

    const plain = renderSelfReviseBlock('feed', signals, stats, { prompt: PROMPT }, false)
    const gated = renderSelfReviseBlock('feed', signals, stats, { prompt: PROMPT, check: ['sh', '-c', 'x'] }, false)

    expect(plain).toContain('`public/cron/feed/`')
    expect(plain).toContain('"check": ["sh", "-c", "<commands>"]')
    for (const block of [plain, gated]) {
      expect(block).not.toContain('workspace/')
      expect(block).not.toContain('.sh')
    }
  })
})
