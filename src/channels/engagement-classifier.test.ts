import { describe, expect, test } from 'bun:test'

import type { ClassifierContext, ClassifierResult } from '@earendil-works/pi-ai'

import type { ClassifierStatus } from '@/config/config'
import type { ModelRef } from '@/config/providers'

import {
  buildEngagementClassifierContext,
  CLASSIFIER_CALLS_PER_HOUR,
  CLASSIFIER_DEADLINE_MS,
  ClassifierBudget,
  createEngagementClassifier,
  type ClassifierRuntime,
  type EngagementClassifierDeps,
} from './engagement-classifier'

const HOUR = 60 * 60 * 1000
const LUNA = 'openai/gpt-6-luna' as ModelRef
const JEV = 'typesafe/jev-latest' as ModelRef
const ENABLED: ClassifierStatus = { kind: 'enabled', refs: [LUNA] }

function result(over: Partial<ClassifierResult>): ClassifierResult {
  return {
    api: 'openai-decisions',
    provider: 'openai',
    model: 'gpt-6-luna',
    answers: {},
    stopReason: 'stop',
    timestamp: 0,
    ...over,
  } as ClassifierResult
}

function shouldAct(...probabilities: number[]): ClassifierResult {
  return result({
    answers: Object.fromEntries(
      probabilities.map((probability, i) => [`shouldAct${i}`, { type: 'bool', probability }]),
    ),
  })
}

type Call = { provider: string; id: string; context: ClassifierContext; signal: AbortSignal | undefined }

function fakeRuntime(replies: Record<string, ClassifierResult | 'missing' | 'hang'>): {
  runtime: ClassifierRuntime
  calls: Call[]
  called: Promise<void>
} {
  const calls: Call[] = []
  let markCalled!: () => void
  const called = new Promise<void>((resolve) => (markCalled = resolve))
  const runtime: ClassifierRuntime = {
    getModelOfType: (_type, provider, id) =>
      replies[`${provider}/${id}`] === 'missing' ? undefined : ({ provider, id } as never),
    classify: (model, context, options) => {
      const { provider, id } = model as unknown as { provider: string; id: string }
      calls.push({ provider, id, context, signal: options?.signal })
      markCalled()
      const reply = replies[`${provider}/${id}`]
      if (reply === 'hang') return new Promise(() => {})
      return Promise.resolve(reply as ClassifierResult)
    },
  }
  return { runtime, calls, called }
}

// A manual timer: tests fire the deadline explicitly instead of waiting on real time.
function manualTimer(): { setTimer: EngagementClassifierDeps['setTimer']; fire: () => void; delays: number[] } {
  let pending: (() => void) | undefined
  const delays: number[] = []
  return {
    delays,
    setTimer: (fn, ms) => {
      pending = fn
      delays.push(ms)
      return () => {
        pending = undefined
      }
    },
    fire: () => pending?.(),
  }
}

function classifierWith(
  status: ClassifierStatus,
  runtime: ClassifierRuntime,
  timer = manualTimer(),
): ReturnType<typeof createEngagementClassifier> {
  return createEngagementClassifier({ status: () => status, runtime: async () => runtime, setTimer: timer.setTimer })
}

const context = buildEngagementClassifierContext({
  agentName: 'tracker',
  aliases: [],
  conversation: [],
  newMessages: [{ name: 'Bob', text: '저는 로그인 오류 수정 진행 중이에요' }],
})

