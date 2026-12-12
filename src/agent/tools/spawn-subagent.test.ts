import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'

import {
  createReviewerSubagent,
  type ReviewerPayload,
  reviewerPayloadSchema,
} from '@/bundled-plugins/reviewer/reviewer'
import { githubReviewChecks, type ReviewCheckOutcome, type ReviewCheckPublisher } from '@/channels/github-review-check'
import {
  forgetGithubReviewRound,
  promoteGithubReviewRound,
  registerGithubReviewRound,
} from '@/channels/github-review-verdict-coordinator'
import {
  __resetReviewerRunsForTest,
  hasReviewerRun,
  takeUnpostedReviewerVerdict,
} from '@/channels/github-reviewer-runs'
import type { PermissionService } from '@/permissions'
import { createStream } from '@/stream'

import type { AgentSession } from '../index'
import { LiveSubagentRegistry } from '../live-subagents'
import type { SessionOrigin } from '../session-origin'
import { createSubagentConsumer, INCOMPLETE_REVIEW_VERDICT, SubagentCoalescer } from '../subagents'
import type {
  CreateSessionForSubagent,
  CreateSessionForSubagentOptions,
  Subagent,
  SubagentRegistry,
} from '../subagents'
import { resolveTodoScope } from '../todo/scope'
import { type Todo, todoContentPath, writeTodos } from '../todo/store'
import { createSpawnSubagentTool, resolveSpawnMode, SPAWN_TODO_REMINDER } from './spawn-subagent'
import { createSubagentCancelTool } from './subagent-cancel'

const ctx = {} as Parameters<ReturnType<typeof createSpawnSubagentTool>['execute']>[4]

type StubSession = AgentSession & { emit: (event: unknown) => void; abortCount: { n: number } }

function stubSession(): StubSession {
  const calls = { prompt: [] as string[], disposed: 0, abortCount: { n: 0 } }
  const listeners = new Set<(event: unknown) => void>()
  const session = {
    prompt: async (text: string) => {
      calls.prompt.push(text)
      await new Promise((r) => setImmediate(r))
    },
    dispose: () => {
      calls.disposed += 1
    },
    subscribe: (l: (event: unknown) => void) => {
      listeners.add(l)
      return () => {
        listeners.delete(l)
      }
    },
    abort: async () => {
      calls.abortCount.n += 1
    },
    emit: (event: unknown) => {
      for (const l of listeners) l(event)
    },
    abortCount: calls.abortCount,
  } as unknown as StubSession
  return session
}

function emittingSession(emitOnPrompt: () => unknown): StubSession {
  const session = stubSession()
  const orig = session.prompt.bind(session)
  session.prompt = async (text: string) => {
    const event = emitOnPrompt()
    if (event !== undefined) session.emit(event)
    await orig(text)
  }
  return session
}

function makeRegistry(overrides: Record<string, Subagent<unknown>> = {}): SubagentRegistry {
  const publicSub: Subagent<unknown> = { systemPrompt: 'You are public.', visibility: 'public' }
  const internalSub: Subagent<unknown> = { systemPrompt: 'You are internal.' }
  return {
    explorer: publicSub,
    'memory-logger': internalSub,
    ...overrides,
  }
}

function reviewerRegistry(): { reviewer: Subagent<ReviewerPayload>; registry: SubagentRegistry } {
  const pluginReviewer = createReviewerSubagent()
  const reviewer: Subagent<ReviewerPayload> = {
    systemPrompt: pluginReviewer.systemPrompt,
    visibility: pluginReviewer.visibility,
    profile: pluginReviewer.profile,
    payloadSchema: pluginReviewer.payloadSchema,
    inFlightKey: pluginReviewer.inFlightKey,
  }
  return { reviewer, registry: { reviewer } }
}

function fixedSpawn(opts: {
  createSession: CreateSessionForSubagent
  registry?: SubagentRegistry
  permissions?: PermissionService
  parentSessionId?: string
}) {
  const registry = opts.registry ?? makeRegistry()
  const liveRegistry = new LiveSubagentRegistry()
  let counter = 0
  const tool = createSpawnSubagentTool({
    registry,
    liveRegistry,
    createSessionForSubagent: opts.createSession,
    agentDir: '/agent',
    parentSessionId: opts.parentSessionId ?? 'ses_parent',
    getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
    generateTaskId: () => {
      counter += 1
      return `bg_test${counter}`
    },
    now: () => 1_000,
    stream: createStream(),
  })
  return { tool, liveRegistry, registry }
}

describe('createSpawnSubagentTool — visibility gate', () => {
  test('an explicit review skill reaches the trusted fresh-session prefix through the public spawn tool', async () => {
    const { tools: _tools, customTools: _customTools, ...reviewer } = createReviewerSubagent()
    const created = Promise.withResolvers<CreateSessionForSubagentOptions | undefined>()
    const session = emittingSession(() => ({
      type: 'message_end',
      message: { role: 'assistant', content: '<review><summary>Checked</summary><verdict>approve</verdict></review>' },
    }))
    const { tool } = fixedSpawn({
      registry: { reviewer },
      createSession: async (_subagent, options) => {
        created.resolve(options)
        return session
      },
    })

    await tool.execute(
      'call_skill',
      { subagent_type: 'reviewer', prompt: '변경 사항을 검토해 주세요.', review_skill: 'code-review' },
      undefined,
      undefined,
      ctx,
    )
    const options = await created.promise

    expect(options?.systemPromptOverride).toContain('## Preloaded review skill: code-review')
    expect(options?.name).toBe('reviewer')
  })

  test.each([
    { subagent_type: 'explorer', review_skill: 'code-review' },
    { subagent_type: 'reviewer', review_skill: 'unknown-review-skill' },
  ])(
    'rejects invalid explicit skill selection before session creation: $subagent_type/$review_skill',
    async (selection) => {
      let creations = 0
      const { reviewer } = reviewerRegistry()
      const { tool } = fixedSpawn({
        registry: { ...makeRegistry(), reviewer },
        createSession: async () => {
          creations++
          return stubSession()
        },
      })

      const result = await tool.execute(
        'call_invalid_skill',
        { ...selection, prompt: 'Review this task.' },
        undefined,
        undefined,
        ctx,
      )

      expect(result.details).toMatchObject({ ok: false })
      expect(creations).toBe(0)
    },
  )

  test('public subagent (explorer) spawns successfully', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'find X', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )
    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('sync')
  })

  test('internal subagent (memory-logger) is rejected as unknown', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      {
        subagent_type: 'memory-logger',
        prompt: 'consolidate',
      },
      undefined,
      undefined,
      ctx,
    )
    const details = result.details as { ok: boolean; error?: string }
    expect(details.ok).toBe(false)
    expect(details.error).toContain('Unknown subagent: memory-logger')
  })

  test('unknown subagent error does NOT leak internal subagent names', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      {
        subagent_type: 'memory-logger',
        prompt: 'consolidate',
      },
      undefined,
      undefined,
      ctx,
    )
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).not.toContain('memory-logger\b')
    expect(text).toContain('Available: explorer')
  })

  test('empty public-subagent set surfaces "(none)" in error', async () => {
    const internalOnly: SubagentRegistry = {
      'memory-logger': { systemPrompt: 'internal' },
    }
    const session = stubSession()
    const { tool } = fixedSpawn({ createSession: async () => session, registry: internalOnly })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('Available: (none)')
  })
})

describe('createSpawnSubagentTool — GitHub review-round carrier gate', () => {
  const round = () => ({
    kind: 'reply' as const,
    roundId: 'round-1',
    workspace: 'acme/widgets',
    prNumber: 42,
    headSha: 'a'.repeat(40),
    carrierThread: 'thread-carrier',
  })

  function spawnWithLiveOrigin(getOrigin: () => SessionOrigin) {
    let sessionsCreated = 0
    const tool = createSpawnSubagentTool({
      registry: makeRegistry({ reviewer: { systemPrompt: 'Review the PR.', visibility: 'public' } }),
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: async () => {
        sessionsCreated += 1
        return stubSession()
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin,
      router: {
        acceptBackgroundResponse: async () => ({ obligationId: 'obligation', generation: 1 }),
        suppressUnstartedBackgroundResponse: async () => {},
      },
      generateTaskId: () => 'bg_round',
      now: () => 1_000,
    })
    return { tool, sessionsCreated: () => sessionsCreated }
  }

  test('denies a non-carrier reviewer before creating a subagent session', async () => {
    const { tool, sessionsCreated } = spawnWithLiveOrigin(() => ({
      kind: 'channel',
      adapter: 'github',
      workspace: 'acme/widgets',
      chat: 'pr:42',
      thread: 'thread-sibling',
      githubReviewRound: round(),
    }))

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'Review the PR.' },
      undefined,
      undefined,
      ctx,
    )

    expect(result.details).toEqual({
      ok: false,
      error:
        "reviewer spawn denied: another session of this PR is the designated carrier for this review round and will post the review. Do not reply now: call `skip_response`. Once the verdict lands, close out only this session's thread with the technical outcome; never mention sessions, carriers, or review rounds on the PR.",
    })
    expect(sessionsCreated()).toBe(0)
  })

  test('allows the designated carrier to spawn a reviewer', async () => {
    const { tool, sessionsCreated } = spawnWithLiveOrigin(() => ({
      kind: 'channel',
      adapter: 'github',
      workspace: 'acme/widgets',
      chat: 'pr:42',
      thread: 'thread-carrier',
      githubReviewRound: round(),
    }))

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'Review the PR.' },
      undefined,
      undefined,
      ctx,
    )

    expect(result.details).toEqual(expect.objectContaining({ ok: true }))
    expect(sessionsCreated()).toBe(1)
  })

  test('allows a non-carrier to spawn a non-reviewer subagent', async () => {
    const { tool, sessionsCreated } = spawnWithLiveOrigin(() => ({
      kind: 'channel',
      adapter: 'github',
      workspace: 'acme/widgets',
      chat: 'pr:42',
      thread: 'thread-sibling',
      githubReviewRound: round(),
    }))

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'Inspect metadata.' },
      undefined,
      undefined,
      ctx,
    )

    expect(result.details).toEqual(expect.objectContaining({ ok: true }))
    expect(sessionsCreated()).toBe(1)
  })

  test('allows a GitHub PR session without a round to spawn a reviewer', async () => {
    const { tool, sessionsCreated } = spawnWithLiveOrigin(() => ({
      kind: 'channel',
      adapter: 'github',
      workspace: 'acme/widgets',
      chat: 'pr:42',
      thread: 'thread-sibling',
    }))

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'Review the PR.' },
      undefined,
      undefined,
      ctx,
    )

    expect(result.details).toEqual(expect.objectContaining({ ok: true }))
    expect(sessionsCreated()).toBe(1)
  })

  test('does not affect a non-GitHub session carrying round-shaped state', async () => {
    const { tool, sessionsCreated } = spawnWithLiveOrigin(() => ({
      kind: 'channel',
      adapter: 'slack-bot',
      workspace: 'T1',
      chat: 'pr:42',
      thread: 'thread-sibling',
      githubReviewRound: round(),
    }))

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'Review the PR.' },
      undefined,
      undefined,
      ctx,
    )

    expect(result.details).toEqual(expect.objectContaining({ ok: true }))
    expect(sessionsCreated()).toBe(1)
  })

  test('does not affect a GitHub non-PR session carrying round-shaped state', async () => {
    const { tool, sessionsCreated } = spawnWithLiveOrigin(() => ({
      kind: 'channel',
      adapter: 'github',
      workspace: 'acme/widgets',
      chat: 'issue:42',
      thread: 'thread-sibling',
      githubReviewRound: round(),
    }))

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'Review the issue.' },
      undefined,
      undefined,
      ctx,
    )

    expect(result.details).toEqual(expect.objectContaining({ ok: true }))
    expect(sessionsCreated()).toBe(1)
  })

  test('allows a previously denied sibling after live promotion makes it the carrier', async () => {
    const origin: Extract<SessionOrigin, { kind: 'channel' }> = {
      kind: 'channel',
      adapter: 'github',
      workspace: 'acme/widgets',
      chat: 'pr:42',
      thread: 'thread-sibling',
      githubReviewRound: round(),
    }
    const { tool, sessionsCreated } = spawnWithLiveOrigin(() => origin)

    const denied = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'Review the PR.' },
      undefined,
      undefined,
      ctx,
    )
    expect(denied.details).toEqual(expect.objectContaining({ ok: false }))
    expect(sessionsCreated()).toBe(0)

    const activeRound = origin.githubReviewRound
    if (activeRound === undefined) throw new Error('test origin is missing its review round')
    registerGithubReviewRound(activeRound)
    const promoted = promoteGithubReviewRound(activeRound, origin.thread)
    if (promoted === null) throw new Error('review-round promotion failed')
    origin.githubReviewRound = promoted
    const allowed = await tool.execute(
      'call_2',
      { subagent_type: 'reviewer', prompt: 'Review the PR.' },
      undefined,
      undefined,
      ctx,
    )

    expect(allowed.details).toEqual(expect.objectContaining({ ok: true }))
    expect(sessionsCreated()).toBe(1)
    forgetGithubReviewRound(promoted)
  })
})

describe('createSpawnSubagentTool — sync mode', () => {
  test('returns mode=sync with final message captured from message_end event', async () => {
    const session = emittingSession(() => ({
      type: 'message_end',
      message: { content: 'Found three matches in src/.' },
    }))
    const { tool, liveRegistry } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as {
      ok: boolean
      mode?: string
      taskId?: string
      finalMessage?: string
    }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('sync')
    expect(details.taskId).toBe('bg_test1')
    expect(details.finalMessage).toBe('Found three matches in src/.')
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toBe('Found three matches in src/.')
    expect(liveRegistry.get('bg_test1')?.status).toBe('completed')
  })

  test('a finished subagent entry no longer reaches the child session', async () => {
    // given
    const session = stubSession()
    const { tool, liveRegistry } = fixedSpawn({ createSession: async () => session })

    // when
    await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )
    await liveRegistry.get('bg_test1')?.abort()

    // then
    expect(liveRegistry.get('bg_test1')?.status).toBe('completed')
    expect(session.abortCount.n).toBe(0)
  })

  test('a subagent settled by its spawn timeout no longer reaches the child session', async () => {
    // given: the child's prompt never settles, so the timeout settles it before teardown
    let releasePrompt = (): void => {}
    const session = stubSession()
    session.prompt = () => new Promise<void>((resolve) => (releasePrompt = resolve))
    const registry = makeRegistry({ explorer: { systemPrompt: 'You explore.', visibility: 'public', timeoutMs: 10 } })
    const { tool, liveRegistry } = fixedSpawn({ createSession: async () => session, registry })

    // when
    await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )
    const abortsAfterTimeout = session.abortCount.n
    await liveRegistry.get('bg_test1')?.abort()

    // then
    expect(liveRegistry.get('bg_test1')?.status).toBe('failed')
    expect(session.abortCount.n).toBe(abortsAfterTimeout)
    releasePrompt()
  })

  test('returns mode=sync with synthesized text when no final message was captured', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toMatch(/explorer completed in/)
  })

  test('propagates failure with error envelope when subagent throws', async () => {
    const session = stubSession()
    session.prompt = async () => {
      throw new Error('provider exploded')
    }
    const { tool, liveRegistry } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )
    const details = result.details as { ok: boolean; error?: string }
    expect(details.ok).toBe(false)
    expect(details.error).toBe('provider exploded')
    expect(liveRegistry.get('bg_test1')?.status).toBe('failed')
  })

  test('foreground failure with finalMessage marks output as partial recovery data, not verdict', async () => {
    const session = emittingSession(() => ({
      type: 'message_end',
      message: { content: '<verdict>approve</verdict>' },
    }))
    const origPrompt = session.prompt.bind(session)
    session.prompt = async (text: string) => {
      await origPrompt(text)
      throw new Error('crashed after partial output')
    }
    const { tool, liveRegistry } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as {
      ok: boolean
      error?: string
      finalMessage?: string
      recoveryData?: boolean
      partial?: boolean
      verdict?: boolean
    }
    expect(details.ok).toBe(false)
    expect(details.error).toBe('crashed after partial output')
    expect(details.finalMessage).toBe('<verdict>approve</verdict>')
    expect(details.recoveryData).toBe(true)
    expect(details.partial).toBe(true)
    expect(details.verdict).toBe(false)
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('PARTIAL RECOVERY DATA')
    expect(text).toContain('not a completed')
    expect(text).toContain('even if it contains verdict-shaped text')
    expect(liveRegistry.get('bg_test1')?.status).toBe('failed')
  })
})