describe('buildEngagementClassifierContext', () => {
  test('keeps the most recent lines, caps each by code point, and carries display names only', () => {
    // given
    const longKorean = '가'.repeat(900)
    const conversation = Array.from({ length: 20 }, (_, i) => ({
      author: i % 2 === 0 ? ('other' as const) : ('agent' as const),
      name: i % 2 === 0 ? 'Alice' : 'tracker',
      text: `line ${i}`,
    }))
    const newMessages = Array.from({ length: 12 }, (_, i) => ({ name: 'Bob', text: i === 11 ? longKorean : `m${i}` }))

    // when
    const built = buildEngagementClassifierContext({
      agentName: 'tracker',
      aliases: ['트래커'],
      conversation,
      newMessages,
    })

    // then
    const state = built.state as {
      agent: { name: string; alsoCalled: string[] }
      conversation: { author: string; name: string; text: string }[]
      newMessages: { name: string; text: string }[]
    }
    expect(state.agent).toEqual({ name: 'tracker', alsoCalled: ['트래커'] })
    expect(state.conversation).toHaveLength(12)
    expect(state.conversation[0]!.text).toBe('line 8')
    expect(state.conversation.at(-1)!.text).toBe('line 19')
    expect(state.newMessages).toHaveLength(10)
    expect(state.newMessages[0]!.text).toBe('m2')
    expect([...state.newMessages.at(-1)!.text].length).toBeLessThanOrEqual(801)
    expect(Object.keys(state.newMessages[0]!)).toEqual(['name', 'text'])
    expect(Object.keys(built.questions)).toHaveLength(10)
    expect(Object.values(built.questions).every((q) => q.type === 'bool')).toBe(true)
  })
})

describe('ClassifierBudget', () => {
  test('allows the hourly quota per room, reports the first denial once, and frees slots as the window slides', () => {
    // given
    let now = 0
    const budget = new ClassifierBudget(() => now)

    // when / then
    for (let i = 0; i < CLASSIFIER_CALLS_PER_HOUR; i++) expect(budget.tryTake('room-a')).toEqual({ ok: true })
    expect(budget.tryTake('room-a')).toEqual({ ok: false, firstDenial: true })
    expect(budget.tryTake('room-a')).toEqual({ ok: false, firstDenial: false })
    expect(budget.tryTake('room-b')).toEqual({ ok: true })
    now = HOUR
    expect(budget.tryTake('room-a')).toEqual({ ok: true })
  })
})