describe('createSpawnSubagentTool — background mode', () => {
  test('returns immediately with task_id and registers as running', async () => {
    let resolvePrompt: () => void = () => {}
    const session = stubSession()
    session.prompt = () =>
      new Promise<void>((r) => {
        resolvePrompt = r
      })
    const { tool, liveRegistry } = fixedSpawn({ createSession: async () => session })

    const result = await tool.execute(
      'call_1',
      {
        subagent_type: 'explorer',
        prompt: 'long search',
      },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string; taskId?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('background')
    expect(details.taskId).toBe('bg_test1')
    expect(liveRegistry.get('bg_test1')?.status).toBe('running')

    resolvePrompt()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
  })

  test('background completion publishes a subagent.completed broadcast to the stream', async () => {
    const stream = createStream()
    const events: unknown[] = []
    stream.subscribe({ target: { kind: 'broadcast' } }, (msg) => {
      events.push(msg.payload)
    })
    const liveRegistry = new LiveSubagentRegistry()
    const session = stubSession()
    let counter = 0
    const tool = createSpawnSubagentTool({
      registry: makeRegistry(),
      liveRegistry,
      createSessionForSubagent: async () => session,
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      stream,
      generateTaskId: () => {
        counter += 1
        return `bg_b${counter}`
      },
      now: () => 1_000,
    })

    const result = await tool.execute(
      'call_1',
      {
        subagent_type: 'explorer',
        prompt: 'q',
      },
      undefined,
      undefined,
      ctx,
    )
    const details = result.details as { ok: boolean; taskId?: string }
    expect(details.ok).toBe(true)

    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))

    expect(events.length).toBeGreaterThan(0)
    const completion = events.find((e) => (e as { kind?: string }).kind === 'subagent.completed') as
      | Record<string, unknown>
      | undefined
    expect(completion).toBeDefined()
    expect(completion?.taskId).toBe(details.taskId)
    expect(completion?.subagent).toBe('explorer')
    expect(completion?.ok).toBe(true)
  })

  test('loop-aborted background completion publishes failure with recoverable output', async () => {
    const stream = createStream()
    const events: unknown[] = []
    stream.subscribe({ target: { kind: 'broadcast' } }, (msg) => {
      events.push(msg.payload)
    })
    const liveRegistry = new LiveSubagentRegistry()
    const session = emittingSession(() => ({
      type: 'message_end',
      message: { role: 'assistant', content: 'Partial review evidence.' },
    }))
    Object.assign(session, { getAbortReason: () => 'loop_guard:block' })
    const tool = createSpawnSubagentTool({
      registry: makeRegistry(),
      liveRegistry,
      createSessionForSubagent: async () => session,
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      stream,
      generateTaskId: () => 'bg_loop',
      now: () => 1_000,
    })

    await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    expect(liveRegistry.get('bg_loop')?.status).toBe('failed')
    const completion = events.find((event) => (event as { kind?: string }).kind === 'subagent.completed') as
      | Record<string, unknown>
      | undefined
    expect(completion?.ok).toBe(false)
    expect(completion?.error).toContain('loop_guard:block')
    expect(completion?.hasRecoverableOutput).toBe(true)
  })

  test('channel-origin background completion carries the channel key for rollover-safe routing', async () => {
    const stream = createStream()
    const events: unknown[] = []
    stream.subscribe({ target: { kind: 'broadcast' } }, (msg) => {
      events.push(msg.payload)
    })
    const tool = createSpawnSubagentTool({
      registry: makeRegistry(),
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: async () => stubSession(),
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      router: {
        acceptBackgroundResponse: async () => ({ obligationId: 'obligation', generation: 1 }),
        suppressUnstartedBackgroundResponse: async () => {},
      },
      getOrigin: () => ({
        kind: 'channel',
        adapter: 'slack-bot',
        workspace: 'T1',
        chat: 'C1',
        thread: 't1',
      }),
      stream,
      generateTaskId: () => 'bg_ch',
      now: () => 1_000,
    })

    await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))

    const completion = events.find((e) => (e as { kind?: string }).kind === 'subagent.completed') as
      | Record<string, unknown>
      | undefined
    expect(completion?.channelKey).toEqual({ adapter: 'slack-bot', workspace: 'T1', chat: 'C1', thread: 't1' })
  })

  test('non-channel (tui) origin omits the channel key', async () => {
    const stream = createStream()
    const events: unknown[] = []
    stream.subscribe({ target: { kind: 'broadcast' } }, (msg) => {
      events.push(msg.payload)
    })
    const tool = createSpawnSubagentTool({
      registry: makeRegistry(),
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: async () => stubSession(),
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      stream,
      generateTaskId: () => 'bg_tui',
      now: () => 1_000,
    })

    await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))

    const completion = events.find((e) => (e as { kind?: string }).kind === 'subagent.completed') as
      | Record<string, unknown>
      | undefined
    expect(completion).toBeDefined()
    expect(completion?.channelKey).toBeUndefined()
  })
})

describe('createSpawnSubagentTool — permissions gating', () => {
  function permService(allowed: Set<string>): PermissionService {
    return {
      has: (_origin, permission) => allowed.has(permission),
      resolveRole: () => 'tester',
      compareRoleSeverity: () => undefined,
      permissionsForRole: () => undefined,
      describe: () => ({ role: 'tester', permissions: [...allowed] }),
      replaceRoles: () => {},
    }
  }

  test('denied when origin lacks subagent.spawn and no per-subagent permission', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({
      createSession: async () => session,
      permissions: permService(new Set()),
    })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)
    const details = result.details as { ok: boolean; error?: string }
    expect(details.ok).toBe(false)
    expect(details.error).toContain('denied')
  })

  test('allowed via generic subagent.spawn fallback', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({
      createSession: async () => session,
      permissions: permService(new Set(['subagent.spawn'])),
    })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)
    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
  })

  test('allowed via per-subagent permission even without generic spawn', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({
      createSession: async () => session,
      permissions: permService(new Set(['subagent.spawn.explorer'])),
    })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)
    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
  })

  test('requiresSpecificPermission=true subagent IGNORES the generic subagent.spawn (per-subagent only)', async () => {
    const session = stubSession()
    const restrictedRegistry: SubagentRegistry = {
      operator: {
        systemPrompt: 'You are restricted.',
        visibility: 'public',
        requiresSpecificPermission: true,
      },
    }
    const { tool } = fixedSpawn({
      createSession: async () => session,
      registry: restrictedRegistry,
      permissions: permService(new Set(['subagent.spawn'])),
    })

    const result = await tool.execute('call_1', { subagent_type: 'operator', prompt: 'q' }, undefined, undefined, ctx)
    const details = result.details as { ok: boolean; error?: string }
    expect(details.ok).toBe(false)
    expect(details.error).toContain('denied')
  })

  test('requiresSpecificPermission=true subagent IS spawnable when the specific permission is held', async () => {
    const session = stubSession()
    const restrictedRegistry: SubagentRegistry = {
      operator: {
        systemPrompt: 'You are restricted.',
        visibility: 'public',
        requiresSpecificPermission: true,
      },
    }
    const { tool } = fixedSpawn({
      createSession: async () => session,
      registry: restrictedRegistry,
      permissions: permService(new Set(['subagent.spawn.operator'])),
    })

    const result = await tool.execute('call_1', { subagent_type: 'operator', prompt: 'q' }, undefined, undefined, ctx)
    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
  })

  test('operator (no requiresSpecificPermission) is spawnable on the generic member grant', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({
      createSession: async () => session,
      registry: { operator: { systemPrompt: 'You are the operator.', visibility: 'public' } },
      permissions: permService(new Set(['subagent.spawn'])),
    })

    const result = await tool.execute('call_1', { subagent_type: 'operator', prompt: 'q' }, undefined, undefined, ctx)
    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
  })

  test('the legacy subagent.spawn.operator grant still admits operator on its own', async () => {
    const session = stubSession()
    const { tool } = fixedSpawn({
      createSession: async () => session,
      registry: { operator: { systemPrompt: 'You are the operator.', visibility: 'public' } },
      permissions: permService(new Set(['subagent.spawn.operator'])),
    })

    const result = await tool.execute('call_1', { subagent_type: 'operator', prompt: 'q' }, undefined, undefined, ctx)
    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
  })
})