describe('createEngagementClassifier', () => {
  test('is enabled only when the classifier status is enabled', () => {
    const { runtime } = fakeRuntime({})
    expect(classifierWith(ENABLED, runtime).enabledFor(undefined)).toBe(true)
    expect(classifierWith({ kind: 'disabled' }, runtime).enabledFor(undefined)).toBe(false)
    expect(classifierWith({ kind: 'unset' }, runtime).enabledFor(undefined)).toBe(false)
  })

  test('returns the shouldAct probability with no retries and the stage deadline as the request timeout', async () => {
    // given
    const { runtime, calls } = fakeRuntime({ 'openai/gpt-6-luna': shouldAct(0.83) })
    const timer = manualTimer()

    // when
    const verdict = await classifierWith(ENABLED, runtime, timer).classify(undefined, context)

    // then
    expect(verdict).toEqual({ kind: 'score', probabilities: [0.83], ref: 'openai/gpt-6-luna' })
    expect(calls).toHaveLength(1)
    expect(timer.delays).toEqual([CLASSIFIER_DEADLINE_MS])
  })

  test('returns one probability per new message and rejects a partial answer as malformed', async () => {
    // given
    const burst = buildEngagementClassifierContext({
      agentName: 'tracker',
      aliases: [],
      conversation: [],
      newMessages: [
        { name: 'peer-bot', text: 'deploy finished' },
        { name: 'Bob', text: '저는 로그인 오류 수정 진행 중이에요' },
      ],
    })
    const full = fakeRuntime({ [LUNA]: shouldAct(0.1, 0.9) })
    const partial = fakeRuntime({ [LUNA]: shouldAct(0.9) })

    // when
    const verdict = await classifierWith(ENABLED, full.runtime).classify(undefined, burst)
    const partialVerdict = await classifierWith(ENABLED, partial.runtime).classify(undefined, burst)

    // then
    expect(verdict).toEqual({ kind: 'score', probabilities: [0.1, 0.9], ref: LUNA })
    expect(partialVerdict).toMatchObject({ kind: 'failure', reason: 'malformed' })
  })

  test('falls through the chain on an error result or a missing model', async () => {
    const chain: ClassifierStatus = { kind: 'enabled', refs: [LUNA, JEV] }

    const errored = fakeRuntime({
      [LUNA]: result({ stopReason: 'error', errorMessage: 'quota' }),
      [JEV]: shouldAct(0.2),
    })
    expect(await classifierWith(chain, errored.runtime).classify(undefined, context)).toEqual({
      kind: 'score',
      probabilities: [0.2],
      ref: JEV,
    })
    expect(errored.calls.map((c) => `${c.provider}/${c.id}`)).toEqual([LUNA, JEV])

    const missing = fakeRuntime({ [LUNA]: 'missing', [JEV]: shouldAct(0.9) })
    expect(await classifierWith(chain, missing.runtime).classify(undefined, context)).toEqual({
      kind: 'score',
      probabilities: [0.9],
      ref: JEV,
    })
    expect(missing.calls.map((c) => `${c.provider}/${c.id}`)).toEqual([JEV])
  })

  test('reports failures as values instead of throwing', async () => {
    const errored = fakeRuntime({ 'openai/gpt-6-luna': result({ stopReason: 'error', errorMessage: 'quota' }) })
    expect(await classifierWith(ENABLED, errored.runtime).classify(undefined, context)).toMatchObject({
      kind: 'failure',
      reason: 'error',
    })

    const aborted = fakeRuntime({ 'openai/gpt-6-luna': result({ stopReason: 'aborted' }) })
    expect(await classifierWith(ENABLED, aborted.runtime).classify(undefined, context)).toMatchObject({
      kind: 'failure',
      reason: 'aborted',
    })

    const malformed = fakeRuntime({ 'openai/gpt-6-luna': result({ answers: {} }) })
    expect(await classifierWith(ENABLED, malformed.runtime).classify(undefined, context)).toMatchObject({
      kind: 'failure',
      reason: 'malformed',
    })

    const throwing: ClassifierRuntime = {
      getModelOfType: () => ({}) as never,
      classify: () => Promise.reject(new Error('boom')),
    }
    expect(await classifierWith(ENABLED, throwing).classify(undefined, context)).toMatchObject({
      kind: 'failure',
      reason: 'error',
    })

    expect(await classifierWith({ kind: 'disabled' }, errored.runtime).classify(undefined, context)).toEqual({
      kind: 'failure',
      reason: 'disabled',
    })
  })

  test('gives up at the deadline and aborts the provider request even if it never settles', async () => {
    // given
    const { runtime, calls, called } = fakeRuntime({ 'openai/gpt-6-luna': 'hang' })
    const timer = manualTimer()
    const pending = classifierWith(ENABLED, runtime, timer).classify(undefined, context)
    await called

    // when
    timer.fire()

    // then
    expect(await pending).toMatchObject({ kind: 'failure', reason: 'timeout' })
    expect(calls[0]!.signal?.aborted).toBe(true)
  })

  test('gives up at the deadline while the runtime is still being acquired', async () => {
    // given
    const timer = manualTimer()
    let classifyCalls = 0
    const runtime: ClassifierRuntime = {
      getModelOfType: () => ({}) as never,
      classify: () => {
        classifyCalls++
        return Promise.resolve(shouldAct(0.9))
      },
    }
    let releaseRuntime!: (r: ClassifierRuntime) => void
    const classifier = createEngagementClassifier({
      status: () => ENABLED,
      runtime: () => new Promise<ClassifierRuntime>((resolve) => (releaseRuntime = resolve)),
      setTimer: timer.setTimer,
    })
    const pending = classifier.classify(undefined, context)
    await Promise.resolve()

    // when
    timer.fire()

    // then
    expect(await pending).toMatchObject({ kind: 'failure', reason: 'timeout' })
    releaseRuntime(runtime)
    await Promise.resolve()
    expect(classifyCalls).toBe(0)
  })

  test('fails as an error when no authenticated runtime is available', async () => {
    const classifier = createEngagementClassifier({
      status: () => ENABLED,
      runtime: async () => undefined,
      setTimer: manualTimer().setTimer,
    })

    expect(await classifier.classify(undefined, context)).toEqual({ kind: 'failure', reason: 'error', ref: LUNA })
  })

  test('an outer abort ends the call as aborted', async () => {
    const { runtime, calls, called } = fakeRuntime({ 'openai/gpt-6-luna': 'hang' })
    const outer = new AbortController()
    const pending = classifierWith(ENABLED, runtime).classify(undefined, context, outer.signal)
    await called

    outer.abort()

    expect(await pending).toMatchObject({ kind: 'failure', reason: 'aborted' })
    expect(calls[0]!.signal?.aborted).toBe(true)
  })
})