describe('createSpawnSubagentTool — concurrency', () => {
  test('two concurrent spawns get distinct task_ids', async () => {
    let resolveA: () => void = () => {}
    let resolveB: () => void = () => {}
    const sessions = [
      (() => {
        const s = stubSession()
        s.prompt = () =>
          new Promise<void>((r) => {
            resolveA = r
          })
        return s
      })(),
      (() => {
        const s = stubSession()
        s.prompt = () =>
          new Promise<void>((r) => {
            resolveB = r
          })
        return s
      })(),
    ]
    let idx = 0
    const liveRegistry = new LiveSubagentRegistry()
    let counter = 0
    const tool = createSpawnSubagentTool({
      registry: makeRegistry(),
      liveRegistry,
      createSessionForSubagent: async () => {
        const s = sessions[idx]
        if (s === undefined) throw new Error('out of sessions')
        idx += 1
        return s
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => {
        counter += 1
        return `bg_p${counter}`
      },
      now: () => 1_000,
    })

    const p1 = tool.execute('call_1', { subagent_type: 'explorer', prompt: 'a' }, undefined, undefined, ctx)
    const p2 = tool.execute('call_2', { subagent_type: 'explorer', prompt: 'b' }, undefined, undefined, ctx)
    const [r1, r2] = await Promise.all([p1, p2])
    const d1 = r1.details as { taskId: string }
    const d2 = r2.details as { taskId: string }

    expect(d1.taskId).toBe('bg_p1')
    expect(d2.taskId).toBe('bg_p2')
    expect(d1.taskId).not.toBe(d2.taskId)
    expect(
      liveRegistry
        .list()
        .map((e) => e.taskId)
        .sort(),
    ).toEqual(['bg_p1', 'bg_p2'])

    resolveA()
    resolveB()
    await new Promise((r) => setImmediate(r))
  })

  test('coalesces duplicate reviewer provider execution by typed PR identity', async () => {
    let releasePrompt: () => void = () => {}
    let sessionsCreated = 0
    let providerExecutions = 0
    const session = stubSession()
    session.prompt = () => {
      providerExecutions++
      return new Promise<void>((resolve) => {
        releasePrompt = resolve
      })
    }
    const liveRegistry = new LiveSubagentRegistry()
    let task = 0
    const { registry } = reviewerRegistry()
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => {
        sessionsCreated++
        return session
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => `bg_review${++task}`,
      now: () => 1_000,
    })
    const review_identity = {
      repo: 'acme/widgets',
      pull_request: 42,
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      review_kind: 'review',
    }

    const first = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'review it', review_identity },
      undefined,
      undefined,
      ctx,
    )
    const duplicate = await tool.execute(
      'call_2',
      { subagent_type: 'reviewer', prompt: 'review it again', review_identity },
      undefined,
      undefined,
      ctx,
    )

    expect((first.details as { ok: boolean }).ok).toBe(true)
    expect((duplicate.details as { ok: boolean; error?: string }).ok).toBe(false)
    expect((duplicate.details as { error?: string }).error).toContain('already in progress')
    expect(sessionsCreated).toBe(1)
    expect(providerExecutions).toBe(1)

    releasePrompt()
    await new Promise((resolve) => setImmediate(resolve))
  })

  test('stamps a canonical PR-wide work key only on reviewer jobs with validated identity', async () => {
    let releaseReviewer: () => void = () => {}
    const reviewerSession = stubSession()
    reviewerSession.prompt = () =>
      new Promise<void>((resolve) => {
        releaseReviewer = resolve
      })
    const liveRegistry = new LiveSubagentRegistry()
    const { registry } = reviewerRegistry()
    const tool = createSpawnSubagentTool({
      registry: { ...registry, ...makeRegistry() },
      liveRegistry,
      createSessionForSubagent: async (_subagent, options) =>
        options?.name === 'reviewer' ? reviewerSession : stubSession(),
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: (() => {
        let task = 0
        return () => `bg_work${++task}`
      })(),
    })

    await tool.execute(
      'call_reviewer',
      {
        subagent_type: 'reviewer',
        prompt: 'review it',
        review_identity: {
          repo: 'Acme/Widgets',
          pull_request: 42,
          head_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          review_kind: 'review',
        },
      },
      undefined,
      undefined,
      ctx,
    )
    await tool.execute('call_explorer', { subagent_type: 'explorer', prompt: 'inspect it' }, undefined, undefined, ctx)

    expect(liveRegistry.get('bg_work1')?.workKey).toBe('reviewer:github:acme/widgets#42')
    expect(liveRegistry.get('bg_work2')?.workKey).toBeUndefined()

    releaseReviewer()
    await new Promise((resolve) => setImmediate(resolve))
  })

  test('aborting a parent AgentSession alone leaves its background reviewer running', async () => {
    let releaseReviewer: () => void = () => {}
    const reviewerSession = stubSession()
    reviewerSession.prompt = () =>
      new Promise<void>((resolve) => {
        releaseReviewer = resolve
      })
    const parentSession = stubSession()
    const liveRegistry = new LiveSubagentRegistry()
    const { registry } = reviewerRegistry()
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => reviewerSession,
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => 'bg_reviewer',
    })

    await tool.execute(
      'call_reviewer',
      {
        subagent_type: 'reviewer',
        prompt: 'review it',
        review_identity: {
          repo: 'acme/widgets',
          pull_request: 42,
          head_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          review_kind: 'review',
        },
      },
      undefined,
      undefined,
      ctx,
    )

    await parentSession.abort()

    expect(parentSession.abortCount.n).toBe(1)
    expect(reviewerSession.abortCount.n).toBe(0)
    expect(liveRegistry.get('bg_reviewer')?.status).toBe('running')

    releaseReviewer()
    await new Promise((resolve) => setImmediate(resolve))
  })

  test('cancels a reviewer when its subagent session is still being created', async () => {
    const sessionCreationStarted = Promise.withResolvers<void>()
    const finishSessionCreation = Promise.withResolvers<AgentSession>()
    const reviewerSession = stubSession()
    const liveRegistry = new LiveSubagentRegistry()
    const { registry } = reviewerRegistry()
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => {
        sessionCreationStarted.resolve()
        return finishSessionCreation.promise
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => 'bg_pending_reviewer',
    })
    const pendingSpawn = tool.execute(
      'call_reviewer',
      {
        subagent_type: 'reviewer',
        prompt: 'review it',
        review_identity: {
          repo: 'acme/widgets',
          pull_request: 42,
          head_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          review_kind: 'review',
        },
      },
      undefined,
      undefined,
      ctx,
    )

    await sessionCreationStarted.promise
    expect(
      await liveRegistry.cancelRunningByWorkKey('reviewer:github:acme/widgets#42', 'pull request converted to draft'),
    ).toEqual({ matched: 0, cancelled: 0, failures: 0 })
    finishSessionCreation.resolve(reviewerSession)
    const result = await pendingSpawn

    expect(result.details).toMatchObject({ ok: false, error: expect.stringContaining('cancelled') })
    expect(reviewerSession.abortCount.n).toBe(1)
    expect(liveRegistry.get('bg_pending_reviewer')).toBeUndefined()
  })

  test('keeps a pending reviewer observable and coalesced when its delayed abort fails', async () => {
    const sessionCreationStarted = Promise.withResolvers<void>()
    const finishSessionCreation = Promise.withResolvers<AgentSession>()
    const finishPrompt = Promise.withResolvers<void>()
    const reviewerSession = stubSession()
    reviewerSession.prompt = async () => finishPrompt.promise
    reviewerSession.abort = async () => {
      reviewerSession.abortCount.n += 1
      throw new Error('provider refused abort')
    }
    const liveRegistry = new LiveSubagentRegistry()
    const coalescer = new SubagentCoalescer()
    const { registry } = reviewerRegistry()
    let task = 0
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => {
        sessionCreationStarted.resolve()
        return finishSessionCreation.promise
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => `bg_pending_abort${++task}`,
      coalescer,
    })
    const review_identity = {
      repo: 'acme/widgets',
      pull_request: 42,
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      review_kind: 'review' as const,
    }
    const pendingSpawn = tool.execute(
      'call_reviewer',
      { subagent_type: 'reviewer', prompt: 'review it', review_identity },
      undefined,
      undefined,
      ctx,
    )

    await sessionCreationStarted.promise
    await liveRegistry.cancelRunningByWorkKey('reviewer:github:acme/widgets#42', 'pull request converted to draft')
    finishSessionCreation.resolve(reviewerSession)
    const failedCancellation = await pendingSpawn
    const duplicate = await tool.execute(
      'call_duplicate',
      { subagent_type: 'reviewer', prompt: 'review it again', review_identity },
      undefined,
      undefined,
      ctx,
    )

    expect(failedCancellation.details).toMatchObject({
      ok: false,
      error: expect.stringContaining('provider refused abort'),
    })
    expect(liveRegistry.get('bg_pending_abort1')?.status).toBe('running')
    expect(duplicate.details).toMatchObject({ ok: false, error: expect.stringContaining('already in progress') })

    finishPrompt.resolve()
    await new Promise((resolve) => setImmediate(resolve))
  })

  test('shares reviewer coalescing across spawn-tool and stream dispatch paths', async () => {
    const stream = createStream()
    const coalescer = new SubagentCoalescer()
    const { reviewer, registry } = reviewerRegistry()
    let releasePrompt: () => void = () => {}
    let providerExecutions = 0
    const createSession: CreateSessionForSubagent = async () => {
      const session = stubSession()
      session.prompt = () => {
        providerExecutions++
        return new Promise<void>((resolve) => {
          releasePrompt = resolve
        })
      }
      return session
    }
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: createSession,
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => 'bg_direct',
      now: () => 1_000,
      stream,
      coalescer,
    })
    const warnings: string[] = []
    const consumer = createSubagentConsumer({
      stream,
      getRegistry: () => registry,
      agentDir: '/agent',
      createSessionForSubagent: createSession,
      coalescer,
      inFlightKey: (name, payload, parentSessionId) => {
        const key = `${name}:${reviewer.inFlightKey?.(reviewerPayloadSchema.parse(payload)) ?? name}`
        return parentSessionId === undefined ? key : `${parentSessionId}:${key}`
      },
      logger: { info: () => {}, warn: (message) => warnings.push(message), error: () => {} },
    })
    consumer.start()
    const identity = {
      repo: 'acme/widgets',
      pullRequest: 42,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      reviewKind: 'review',
    }

    await tool.execute(
      'call_1',
      {
        subagent_type: 'reviewer',
        prompt: 'review it',
        review_identity: {
          repo: identity.repo,
          pull_request: identity.pullRequest,
          head_sha: identity.headSha,
          base_sha: identity.baseSha,
          review_kind: identity.reviewKind,
        },
      },
      undefined,
      undefined,
      ctx,
    )
    stream.publish({
      target: { kind: 'new-session', subagent: 'reviewer', parentSessionId: 'ses_parent' },
      payload: { requestId: 'stream-request', prompt: 'duplicate', reviewIdentity: identity },
    })
    await new Promise((resolve) => setImmediate(resolve))

    expect(providerExecutions).toBe(1)
    expect(warnings.some((warning) => warning.includes('previous run still in progress'))).toBe(true)
    expect(consumer.inFlightCount()).toBe(0)

    releasePrompt()
    await new Promise((resolve) => setImmediate(resolve))
    consumer.stop()
  })

  test('keeps identical reviewer identities independent across parent sessions', async () => {
    const coalescer = new SubagentCoalescer()
    const { registry } = reviewerRegistry()
    let sessionsCreated = 0
    const createTool = (parentSessionId: string, taskId: string) =>
      createSpawnSubagentTool({
        registry,
        liveRegistry: new LiveSubagentRegistry(),
        createSessionForSubagent: async () => {
          sessionsCreated++
          return stubSession()
        },
        agentDir: '/agent',
        parentSessionId,
        getOrigin: () => ({ kind: 'tui', sessionId: parentSessionId }),
        generateTaskId: () => taskId,
        coalescer,
      })
    const review_identity = {
      repo: 'acme/widgets',
      pull_request: 42,
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      review_kind: 'review' as const,
    }

    const results = await Promise.all([
      createTool('ses_a', 'bg_a').execute(
        'call_1',
        { subagent_type: 'reviewer', prompt: 'review it', review_identity },
        undefined,
        undefined,
        ctx,
      ),
      createTool('ses_b', 'bg_b').execute(
        'call_2',
        { subagent_type: 'reviewer', prompt: 'review it', review_identity },
        undefined,
        undefined,
        ctx,
      ),
    ])

    expect(results.map((result) => result.details)).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ])
    expect(sessionsCreated).toBe(2)
  })

  test('releases reviewer identity when cancellation is accepted even if completion stays wedged', async () => {
    const coalescer = new SubagentCoalescer()
    const liveRegistry = new LiveSubagentRegistry()
    const { registry } = reviewerRegistry()
    let task = 0
    let sessionsCreated = 0
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => {
        sessionsCreated++
        const session = stubSession()
        session.prompt = () => new Promise<void>(() => {})
        return session
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => `bg_review${++task}`,
      coalescer,
    })
    const review_identity = {
      repo: 'acme/widgets',
      pull_request: 42,
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      review_kind: 'review' as const,
    }

    const first = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'review it', review_identity },
      undefined,
      undefined,
      ctx,
    )
    const cancel = createSubagentCancelTool({
      liveRegistry,
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      callerSessionId: 'ses_parent',
    })
    const cancelled = await cancel.execute('call_cancel', { task_id: 'bg_review1' }, undefined, undefined, ctx)
    const replacement = await tool.execute(
      'call_2',
      { subagent_type: 'reviewer', prompt: 'review it again', review_identity },
      undefined,
      undefined,
      ctx,
    )

    expect((first.details as { ok: boolean }).ok).toBe(true)
    expect((cancelled.details as { ok: boolean }).ok).toBe(true)
    expect(replacement.details).toEqual(expect.objectContaining({ ok: true }))
    expect(sessionsCreated).toBe(2)
  })

  test('keeps reviewer identity leased when cancellation abort rejects', async () => {
    const coalescer = new SubagentCoalescer()
    const liveRegistry = new LiveSubagentRegistry()
    const { registry } = reviewerRegistry()
    let task = 0
    let sessionsCreated = 0
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => {
        sessionsCreated++
        const session = stubSession()
        session.prompt = () => new Promise<void>(() => {})
        session.abort = async () => {
          throw new Error('provider refused abort')
        }
        return session
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => `bg_review${++task}`,
      coalescer,
    })
    const review_identity = {
      repo: 'acme/widgets',
      pull_request: 42,
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      review_kind: 'review' as const,
    }

    const first = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'review it', review_identity },
      undefined,
      undefined,
      ctx,
    )
    const cancel = createSubagentCancelTool({
      liveRegistry,
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      callerSessionId: 'ses_parent',
    })
    const cancelled = await cancel.execute('call_cancel', { task_id: 'bg_review1' }, undefined, undefined, ctx)
    const replacement = await tool.execute(
      'call_2',
      { subagent_type: 'reviewer', prompt: 'review it again', review_identity },
      undefined,
      undefined,
      ctx,
    )

    expect((first.details as { ok: boolean }).ok).toBe(true)
    expect(cancelled.details).toEqual({ ok: false, error: 'abort failed: provider refused abort' })
    expect(replacement.details).toEqual(
      expect.objectContaining({ ok: false, error: expect.stringContaining('already in progress') }),
    )
    expect(sessionsCreated).toBe(1)
  })

  test('does not coalesce reviewer jobs for changed heads, bases, or review kinds', async () => {
    let sessionsCreated = 0
    let task = 0
    const { registry } = reviewerRegistry()
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: async () => {
        sessionsCreated++
        return stubSession()
      },
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      generateTaskId: () => `bg_review${++task}`,
      now: () => 1_000,
    })
    const base = {
      repo: 'acme/widgets',
      pull_request: 42,
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      review_kind: 'review',
    }

    const results = await Promise.all([
      tool.execute(
        'call_1',
        { subagent_type: 'reviewer', prompt: 'first', review_identity: base },
        undefined,
        undefined,
        ctx,
      ),
      tool.execute(
        'call_2',
        {
          subagent_type: 'reviewer',
          prompt: 'new head',
          review_identity: { ...base, head_sha: 'b'.repeat(40) },
        },
        undefined,
        undefined,
        ctx,
      ),
      tool.execute(
        'call_3',
        {
          subagent_type: 'reviewer',
          prompt: 'different base',
          review_identity: { ...base, base_sha: 'c'.repeat(40) },
        },
        undefined,
        undefined,
        ctx,
      ),
      tool.execute(
        'call_4',
        {
          subagent_type: 'reviewer',
          prompt: 'different kind',
          review_identity: { ...base, review_kind: 're-review' },
        },
        undefined,
        undefined,
        ctx,
      ),
    ])

    expect(results.every((result) => (result.details as { ok: boolean }).ok)).toBe(true)
    expect(sessionsCreated).toBe(4)
  })

  test('rejects review_identity for non-reviewer subagents', async () => {
    const { tool } = fixedSpawn({ createSession: async () => stubSession() })

    const result = await tool.execute(
      'call_1',
      {
        subagent_type: 'explorer',
        prompt: 'find it',
        review_identity: {
          repo: 'acme/widgets',
          pull_request: 42,
          head_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          review_kind: 'review',
        },
      },
      undefined,
      undefined,
      ctx,
    )

    expect((result.details as { ok: boolean }).ok).toBe(false)
    expect((result.details as { error?: string }).error).toContain('only valid for reviewer')
  })
})

describe('createSpawnSubagentTool — role inheritance', () => {
  function permService(role: string): PermissionService {
    return {
      has: () => true,
      resolveRole: () => role,
      compareRoleSeverity: () => undefined,
      permissionsForRole: () => undefined,
      describe: () => ({ role, permissions: ['subagent.spawn'] }),
      replaceRoles: () => {},
    }
  }

  test('forwards the parent origin role (resolved via permissions) as spawnedByRole', async () => {
    const session = stubSession()
    let capturedOptions: CreateSessionForSubagentOptions | undefined
    const { tool } = fixedSpawn({
      createSession: async (_subagent, options) => {
        capturedOptions = options
        return session
      },
      permissions: permService('owner'),
    })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)

    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
    expect(capturedOptions?.spawnedByRole).toBe('owner')
  })

  test('does not forge a role when no permission service is wired', async () => {
    const session = stubSession()
    let capturedOptions: CreateSessionForSubagentOptions | undefined
    const { tool } = fixedSpawn({
      createSession: async (_subagent, options) => {
        capturedOptions = options
        return session
      },
    })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)

    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
    expect(capturedOptions?.spawnedByRole).toBeUndefined()
  })
})

describe('createSpawnSubagentTool — per-spawn profile override', () => {
  test('forwards the `profile` tool param to createSessionForSubagent as profileOverride', async () => {
    // given a subagent whose schema accepts the profile field
    const session = stubSession()
    let capturedOptions: CreateSessionForSubagentOptions | undefined
    const registry: SubagentRegistry = {
      worker: {
        systemPrompt: 'X',
        visibility: 'public',
        profile: 'default',
        payloadSchema: z.object({ prompt: z.string().optional(), profile: z.string().optional() }).passthrough(),
      },
    }
    const { tool } = fixedSpawn({
      registry,
      createSession: async (_subagent, options) => {
        capturedOptions = options
        return session
      },
    })

    // when
    const result = await tool.execute(
      'call_1',
      { subagent_type: 'worker', prompt: 'fix the build', profile: 'deep' },
      undefined,
      undefined,
      ctx,
    )

    // then
    expect((result.details as { ok: boolean }).ok).toBe(true)
    expect(capturedOptions?.profileOverride).toBe('deep')
  })

  test('omitting `profile` leaves profileOverride undefined (subagent keeps its declared profile)', async () => {
    // given
    const session = stubSession()
    let capturedOptions: CreateSessionForSubagentOptions | undefined
    const registry: SubagentRegistry = {
      worker: {
        systemPrompt: 'X',
        visibility: 'public',
        profile: 'default',
        payloadSchema: z.object({ prompt: z.string().optional(), profile: z.string().optional() }).passthrough(),
      },
    }
    const { tool } = fixedSpawn({
      registry,
      createSession: async (_subagent, options) => {
        capturedOptions = options
        return session
      },
    })

    // when
    await tool.execute('call_1', { subagent_type: 'worker', prompt: 'fix the build' }, undefined, undefined, ctx)

    // then
    expect(capturedOptions?.profileOverride).toBeUndefined()
  })
})

describe('createSpawnSubagentTool — depth guard', () => {
  function spawnWithOrigin(origin: SessionOrigin) {
    const registry = makeRegistry()
    const liveRegistry = new LiveSubagentRegistry()
    let counter = 0
    const tool = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => stubSession(),
      agentDir: '/agent',
      parentSessionId: 'ses_child',
      getOrigin: () => origin,
      generateTaskId: () => `bg_depth${(counter += 1)}`,
      now: () => 1_000,
    })
    return { tool }
  }

  test('a depth-1 subagent (spawned by a root session) can still spawn', async () => {
    const { tool } = spawnWithOrigin({
      kind: 'subagent',
      subagent: 'operator',
      parentSessionId: 'ses_child',
      spawnedByOrigin: { kind: 'tui', sessionId: 'ses_root' },
    })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)

    const details = result.details as { ok: boolean }
    expect(details.ok).toBe(true)
  })

  test('a subagent already at MAX_SUBAGENT_DEPTH is refused', async () => {
    const { tool } = spawnWithOrigin({
      kind: 'subagent',
      subagent: 'operator',
      parentSessionId: 'ses_grandchild',
      spawnedByOrigin: {
        kind: 'subagent',
        subagent: 'reviewer',
        parentSessionId: 'ses_child',
        spawnedByOrigin: { kind: 'tui', sessionId: 'ses_root' },
      },
    })

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)

    const details = result.details as { ok: boolean; error?: string }
    expect(details.ok).toBe(false)
    expect(details.error).toContain('maximum delegation depth')
  })
})

describe('createSpawnSubagentTool — foreground/background resolution', () => {
  function textOf(result: { content: { type: string; text?: string }[] }): string {
    return result.content[0]?.type === 'text' ? (result.content[0].text ?? '') : ''
  }

  function spawnWithOrigin(origin: SessionOrigin, registry?: SubagentRegistry) {
    const liveRegistry = new LiveSubagentRegistry()
    let launched = 0
    let counter = 0
    const tool = createSpawnSubagentTool({
      registry: registry ?? makeRegistry(),
      liveRegistry,
      createSessionForSubagent: async () => {
        launched += 1
        return stubSession()
      },
      agentDir: '/agent',
      parentSessionId: 'ses_child',
      getOrigin: () => origin,
      generateTaskId: () => `bg_bg${(counter += 1)}`,
      now: () => 1_000,
      stream: createStream(),
    })
    return { tool, launchedCount: () => launched }
  }

  const subagentOrigin: SessionOrigin = {
    kind: 'subagent',
    subagent: 'researcher',
    parentSessionId: 'ses_child',
    spawnedByOrigin: { kind: 'tui', sessionId: 'ses_root' },
  }

  const tuiOrigin: SessionOrigin = { kind: 'tui', sessionId: 'ses_root' }

  const deepRegistry: SubagentRegistry = {
    reviewer: { systemPrompt: 'You are deep.', visibility: 'public', profile: 'deep' },
  }

  test('top-level spawn defaults to background', async () => {
    const { tool } = spawnWithOrigin(tuiOrigin)

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('background')
  })

  test('top-level fast spawn honors run_in_foreground=true and runs sync', async () => {
    const { tool } = spawnWithOrigin(tuiOrigin)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('sync')
  })

  test('top-level deep-profile spawn is forced to background even when foreground is requested', async () => {
    const { tool } = spawnWithOrigin(tuiOrigin, deepRegistry)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'review', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('background')
    expect(textOf(result)).toContain('BACKGROUND')
    expect(textOf(result)).toContain('deep profile')
  })

  test('deep-profile via per-spawn profile override is also forced to background from top-level', async () => {
    const overrideRegistry: SubagentRegistry = {
      operator: {
        systemPrompt: 'X',
        visibility: 'public',
        profile: 'default',
        payloadSchema: z.object({ prompt: z.string().optional(), profile: z.string().optional() }).passthrough(),
      },
    }
    const { tool } = spawnWithOrigin(tuiOrigin, overrideRegistry)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'operator', prompt: 'gnarly', profile: 'deep', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('background')
  })

  test('a per-spawn profile the schema strips cannot unlock foreground for a deep subagent', async () => {
    const pinnedRegistry: SubagentRegistry = {
      browser: {
        systemPrompt: 'X',
        visibility: 'public',
        profile: 'deep',
        payloadSchema: z
          .object({ prompt: z.string().optional() })
          .passthrough()
          .transform(({ profile: _profile, ...rest }) => rest),
      },
    }
    const { tool } = spawnWithOrigin(tuiOrigin, pinnedRegistry)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'browser', prompt: 'log in', profile: 'default', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    expect((result.details as { mode?: string }).mode).toBe('background')
  })

  test('a per-spawn profile the schema keeps still lets a deep subagent run in the foreground', async () => {
    const keptRegistry: SubagentRegistry = {
      operator: {
        systemPrompt: 'X',
        visibility: 'public',
        profile: 'deep',
        payloadSchema: z.object({ prompt: z.string().optional(), profile: z.string().optional() }).passthrough(),
      },
    }
    const { tool } = spawnWithOrigin(tuiOrigin, keptRegistry)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'operator', prompt: 'quick', profile: 'default', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    expect((result.details as { mode?: string }).mode).toBe('sync')
  })

  test('subagent origin defaults to foreground so the result folds in (planner->reviewer sync)', async () => {
    const plannerOrigin: SessionOrigin = {
      kind: 'subagent',
      subagent: 'planner',
      parentSessionId: 'ses_child',
      spawnedByOrigin: { kind: 'tui', sessionId: 'ses_root' },
    }
    const { tool, launchedCount } = spawnWithOrigin(plannerOrigin, deepRegistry)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'review the plan' },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('sync')
    expect(launchedCount()).toBe(1)
  })

  test('foreground spawn from a subagent origin runs sync', async () => {
    const { tool, launchedCount } = spawnWithOrigin(subagentOrigin)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: true },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('sync')
    expect(launchedCount()).toBe(1)
  })

  test('explicit background (run_in_foreground=false) from a subagent that cannot drain degrades to foreground and still launches', async () => {
    const { tool, launchedCount } = spawnWithOrigin(subagentOrigin)

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: false },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('sync')
    expect(launchedCount()).toBe(1)
    expect(textOf(result)).toContain('FOREGROUND')
    expect(textOf(result)).toContain('drain')
  })

  test('degrade override note is preserved when the degraded child fails', async () => {
    const session = stubSession()
    session.prompt = async () => {
      throw new Error('provider exploded')
    }
    const tool = createSpawnSubagentTool({
      registry: makeRegistry(),
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: async () => session,
      agentDir: '/agent',
      parentSessionId: 'ses_child',
      getOrigin: () => subagentOrigin,
      generateTaskId: () => 'bg_fail',
      now: () => 1_000,
      stream: createStream(),
    })

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: false },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; error?: string }
    expect(details.ok).toBe(false)
    expect(details.error).toBe('provider exploded')
    const text = textOf(result)
    expect(text).toContain('FOREGROUND')
    expect(text).toContain('drain')
    expect(text).toContain('failed after')
  })

  test('subagent omitting the flag defaults to foreground with no override note', async () => {
    const { tool, launchedCount } = spawnWithOrigin(subagentOrigin)

    const result = await tool.execute('call_1', { subagent_type: 'explorer', prompt: 'q' }, undefined, undefined, ctx)

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('sync')
    expect(launchedCount()).toBe(1)
    expect(textOf(result)).not.toContain('FOREGROUND:')
  })

  test('drain-capable subagent (allowBackgroundFromSubagent) gets background when it opts in with run_in_foreground=false', async () => {
    const tool = createSpawnSubagentTool({
      registry: makeRegistry(),
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: async () => stubSession(),
      agentDir: '/agent',
      parentSessionId: 'ses_child',
      getOrigin: () => subagentOrigin,
      generateTaskId: () => 'bg_allowed',
      now: () => 1_000,
      stream: createStream(),
      allowBackgroundFromSubagent: true,
    })

    const result = await tool.execute(
      'call_1',
      { subagent_type: 'explorer', prompt: 'q', run_in_foreground: false },
      undefined,
      undefined,
      ctx,
    )

    const details = result.details as { ok: boolean; mode?: string }
    expect(details.ok).toBe(true)
    expect(details.mode).toBe('background')
  })
})

describe('resolveSpawnMode', () => {
  const base = {
    foreground: undefined as boolean | undefined,
    fromSubagent: false,
    isDeepProfile: false,
    canBackgroundFromSubagent: false,
    subagentName: 'scout',
  }

  test('top-level default (foreground omitted) is background', () => {
    const r = resolveSpawnMode({ ...base })
    expect(r.background).toBe(true)
    expect(r.overrideNote).toBeUndefined()
  })

  test('top-level foreground=true is honored for a non-deep subagent', () => {
    const r = resolveSpawnMode({ ...base, foreground: true })
    expect(r.background).toBe(false)
    expect(r.overrideNote).toBeUndefined()
  })

  test('top-level deep + foreground=true is forced to background with an explaining note', () => {
    const r = resolveSpawnMode({ ...base, foreground: true, isDeepProfile: true, subagentName: 'researcher' })
    expect(r.background).toBe(true)
    expect(r.overrideNote).toContain('BACKGROUND')
    expect(r.overrideNote).toContain('researcher')
  })

  test('subagent origin default (foreground omitted) is foreground — the sync-fold path', () => {
    const r = resolveSpawnMode({
      ...base,
      fromSubagent: true,
      isDeepProfile: true,
      canBackgroundFromSubagent: true,
      subagentName: 'reviewer',
    })
    expect(r.background).toBe(false)
    expect(r.overrideNote).toBeUndefined()
  })

  test('drain-capable subagent can opt into background with foreground=false', () => {
    const r = resolveSpawnMode({
      ...base,
      foreground: false,
      fromSubagent: true,
      canBackgroundFromSubagent: true,
      subagentName: 'scout',
    })
    expect(r.background).toBe(true)
    expect(r.overrideNote).toBeUndefined()
  })

  test('subagent without drain degrades a background request (foreground=false) to foreground with a note', () => {
    const r = resolveSpawnMode({
      ...base,
      foreground: false,
      fromSubagent: true,
      subagentName: 'explorer',
    })
    expect(r.background).toBe(false)
    expect(r.overrideNote).toContain('FOREGROUND')
    expect(r.overrideNote).toContain('explorer')
  })

  test('subagent explicit foreground=true needs no note', () => {
    const r = resolveSpawnMode({ ...base, foreground: true, fromSubagent: true, subagentName: 'explorer' })
    expect(r.background).toBe(false)
    expect(r.overrideNote).toBeUndefined()
  })
})

describe('spawn_subagent GitHub review check', () => {
  const review_identity = {
    repo: 'Acme/Widgets',
    pull_request: 42,
    head_sha: 'a'.repeat(40),
    base_sha: 'b'.repeat(40),
    review_kind: 'review' as const,
  }

  async function attachCheckPublisher() {
    const started: string[] = []
    let resolveFinished: (outcome: ReviewCheckOutcome) => void = () => {}
    const finished = new Promise<ReviewCheckOutcome>((resolve) => {
      resolveFinished = resolve
    })
    const publisher: ReviewCheckPublisher = {
      start: async (key) => {
        started.push(`${key.repo}#${key.pullRequest}@${key.headSha}`)
        return { mode: 'status' }
      },
      finish: async (_key, _ref, outcome) => {
        resolveFinished(outcome)
        return 'published'
      },
    }
    await githubReviewChecks.attach({
      publisher,
      store: { load: async () => [], save: async () => {} },
      logger: { info: () => {}, warn: () => {} },
    })
    return { started, finished, detach: () => githubReviewChecks.detach(publisher) }
  }

  function reviewerTools(session: StubSession) {
    const liveRegistry = new LiveSubagentRegistry()
    const { registry } = reviewerRegistry()
    const getOrigin = (): SessionOrigin => ({ kind: 'tui', sessionId: 'ses_parent' })
    const spawn = createSpawnSubagentTool({
      registry,
      liveRegistry,
      createSessionForSubagent: async () => session,
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin,
      generateTaskId: () => 'bg_check1',
    })
    const cancel = createSubagentCancelTool({ liveRegistry, getOrigin, callerSessionId: 'ses_parent' })
    return { spawn, cancel }
  }

  test('an accepted cancellation settles the check as cancelled even while completion stays wedged', async () => {
    // given: a reviewer whose prompt never resolves, even after abort
    const checks = await attachCheckPublisher()
    const session = stubSession()
    session.prompt = () => new Promise<void>(() => {})
    const { spawn, cancel } = reviewerTools(session)

    try {
      // when: the reviewer is spawned for a PR head and the cancellation is accepted
      await spawn.execute(
        'call_1',
        { subagent_type: 'reviewer', prompt: 'review it', review_identity },
        undefined,
        undefined,
        ctx,
      )
      const cancelled = await cancel.execute('call_2', { task_id: 'bg_check1' }, undefined, undefined, ctx)

      // then: the check started on that commit and ended as a cancellation without waiting on completion
      expect(cancelled.details).toMatchObject({ ok: true, alreadyDone: false })
      expect(checks.started).toEqual([`acme/widgets#42@${'a'.repeat(40)}`])
      expect(await checks.finished).toEqual({ kind: 'cancelled', reason: 'the review was cancelled' })
    } finally {
      checks.detach()
    }
  })

  test('a rejected cancellation followed by a reviewer failure reports the failure', async () => {
    // given: a reviewer whose abort is refused and whose prompt later fails
    const checks = await attachCheckPublisher()
    const session = stubSession()
    let failPrompt: (error: Error) => void = () => {}
    session.prompt = () =>
      new Promise<void>((_resolve, reject) => {
        failPrompt = reject
      })
    session.abort = async () => {
      throw new Error('provider refused abort')
    }
    const { spawn, cancel } = reviewerTools(session)

    try {
      // when: cancellation is rejected and the reviewer then fails
      await spawn.execute(
        'call_1',
        { subagent_type: 'reviewer', prompt: 'review it', review_identity },
        undefined,
        undefined,
        ctx,
      )
      const cancelled = await cancel.execute('call_2', { task_id: 'bg_check1' }, undefined, undefined, ctx)
      failPrompt(new Error('provider exploded'))

      // then: the check fails instead of being reported as a cancellation
      expect(cancelled.details).toEqual({ ok: false, error: 'abort failed: provider refused abort' })
      expect(await checks.finished).toMatchObject({ kind: 'failed' })
    } finally {
      checks.detach()
    }
  })
})

describe('spawn_subagent reviewer runs', () => {
  const review_identity = {
    repo: 'Acme/Widgets',
    pull_request: 42,
    head_sha: 'A'.repeat(40),
    base_sha: 'b'.repeat(40),
    review_kind: 'review' as const,
  }

  afterEach(() => __resetReviewerRunsForTest())

  async function runReviewerToCompletion(session: StubSession): Promise<void> {
    const stream = createStream()
    const completed = Promise.withResolvers<void>()
    stream.subscribe({ target: { kind: 'broadcast' } }, (msg) => {
      if ((msg.payload as { kind?: string }).kind === 'subagent.completed') completed.resolve()
    })
    const { registry } = reviewerRegistry()
    const spawn = createSpawnSubagentTool({
      registry,
      liveRegistry: new LiveSubagentRegistry(),
      createSessionForSubagent: async () => session,
      agentDir: '/agent',
      parentSessionId: 'ses_parent',
      getOrigin: () => ({ kind: 'tui', sessionId: 'ses_parent' }),
      stream,
      generateTaskId: () => 'bg_run1',
    })
    await spawn.execute(
      'call_1',
      { subagent_type: 'reviewer', prompt: 'review it', review_identity },
      undefined,
      undefined,
      ctx,
    )
    await completed.promise
  }

  test('a reviewer that returns a verdict records a run for the head it reviewed', async () => {
    await runReviewerToCompletion(
      emittingSession(() => ({
        type: 'message_end',
        message: { content: '<review><summary>ok</summary><verdict>approve</verdict></review>' },
      })),
    )

    expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 42, headSha: 'a'.repeat(40) })).toBe(true)
    expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 42, headSha: 'c'.repeat(40) })).toBe(false)
  })

  test.each([
    ['approve', { verdict: 'approve', headSha: 'a'.repeat(40) }],
    ['request-changes', { verdict: 'request-changes', headSha: 'a'.repeat(40) }],
    ['comment', undefined],
  ] as const)('a reviewer verdict of %s leaves %p owed to the spawning session', async (verdict, owed) => {
    await runReviewerToCompletion(
      emittingSession(() => ({
        type: 'message_end',
        message: { content: `<review><summary>ok</summary><verdict>${verdict}</verdict></review>` },
      })),
    )

    expect(takeUnpostedReviewerVerdict({ sessionId: 'ses_parent', repo: 'acme/widgets', pullRequest: 42 })).toEqual(
      owed,
    )
  })

  test('a real verdict counts when a finding quotes other verdict markup', async () => {
    await runReviewerToCompletion(
      emittingSession(() => ({
        type: 'message_end',
        message: {
          content:
            '<review><finding>Docs show <verdict>approve</verdict> as an example.</finding><verdict>request-changes</verdict></review>',
        },
      })),
    )

    expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 42, headSha: 'a'.repeat(40) })).toBe(true)
  })

  test('a verdict counts even when a finding quotes the incomplete sentinel', async () => {
    await runReviewerToCompletion(
      emittingSession(() => ({
        type: 'message_end',
        message: {
          content: `<review><finding>The prompt mentions ${INCOMPLETE_REVIEW_VERDICT}.</finding><verdict>comment</verdict></review>`,
        },
      })),
    )

    expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 42, headSha: 'a'.repeat(40) })).toBe(true)
  })

  test.each([
    ['no review block', null],
    ['a review without a verdict', '<review><summary>Looks fine.</summary></review>'],
    ['the incomplete-review verdict', `<review><verdict>${INCOMPLETE_REVIEW_VERDICT}</verdict></review>`],
    [
      'only verdict markup quoted in a finding',
      '<review><finding>Docs show <verdict>approve</verdict> as an example.</finding></review>',
    ],
  ])('a reviewer that ends with %s records no run', async (_label, content) => {
    await runReviewerToCompletion(
      content === null ? stubSession() : emittingSession(() => ({ type: 'message_end', message: { content } })),
    )

    expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 42, headSha: 'a'.repeat(40) })).toBe(false)
  })

  test('a reviewer that fails records no run', async () => {
    const session = stubSession()
    session.prompt = async () => {
      throw new Error('provider exploded')
    }

    await runReviewerToCompletion(session)

    expect(hasReviewerRun({ repo: 'acme/widgets', pullRequest: 42, headSha: 'a'.repeat(40) })).toBe(false)
  })
})

describe('createSpawnSubagentTool — todo reminder on background spawns', () => {
  async function backgroundSpawnText(
    origin: SessionOrigin,
    seed: Todo[] = [],
    extra: { allowBackgroundFromSubagent?: boolean; run_in_foreground?: boolean; unreadableTodos?: boolean } = {},
  ): Promise<string> {
    const agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-spawn-todo-'))
    try {
      const scope = resolveTodoScope(origin)
      if (scope !== null && seed.length > 0) await writeTodos(agentDir, scope, seed)
      // A directory where the scope's todo file belongs makes the read fail (EISDIR) on every platform.
      if (extra.unreadableTodos === true && scope !== null)
        await mkdir(todoContentPath(agentDir, scope), { recursive: true })
      const tool = createSpawnSubagentTool({
        registry: makeRegistry(),
        liveRegistry: new LiveSubagentRegistry(),
        createSessionForSubagent: async () => stubSession(),
        agentDir,
        parentSessionId: 'ses_parent',
        getOrigin: () => origin,
        generateTaskId: () => 'bg_todo1',
        now: () => 1_000,
        stream: createStream(),
        ...(extra.allowBackgroundFromSubagent !== undefined
          ? { allowBackgroundFromSubagent: extra.allowBackgroundFromSubagent }
          : {}),
      })
      const result = await tool.execute(
        'call_todo',
        {
          subagent_type: 'explorer',
          prompt: '저장소 구조를 살펴봐 주세요.',
          ...(extra.run_in_foreground !== undefined ? { run_in_foreground: extra.run_in_foreground } : {}),
        },
        undefined,
        undefined,
        ctx,
      )
      expect(result.details).toMatchObject({ ok: true, mode: 'background' })
      return result.content[0]?.type === 'text' ? result.content[0].text : ''
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  }

  const TUI: SessionOrigin = { kind: 'tui', sessionId: 'ses_parent' }

  test('asks a session with no open todos to record what remains', async () => {
    expect(await backgroundSpawnText(TUI)).toContain(SPAWN_TODO_REMINDER)
  })

  test('treats a list with only finished items as no list', async () => {
    expect(await backgroundSpawnText(TUI, [{ content: 'done already', status: 'completed' }])).toContain(
      SPAWN_TODO_REMINDER,
    )
  })

  test('stays quiet when the session already tracks open todos', async () => {
    const text = await backgroundSpawnText(TUI, [{ content: 'report the result', status: 'pending' }])
    expect(text).toContain('in background')
    expect(text).not.toContain(SPAWN_TODO_REMINDER)
  })

  test('an unreadable todo list skips the note and keeps the launch', async () => {
    const text = await backgroundSpawnText(TUI, [], { unreadableTodos: true })
    expect(text).toContain('in background')
    expect(text).not.toContain(SPAWN_TODO_REMINDER)
  })

  test('stays quiet for a subagent, which owns no todo list', async () => {
    const origin: SessionOrigin = {
      kind: 'subagent',
      subagent: 'planner',
      parentSessionId: 'ses_parent',
      spawnedByOrigin: TUI,
    }
    const text = await backgroundSpawnText(origin, [], { allowBackgroundFromSubagent: true, run_in_foreground: false })
    expect(text).toContain('in background')
    expect(text).not.toContain(SPAWN_TODO_REMINDER)
  })
})
