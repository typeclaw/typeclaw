import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as FakeTimers from '@sinonjs/fake-timers'

type Clock = FakeTimers.Clock

import type { AgentSession } from '@/agent'
import { invokeSubagent, type CreateSessionForSubagent, type CreateSessionForSubagentResult } from '@/agent/subagents'
import { __resetConfigForTesting, reloadConfig } from '@/config/config'
import { noopPermissionService } from '@/permissions'
import type {
  ChannelMessageUnreadEvent,
  HookContext,
  PluginContext,
  PluginExports,
  PluginLogger,
  SessionEndEvent,
  SessionIdleEvent,
} from '@/plugin'
import { createPluginContext, createPluginLogger, type SpawnSubagentFn } from '@/plugin/context'
import { formatLocalDate } from '@/shared'
import { rmTempDir } from '@/test-helpers/rm-temp-dir'

import { advanceWatermarkTool } from './append-tool'
import memoryPlugin, { createMemoryPluginForTests, type MemoryPluginDeps } from './index'
import { streamFilePath } from './paths'
import { MEMORY_SCOUT_SCHEDULE } from './scout'
import { VectorStore } from './vector/store'

// Fake timers replace ~10s of real setTimeout waits used to exercise the idle
// debouncer and spawn-timeout race. Date is included in `toFake` so the
// per-agent spawn serialization tests' `Date.now()` non-overlap assertions
// observe the fake clock instead of wall-clock skew.
let clock: Clock | null = null

function installFakeClock(): void {
  clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
}

async function uninstallFakeClock(): Promise<void> {
  // Drain any in-flight spawn-chain microtasks AND advance any leftover fake
  // timers (e.g. the session startup timer the runtime clears in a
  // `finally` block) so they settle before the clock is uninstalled. Without
  // this, a pending fake-timer outlives the install and resumes against real
  // time in the next test, intermittently corrupting per-test assertions.
  if (clock) {
    await clock.runAllAsync()
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
    clock.uninstall()
    clock = null
  }
}

async function tickMs(ms: number): Promise<void> {
  if (!clock) throw new Error('clock not installed; call installFakeClock() in beforeEach')
  // The fire chain awaits real fs.stat (libuv) AND faked setTimeout chained
  // AFTER it (e.g. mock spawnSubagent's spawnDelayMs). One big tickAsync(ms)
  // fires only the setTimeouts scheduled BEFORE the first libuv yield — every
  // subsequent chain link's setTimeout is registered later, after a real
  // event-loop turn settles its predecessor's fs.stat. So we interleave:
  // advance some fake time, yield to libuv, advance more, yield again.
  let remaining = ms
  while (remaining > 0) {
    const step = Math.min(remaining, 25)
    await clock.tickAsync(step)
    remaining -= step
    for (let j = 0; j < 5; j++) await new Promise((r) => setImmediate(r))
  }
  for (let j = 0; j < 30; j++) await new Promise((r) => setImmediate(r))
}

// Wait for a condition that depends on the spawn chain settling. Use this when
// asserting on captured side effects (`spawned`, `logs.info`) after tickMs,
// since libuv-and-faked-setTimeout interleavings can leave the final chain
// link's microtasks pending past the last drain cycle. The poll uses real
// setImmediate (libuv) not the fake clock.
//
// `timeoutMs` bounds the wall-clock budget rather than counting `setImmediate`
// iterations. Under `bun test --parallel` (18 workers on a typical dev box),
// libuv's threadpool can saturate to the point where a worker's `fs.readdir`
// callback sits queued for hundreds of ms while this worker's event loop
// keeps firing `setImmediate` callbacks. An iteration-count cap exhausts in
// <50ms under contention, well before the fs chain — `loadAllShards` ->
// `fs.readdir` -> N x `fs.stat` -> `fs.readFile` -> faked-setTimeout ->
// spawn.push — actually settles. 10s is roomy enough for any plausibly
// correct chain and matches Bun's default per-test timeout.
//
// Uses `performance.now()` rather than `Date.now()` because several describe
// blocks (`session.idle hook (debouncer)`, `session.end hook`, etc.) install
// sinon fake timers with `Date` in `toFake`. Under a faked `Date`,
// `Date.now()` does not advance between `setImmediate` ticks, so a
// `Date.now()`-based deadline never expires and a failure path becomes a
// permanent hang. `performance.now()` is NOT in any test's `toFake` list,
// so it tracks wall clock under both real and faked Date.
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setImmediate(r))
  }
  throw new Error(`waitFor(${label}) exhausted ${timeoutMs}ms without predicate becoming true`)
}

type SpawnCall = { name: string; payload: unknown; options: unknown; startedAt: number; finishedAt: number }

type CapturedLogs = { info: string[]; warn: string[]; error: string[] }

function makeCapturingLogger(): { logger: PluginLogger; logs: CapturedLogs } {
  const logs: CapturedLogs = { info: [], warn: [], error: [] }
  const logger: PluginLogger = {
    info: (m) => logs.info.push(m),
    warn: (m) => logs.warn.push(m),
    error: (m) => logs.error.push(m),
  }
  return { logger, logs }
}

async function bootMemoryPlugin(
  agentDir: string,
  rawConfig: unknown,
  options: { logger?: PluginLogger; spawnDelayMs?: number; spawnSubagent?: SpawnSubagentFn } = {},
): Promise<{
  exports: PluginExports
  spawned: SpawnCall[]
  started: { name: string; payload: unknown; options: unknown }[]
  ctx: PluginContext<unknown>
}> {
  const spawned: SpawnCall[] = []
  // `started` captures the spawn invocation BEFORE the artificial delay, so
  // tests that detach the spawn can distinguish "spawn was kicked off" from
  // "spawn completed". `spawned` records the post-delay completion.
  const started: { name: string; payload: unknown; options: unknown }[] = []
  const memoryPlugin = createMemoryPluginWithStoreCapture()
  const parsed = memoryPlugin.configSchema!.safeParse(rawConfig)
  if (!parsed.success) throw new Error(`config invalid: ${parsed.error.message}`)
  const spawnDelayMs = options.spawnDelayMs ?? 0
  const ctx = createPluginContext({
    name: 'memory',
    version: undefined,
    agentDir,
    config: parsed.data,
    logger: options.logger ?? createPluginLogger('memory'),
    permissions: noopPermissionService,
    spawnSubagent: async (name, payload, spawnOptions) => {
      started.push({ name, payload, options: spawnOptions })
      const startedAt = Date.now()
      await options.spawnSubagent?.(name, payload, spawnOptions)
      if (spawnDelayMs > 0) await new Promise((r) => setTimeout(r, spawnDelayMs))
      const finishedAt = Date.now()
      spawned.push({ name, payload, options: spawnOptions, startedAt, finishedAt })
    },
    isBooted: () => true,
  })
  const exports = await memoryPlugin.plugin(ctx)
  return { exports, spawned, started, ctx }
}

function createMemoryPluginWithStoreCapture(overrides: Partial<MemoryPluginDeps> = {}) {
  return createMemoryPluginForTests({
    ...overrides,
    openAppendVectorStore: (dir) => () => VectorStore.open(join(dir, 'memory', '.vectors', 'index.db')),
  })
}

let agentDir: string

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'memory-plugin-'))
})

afterEach(async () => {
  await rmTempDir(agentDir)
})

describe('experimental.aggressiveMemory', () => {
  afterEach(() => {
    __resetConfigForTesting()
  })

  const unread = (count: number): ChannelMessageUnreadEvent => ({
    adapter: 'slack',
    workspace: 'T0123456789',
    workspaceName: 'acme-corp',
    chat: 'C0123456789',
    chatName: 'design',
    thread: null,
    parentChat: 'C0000000001',
    parentChatName: 'general',
    messages: Array.from({ length: count }, (_, i) => ({
      authorId: 'U1',
      authorName: 'Alice',
      authorIsBot: false,
      text: `메시지 ${i}`,
      ts: 1_700_000_000_000 + i,
      receivedAt: 1_700_000_000_000 + i,
    })),
  })

  test('off by default: no unread hook and no distiller', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})
    expect(exports.hooks?.['channel.message.unread']).toBeUndefined()
    expect(exports.subagents?.['memory-ingest']).toBeUndefined()
    expect(exports.cronJobs?.['memory-scout']).toBeUndefined()
  })

  test('on: schedules the daily memory scout as a plain prompt job', async () => {
    await writeFile(join(agentDir, 'typeclaw.json'), JSON.stringify({ experimental: { aggressiveMemory: true } }))
    reloadConfig(agentDir)
    const { exports } = await bootMemoryPlugin(agentDir, {})
    const scout = exports.cronJobs?.['memory-scout']
    expect(scout).toMatchObject({ kind: 'prompt', schedule: MEMORY_SCOUT_SCHEDULE })
    // No subagent: the scout runs as a fresh session with the agent's own tools.
    expect(scout).not.toHaveProperty('subagent')
    // The scout recognizes its own feeds by the job id the watch store records.
    expect(scout?.kind === 'prompt' ? scout.prompt : '').toContain('"createdByJob":"__plugin_memory_memory-scout"')
  })

  test('on: a full batch of unread messages spawns the distiller with the conversation', async () => {
    // given
    await writeFile(join(agentDir, 'typeclaw.json'), JSON.stringify({ experimental: { aggressiveMemory: true } }))
    reloadConfig(agentDir)
    let spawnedIngest!: (payload: unknown) => void
    const ingestPayload = new Promise<unknown>((resolve) => {
      spawnedIngest = resolve
    })
    const { exports } = await bootMemoryPlugin(
      agentDir,
      {},
      {
        spawnSubagent: async (name, payload, options) => {
          if (name === 'memory-ingest') spawnedIngest({ payload, options })
        },
      },
    )
    expect(exports.subagents?.['memory-ingest']).toBeDefined()

    // when
    await exports.hooks!['channel.message.unread']!(unread(50), {} as HookContext)

    // then
    const { payload, options } = (await ingestPayload) as { payload: unknown; options: unknown }
    // The chat routes the distiller's model; the system origin keeps its authority.
    expect(options).toMatchObject({
      spawnedByOrigin: {
        kind: 'system',
        component: 'memory-ingest',
        triggeredBy: { kind: 'channel', adapter: 'slack', workspace: 'T0123456789', chat: 'C0123456789' },
      },
    })
    expect(payload).toMatchObject({
      agentDir,
      source: 'channel:slack:T0123456789:C0123456789',
      where: {
        adapter: 'slack',
        chat: 'C0123456789',
        chatName: 'design',
        workspaceName: 'acme-corp',
        parentChat: 'C0000000001',
        parentChatName: 'general',
      },
      items: expect.arrayContaining([
        {
          anchor: '1700000000000',
          author: 'Alice',
          authorIsBot: false,
          text: '메시지 0',
          observedAt: 1_700_000_000_000,
        },
      ]),
    })
  })
})

describe('experimental.aggressiveMemory watch feeds', () => {
  afterEach(() => {
    __resetConfigForTesting()
  })

  test('a full batch of memory-watch items spawns the distiller labeled with the watch', async () => {
    // given
    await writeFile(join(agentDir, 'typeclaw.json'), JSON.stringify({ experimental: { aggressiveMemory: true } }))
    reloadConfig(agentDir)
    let spawnedIngest!: (payload: unknown) => void
    const ingestPayload = new Promise<unknown>((resolve) => {
      spawnedIngest = resolve
    })
    const { exports } = await bootMemoryPlugin(
      agentDir,
      {},
      {
        spawnSubagent: async (name, payload) => {
          if (name === 'memory-ingest') spawnedIngest(payload)
        },
      },
    )

    // when
    await exports.hooks!['watch.items']!(
      {
        watchId: 'w1',
        description: 'Inbox',
        items: Array.from({ length: 50 }, (_, i) => `새 메일 ${i}`),
      },
      {} as HookContext,
    )

    // then
    expect(await ingestPayload).toMatchObject({
      agentDir,
      source: 'watch:w1',
      label: 'watch "Inbox"',
      items: expect.arrayContaining([expect.objectContaining({ author: '', text: '새 메일 0' })]),
    })
  })
})

describe('memory plugin shape', () => {
  test('exposes memory subagents and public memory tools', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})
    expect(Object.keys(exports.subagents ?? {})).toEqual(expect.arrayContaining(['memory-logger', 'dreaming']))
    expect(exports.tools?.memory_search).toBeDefined()
    expect(exports.tools?.memory_remember).toBeDefined()
  })

  test('registers a dreaming cron job with the configured schedule', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, { dreaming: { schedule: '*/5 * * * *' } })
    const cron = exports.cronJobs?.dreaming
    expect(cron).toBeDefined()
    expect(cron!.schedule).toBe('*/5 * * * *')
    expect(cron!.kind).toBe('prompt')
    if (cron!.kind === 'prompt') {
      expect(cron!.subagent).toBe('dreaming')
      expect(cron!.payload).toEqual({ agentDir })
    }
  })

  test('accepts five-field dreaming schedules with extra whitespace', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, { dreaming: { schedule: '  */5   * * * *  ' } })

    expect(exports.cronJobs?.dreaming?.schedule).toBe('  */5   * * * *  ')
  })

  test('registers the dreaming cron job with the default schedule when dreaming is not configured', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, { idleMs: 5000 })
    expect(exports.cronJobs?.dreaming?.schedule).toBe('*/30 * * * *')
  })

  test('default config injects an idleMs of 60 seconds and a default dreaming schedule', async () => {
    const parsed = memoryPlugin.configSchema!.safeParse({})
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect((parsed.data as { idleMs: number }).idleMs).toBe(60_000)
    }

    // The idle-spawn gate defaults to a channel-native threshold: TypeClaw is
    // channel-native, so the common session is a busy group chat where a
    // 3-line bar barely dampened empty memory-logger spawns.
    const gate = memoryPlugin.configSchema!.safeParse({})
    if (gate.success) {
      expect((gate.data as { minIdleDeltaLines: number }).minIdleDeltaLines).toBe(20)
    }

    const { exports: noDream } = await bootMemoryPlugin(agentDir, {})
    expect(noDream.cronJobs?.dreaming?.schedule).toBe('*/30 * * * *')

    const { exports: withDream } = await bootMemoryPlugin(agentDir, { dreaming: {} })
    expect(withDream.cronJobs?.dreaming?.schedule).toBe('*/30 * * * *')
  })

  test('rejects invalid cron expression in dreaming.schedule', async () => {
    await expect(bootMemoryPlugin(agentDir, { dreaming: { schedule: 'not a cron' } })).rejects.toThrow(/cron/i)
  })

  test('rejects second-level dreaming schedules to prevent tight cron loops', async () => {
    await expect(bootMemoryPlugin(agentDir, { dreaming: { schedule: '* * * * * *' } })).rejects.toThrow(/five-field/i)
  })

  test('rejects idleMs below the 1000ms minimum (lower bound prevents memory-logger thrash)', async () => {
    await expect(bootMemoryPlugin(agentDir, { idleMs: 500 })).rejects.toThrow()
  })
})

describe('session.idle hook (debouncer)', () => {
  beforeEach(installFakeClock)
  afterEach(uninstallFakeClock)

  test('does NOT spawn memory-logger synchronously on idle', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }
    await exports.hooks!['session.idle']!(event, { agentDir, pluginName: 'memory', logger: createPluginLogger('m') })
    expect(spawned).toHaveLength(0)
  })

  test('spawns memory-logger after idleMs elapses with no further idle events', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }
    await exports.hooks!['session.idle']!(event, { agentDir, pluginName: 'memory', logger: createPluginLogger('m') })

    await tickMs(1100)
    await waitFor(() => spawned.length >= 1, 'spawned.length>=1')

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.name).toBe('memory-logger')
    expect(spawned[0]!.payload).toEqual({
      parentSessionId: 'ses_a',
      parentTranscriptPath: '/tmp/t.jsonl',
      agentDir,
    })
  })

  test('passes conversation origin to memory-logger payload', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const origin: SessionIdleEvent['origin'] = {
      kind: 'channel',
      adapter: 'slack-bot',
      workspace: 'T123',
      workspaceName: 'Acme',
      chat: 'C456',
      chatName: 'infra',
      thread: '171234.0001',
      lastInboundAuthorId: 'U1',
      participants: [
        {
          authorId: 'U1',
          authorName: 'Neo',
          firstMessageAt: 1000,
          lastMessageAt: 2000,
          messageCount: 2,
        },
      ],
    }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0, origin }

    await exports.hooks!['session.idle']!(event, { agentDir, pluginName: 'memory', logger: createPluginLogger('m') })
    await tickMs(1100)
    await waitFor(() => spawned.length >= 1, 'spawned.length>=1')

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.payload).toEqual({
      parentSessionId: 'ses_a',
      parentTranscriptPath: '/tmp/t.jsonl',
      agentDir,
      origin,
    })
  })

  test('rapid idle events debounce: only one spawn after the LAST idle + idleMs', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(400)
    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(400)
    await exports.hooks!['session.idle']!(event, ctx)

    expect(spawned).toHaveLength(0)

    await tickMs(1200)
    await waitFor(() => spawned.length >= 1, 'spawned.length>=1')

    expect(spawned).toHaveLength(1)
  })

  test('different sessionIds get independent timers', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: '/tmp/a.jsonl', idleMs: 0 }, ctx)
    await exports.hooks!['session.idle']!({ sessionId: 'ses_b', parentTranscriptPath: '/tmp/b.jsonl', idleMs: 0 }, ctx)

    await tickMs(1200)
    await waitFor(() => spawned.length >= 2, 'spawned.length>=2')

    expect(spawned).toHaveLength(2)
    const sessions = spawned.map((c) => (c.payload as { parentSessionId: string }).parentSessionId).sort()
    expect(sessions).toEqual(['ses_a', 'ses_b'])
  })

  test('does NOT spawn when parentTranscriptPath is undefined (e.g. no persisted transcript)', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: undefined, idleMs: 0 }
    await exports.hooks!['session.idle']!(event, { agentDir, pluginName: 'memory', logger: createPluginLogger('m') })

    await tickMs(1200)

    expect(spawned).toHaveLength(0)
  })

  test('does NOT spawn for subagent-origin idle events (prevents memory-logger self-recursion)', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const origin: SessionIdleEvent['origin'] = {
      kind: 'subagent',
      subagent: 'memory-logger',
      parentSessionId: 'ses_parent',
    }
    const event: SessionIdleEvent = {
      sessionId: 'ses_subagent',
      parentTranscriptPath: '/tmp/subagent-transcript.jsonl',
      idleMs: 0,
      origin,
    }
    await exports.hooks!['session.idle']!(event, { agentDir, pluginName: 'memory', logger: createPluginLogger('m') })

    await tickMs(1200)

    expect(spawned).toHaveLength(0)
  })
})

describe('session.end hook', () => {
  beforeEach(installFakeClock)
  afterEach(uninstallFakeClock)

  test('cancels the idle timer and spawns memory-logger immediately on close', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 10_000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }, ctx)
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)

    await waitFor(() => spawned.length >= 1, 'memory-logger spawn on session.end')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.name).toBe('memory-logger')
  })

  test('on close without a prior idle event, does NOT spawn (no transcript path is known)', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 10_000 })
    await exports.hooks!['session.end']!({ sessionId: 'ses_unknown' } as SessionEndEvent, {
      agentDir,
      pluginName: 'memory',
      logger: createPluginLogger('m'),
    })
    expect(spawned).toHaveLength(0)
  })

  test('does NOT spawn for subagent-origin end events (prevents memory-logger self-recursion)', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 10_000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.end']!(
      {
        sessionId: 'ses_subagent',
        origin: { kind: 'subagent', subagent: 'memory-logger', parentSessionId: 'ses_parent' },
      } as SessionEndEvent,
      ctx,
    )

    expect(spawned).toHaveLength(0)
  })

  test('after close, no further pending timer fires', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 1000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }, ctx)
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)

    await waitFor(() => spawned.length >= 1, 'session-end spawn settles')
    await tickMs(1200)

    expect(spawned).toHaveLength(1)
  })
})

// Regression guard for the user-visible Discord channel-silence bug: when the
// router's stale-rollover path calls `tearDownLive(existing)`, it awaits
// `fireSessionEnd` which awaits this hook. If the hook awaited the
// memory-logger spawn (which takes 20+ seconds on a real transcript), the
// new session's cold-start would block for the full subagent runtime — observed
// as ~28s of channel silence between inbound message and any reply. The
// detached `void fireMemoryLogger(...)` keeps the hook fast while
// `spawnChain` preserves the agentDir-keyed serialization invariant.
describe('session.end channel-silence regression guard', () => {
  test('session.end returns synchronously even when memory-logger spawn is slow', async () => {
    const SLOW_SPAWN_MS = 1000
    const { exports, spawned } = await bootMemoryPlugin(
      agentDir,
      { idleMs: 60_000, bufferBytes: 0 },
      { spawnDelayMs: SLOW_SPAWN_MS },
    )
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }, ctx)

    const start = performance.now()
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)
    const elapsed = performance.now() - start

    // The hook must return well under SLOW_SPAWN_MS — it's detached from
    // the spawn. 100ms is a generous ceiling for synchronous bookkeeping
    // under worker contention; the production user-visible bug had this
    // path blocking for 22 seconds.
    expect(elapsed).toBeLessThan(100)
    expect(spawned).toHaveLength(0)

    await waitFor(() => spawned.length >= 1, 'spawn eventually completes via chain')
    expect(spawned).toHaveLength(1)
  })
})

describe('bufferBytes config', () => {
  test('defaults to 500_000 when omitted', async () => {
    const parsed = memoryPlugin.configSchema!.safeParse({})
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect((parsed.data as { bufferBytes: number }).bufferBytes).toBe(500_000)
    }
  })

  test('accepts 0 to disable', async () => {
    const parsed = memoryPlugin.configSchema!.safeParse({ bufferBytes: 0 })
    expect(parsed.success).toBe(true)
  })

  test('rejects values between 1 and 9_999 (would thrash the subagent)', async () => {
    await expect(bootMemoryPlugin(agentDir, { bufferBytes: 5000 })).rejects.toThrow()
  })

  test('accepts values >= 10_000', async () => {
    const parsed = memoryPlugin.configSchema!.safeParse({ bufferBytes: 10_000 })
    expect(parsed.success).toBe(true)
  })

  test('rejects negative values', async () => {
    await expect(bootMemoryPlugin(agentDir, { bufferBytes: -1 })).rejects.toThrow()
  })
})

describe('session.idle hook (buffer-bytes ceiling)', () => {
  test('does NOT fire on the first idle event (initializes baseline)', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'x'.repeat(50_000))

    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 60_000, bufferBytes: 10_000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }, ctx)

    expect(spawned).toHaveLength(0)
  })

  test('queues extraction as soon as growth reaches bufferBytes without waiting for it to finish', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'x'.repeat(1000))

    const finish = Promise.withResolvers<void>()
    const { exports, started, spawned } = await bootMemoryPlugin(
      agentDir,
      { idleMs: 60_000, bufferBytes: 10_000 },
      { spawnSubagent: () => finish.promise },
    )
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: first idle initializes baseline at 1000 bytes
    await exports.hooks!['session.idle']!(event, ctx)
    expect(spawned).toHaveLength(0)

    // when: transcript grows by 10_000 bytes and another idle fires
    await appendFile(transcript, 'y'.repeat(10_000))
    try {
      await exports.hooks!['session.idle']!(event, ctx)
      await waitFor(() => started.length === 1, 'buffer trip starts without a debounce')
      expect(spawned).toHaveLength(0)
      expect(started[0]?.name).toBe('memory-logger')
    } finally {
      finish.resolve()
      await waitFor(() => spawned.length === 1, 'buffer trip completes')
    }
  })

  test('does NOT fire when growth is below bufferBytes', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'x'.repeat(1000))

    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 60_000, bufferBytes: 10_000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await appendFile(transcript, 'y'.repeat(9_999))
    await exports.hooks!['session.idle']!(event, ctx)

    expect(spawned).toHaveLength(0)
  })

  test('resets baseline after spawn so next ceiling requires another bufferBytes of growth', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, '')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 60_000, bufferBytes: 10_000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: baseline at 0 bytes
    await exports.hooks!['session.idle']!(event, ctx)
    expect(spawned).toHaveLength(0)

    // when: 10_000 bytes appended → first trip
    await appendFile(transcript, 'a'.repeat(10_000))
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length === 1, 'first buffer trip')
    expect(spawned).toHaveLength(1)

    // and: only 5_000 more bytes appended → no second trip
    await appendFile(transcript, 'b'.repeat(5_000))
    await exports.hooks!['session.idle']!(event, ctx)
    expect(spawned).toHaveLength(1)

    // and: another 5_000 bytes (10_000 since last spawn) → second trip
    await appendFile(transcript, 'c'.repeat(5_000))
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length === 2, 'second buffer trip')
    expect(spawned).toHaveLength(2)
  })

  test('disabled when bufferBytes is 0 (idle-only legacy behavior)', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'x'.repeat(1000))

    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 60_000, bufferBytes: 0 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await appendFile(transcript, 'y'.repeat(1_000_000))
    await exports.hooks!['session.idle']!(event, ctx)

    expect(spawned).toHaveLength(0)
  })

  test('fail-opens when transcript file does not exist (no spawn, no crash)', async () => {
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 60_000, bufferBytes: 10_000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = {
      sessionId: 'ses_a',
      parentTranscriptPath: join(agentDir, 'does-not-exist.jsonl'),
      idleMs: 0,
    }

    await exports.hooks!['session.idle']!(event, ctx)
    await exports.hooks!['session.idle']!(event, ctx)

    expect(spawned).toHaveLength(0)
  })

  test('different sessions track buffers independently', async () => {
    const transcriptA = join(agentDir, 'a.jsonl')
    const transcriptB = join(agentDir, 'b.jsonl')
    await writeFile(transcriptA, '')
    await writeFile(transcriptB, '')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 60_000, bufferBytes: 10_000 })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    // given: baselines at 0 for both
    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: transcriptA, idleMs: 0 }, ctx)
    await exports.hooks!['session.idle']!({ sessionId: 'ses_b', parentTranscriptPath: transcriptB, idleMs: 0 }, ctx)

    // when: A grows by 10_000 but B does not
    await appendFile(transcriptA, 'a'.repeat(10_000))
    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: transcriptA, idleMs: 0 }, ctx)
    await exports.hooks!['session.idle']!({ sessionId: 'ses_b', parentTranscriptPath: transcriptB, idleMs: 0 }, ctx)

    // then: only A's session triggered a spawn
    await waitFor(() => spawned.length === 1, 'session A buffer trip')
    expect(spawned).toHaveLength(1)
    expect((spawned[0]!.payload as { parentSessionId: string }).parentSessionId).toBe('ses_a')
  })
})

describe('session.idle min-delta gate', () => {
  beforeEach(installFakeClock)
  afterEach(uninstallFakeClock)

  test('skips idle spawn when transcript line growth is below minIdleDeltaLines', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a\nb\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 1000,
      bufferBytes: 0,
      minIdleDeltaLines: 3,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: 2-line transcript, no prior spawn (baseline absent → 0). Delta=2 < 3.
    await exports.hooks!['session.idle']!(event, ctx)
    // when: idleMs elapses (gate runs at timer-fire)
    await tickMs(1100)
    await tickMs(50)
    // then: no spawn
    expect(spawned).toHaveLength(0)
  })

  test('fires idle spawn when transcript line growth meets minIdleDeltaLines', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a\nb\nc\nd\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 1000,
      bufferBytes: 0,
      minIdleDeltaLines: 3,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // 4 lines, baseline=0, delta=4 >= 3 → spawn
    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(1100)
    await waitFor(() => spawned.length >= 1, 'idle spawn fires when delta >= minIdleDeltaLines')
    expect(spawned).toHaveLength(1)
  })

  test('skips subsequent idle spawn when new lines since last spawn is below threshold', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a\nb\nc\nd\ne\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 1000,
      bufferBytes: 0,
      minIdleDeltaLines: 3,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: first idle spawns (5 lines vs baseline 0)
    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(1100)
    await waitFor(() => spawned.length >= 1, 'first idle spawns')
    expect(spawned).toHaveLength(1)

    // when: 2 more lines arrive (delta = 2 from baseline of 5) and idle fires again
    await appendFile(transcript, 'f\ng\n')
    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(1100)
    // then: no second spawn (2 < 3)
    expect(spawned).toHaveLength(1)

    // and: when one more line arrives (delta = 3), idle does spawn
    await appendFile(transcript, 'h\n')
    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(1100)
    await waitFor(() => spawned.length >= 2, 'second idle spawns when delta reaches threshold')
    expect(spawned).toHaveLength(2)
  })

  test('minIdleDeltaLines=0 disables the gate (legacy always-fire behavior)', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 1000,
      bufferBytes: 0,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(1100)
    await waitFor(() => spawned.length >= 1, 'spawn fires when gate is disabled')
    expect(spawned).toHaveLength(1)
  })

  test('zero-line transcript is not gated — preserves legacy "fire and let logger decide" behavior', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, '')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 1000,
      bufferBytes: 0,
      minIdleDeltaLines: 3,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(1100)
    await waitFor(() => spawned.length >= 1, 'empty-transcript spawn still fires')
    expect(spawned).toHaveLength(1)
  })

  test('session.end sweeps a below-idle-threshold delta (catch-all keeps the raised gate loss-free)', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a\nb\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 10_000,
      bufferBytes: 0,
      minIdleDeltaLines: 20,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: an idle tick whose delta (2 lines) is far below the raised threshold
    await exports.hooks!['session.idle']!(event, ctx)
    await tickMs(50)
    expect(spawned).toHaveLength(0)

    // when: the session closes before the idle timer would ever fire
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)

    // then: session.end still spawns — the below-threshold span is not lost
    await waitFor(() => spawned.length >= 1, 'session.end sweeps the idle-skipped span')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.name).toBe('memory-logger')
  })

  test('buffer-trip path is independent of minIdleDeltaLines', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 1000,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: baseline initialized
    await exports.hooks!['session.idle']!(event, ctx)
    // when: byte growth crosses bufferBytes (only 2 lines added, well below 1000-line gate)
    await appendFile(transcript, 'b'.repeat(11_000))
    await exports.hooks!['session.idle']!(event, ctx)
    // then: buffer-trip fires despite the gate
    await waitFor(() => spawned.length === 1, 'buffer trip bypasses the idle line gate')
    expect(spawned).toHaveLength(1)
  })
})

describe('session.end byte-equality skip', () => {
  beforeEach(installFakeClock)
  afterEach(uninstallFakeClock)

  test('skips spawn when unchanged transcript bytes have a completed final-entry checkpoint', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, `${JSON.stringify({ id: 'a', message: { text: 'a'.repeat(15_000) } })}\n`)

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: first idle initializes baseline at 15_000 bytes (no spawn)
    await exports.hooks!['session.idle']!(event, ctx)
    // when: transcript crosses bufferBytes and idle fires → buffer-trip spawn (baseline now 25_000)
    await appendFile(transcript, `${JSON.stringify({ id: 'b', message: { text: 'b'.repeat(10_000) } })}\n`)
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length >= 1, 'buffer-trip spawn')
    expect(spawned).toHaveLength(1)
    await advanceWatermarkTool.execute(
      { source: 'ses_a', latestEntryId: 'b' },
      { agentDir, sessionId: 'test', signal: undefined, logger: createPluginLogger('m') },
    )

    // when: session.end arrives with no new bytes
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)
    // give the async session.end body a microtask to settle
    await tickMs(50)
    // then: no second spawn — the buffer-trip already drained this transcript
    expect(spawned).toHaveLength(1)
  })

  test.each([null, 'a'])('retries unchanged bytes on session.end with unfinished checkpoint %s', async (checkpoint) => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, `${JSON.stringify({ id: 'a', message: { text: 'a'.repeat(15_000) } })}\n`)
    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }
    await exports.hooks!['session.idle']!(event, ctx)
    await appendFile(transcript, `${JSON.stringify({ id: 'b', message: { text: 'b'.repeat(11_000) } })}\n`)
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length === 1, 'initial buffer trip')
    expect(spawned).toHaveLength(1)
    if (checkpoint !== null) {
      await advanceWatermarkTool.execute(
        { source: 'ses_a', latestEntryId: checkpoint },
        { agentDir, sessionId: 'test', signal: undefined, logger: createPluginLogger('m') },
      )
    }

    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)

    await waitFor(() => spawned.length === 2, 'unfinished page retried at session end')
    expect(spawned).toHaveLength(2)
  })

  test('still spawns on session.end when transcript grew since the last logger run', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a'.repeat(15_000))

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await appendFile(transcript, 'b'.repeat(10_000))
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length >= 1, 'buffer-trip spawn')

    // given: transcript grows again after the spawn
    await appendFile(transcript, 'c'.repeat(500))
    // when: session.end arrives
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)

    // then: a second spawn fires (delta = 500 bytes > 0)
    await waitFor(() => spawned.length >= 2, 'session-end spawn fires when transcript grew')
    expect(spawned).toHaveLength(2)
  })

  test('still spawns on session.end when no prior logger run set a baseline', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a'.repeat(5000))

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 0,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: idle event set lastIdleEvent (so session.end knows the path), but no prior spawn
    await exports.hooks!['session.idle']!(event, ctx)
    // when: session.end fires before any logger spawn has set a baseline
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)
    // then: spawn fires (baseline === undefined means "always fire")
    await waitFor(() => spawned.length >= 1, 'session-end spawn fires with no baseline')
    expect(spawned).toHaveLength(1)
  })

  test('still spawns on session.end when the byte baseline was only seeded by the buffer ceiling, not a real run', async () => {
    // The buffer-ceiling path seeds bytesAtLastRun on the FIRST idle WITHOUT
    // running the logger. session.end must not treat that seed as "already
    // drained" — otherwise the seeded prefix (never read by any run) is lost.
    // This is reachable in the default config: a below-threshold idle skips, so
    // no real run ever overwrites the seed before the session closes.
    const transcript = join(agentDir, 'transcript.jsonl')
    // Two short lines: below the (raised) idle line-delta gate, so idle skips.
    await writeFile(transcript, `${'a'.repeat(2500)}\n${'b'.repeat(2500)}\n`)

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 1000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 20,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // given: first idle seeds the buffer baseline (no spawn, growth under bufferBytes)
    await exports.hooks!['session.idle']!(event, ctx)
    // and: the debounce fires but the idle gate skips (delta 2 lines < 20)
    await tickMs(1100)
    await tickMs(50)
    expect(spawned).toHaveLength(0)

    // when: the session closes with the seeded-but-never-drained prefix still unread
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)

    // then: session.end MUST spawn — the seed is not a real drained watermark
    await waitFor(() => spawned.length >= 1, 'session-end spawn after buffer-seeded-only baseline')
    expect(spawned).toHaveLength(1)
  })
})

describe('stream line cursor', () => {
  beforeEach(installFakeClock)
  afterEach(uninstallFakeClock)

  test('first spawn for a session has no streamLineCursor in the payload', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a'.repeat(15_000))

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await appendFile(transcript, 'b'.repeat(10_000))
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length >= 1, 'first spawn')

    expect(spawned[0]!.payload).not.toHaveProperty('streamLineCursor')
  })

  test('subsequent spawn for the same session on the same day carries a streamLineCursor reflecting the daily-stream line count', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, 'a'.repeat(15_000))

    // pre-seed today's daily stream with two lines (e.g. earlier sessions today)
    const today = formatLocalDate()
    const streamPath = streamFilePath(agentDir, today)
    await mkdir(join(agentDir, 'memory', 'streams'), { recursive: true })
    await writeFile(streamPath, '{"kind":"fragment"}\n{"kind":"watermark"}\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    // first spawn (via buffer-trip) — its post-spawn read of the daily stream
    // sees the 2 pre-seeded lines and stamps the cursor as 2
    await exports.hooks!['session.idle']!(event, ctx)
    await appendFile(transcript, 'b'.repeat(10_000))
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length >= 1, 'first spawn')

    // allow the post-spawn cursor-stamp microtask to run
    await new Promise((r) => setImmediate(r))

    // second spawn — should carry streamLineCursor=2 (set by the first spawn's
    // post-spawn read of the daily stream)
    await appendFile(transcript, 'c'.repeat(10_000))
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length >= 2, 'second spawn')

    expect(spawned[1]!.payload).toHaveProperty('streamLineCursor', 2)
  })

  test("cursor is per-session — session B does not inherit session A's cursor", async () => {
    const transcriptA = join(agentDir, 'a.jsonl')
    const transcriptB = join(agentDir, 'b.jsonl')
    await writeFile(transcriptA, 'a'.repeat(15_000))
    await writeFile(transcriptB, 'b'.repeat(15_000))

    // pre-seed today's daily stream with three lines
    const today = formatLocalDate()
    const streamPath = streamFilePath(agentDir, today)
    await mkdir(join(agentDir, 'memory', 'streams'), { recursive: true })
    await writeFile(streamPath, '{"a":1}\n{"a":2}\n{"a":3}\n')

    const { exports, spawned } = await bootMemoryPlugin(agentDir, {
      idleMs: 60_000,
      bufferBytes: 10_000,
      minIdleDeltaLines: 0,
    })
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    // session A spawns first; cursor for ses_a gets set to 3
    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: transcriptA, idleMs: 0 }, ctx)
    await appendFile(transcriptA, 'x'.repeat(10_000))
    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: transcriptA, idleMs: 0 }, ctx)
    await waitFor(() => spawned.length >= 1, 'session A first spawn')
    await new Promise((r) => setImmediate(r))

    // session B's first spawn — should NOT see session A's cursor
    await exports.hooks!['session.idle']!({ sessionId: 'ses_b', parentTranscriptPath: transcriptB, idleMs: 0 }, ctx)
    await appendFile(transcriptB, 'y'.repeat(10_000))
    await exports.hooks!['session.idle']!({ sessionId: 'ses_b', parentTranscriptPath: transcriptB, idleMs: 0 }, ctx)
    await waitFor(() => spawned.length >= 2, 'session B first spawn')

    const sessionBSpawn = spawned.find((s) => (s.payload as { parentSessionId: string }).parentSessionId === 'ses_b')
    expect(sessionBSpawn).toBeDefined()
    expect(sessionBSpawn!.payload).not.toHaveProperty('streamLineCursor')
  })
})

describe('per-agent spawn serialization', () => {
  // Real time used here. These tests assert non-overlap via Date.now() inside
  // the mock spawnSubagent (which captures startedAt / finishedAt). Total real
  // wall cost is ~200ms across the three tests — much cheaper than wiring fake
  // timers around the libuv-and-faked-setTimeout interleaving these chains
  // need. Re-evaluate if spawnDelayMs grows significantly.

  // Two concurrent channel sessions must never call spawnSubagent in parallel —
  // the subagent consumer keys memory-logger by agentDir and would silently drop
  // a colliding fire. The plugin owns this serialization via a chained Promise.
  test('back-to-back idle fires for different sessions run sequentially, not in parallel', async () => {
    const { exports, spawned } = await bootMemoryPlugin(
      agentDir,
      { idleMs: 60_000, bufferBytes: 0 },
      { spawnDelayMs: 50 },
    )
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    // given: two sessions trip the buffer ceiling at the same moment via session.end
    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: '/tmp/a.jsonl', idleMs: 0 }, ctx)
    await exports.hooks!['session.idle']!({ sessionId: 'ses_b', parentTranscriptPath: '/tmp/b.jsonl', idleMs: 0 }, ctx)

    // when: both fire via session.end nearly simultaneously
    await Promise.all([
      exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx),
      exports.hooks!['session.end']!({ sessionId: 'ses_b' } as SessionEndEvent, ctx),
    ])

    // then: both spawned, but the second started AFTER the first finished (no overlap)
    await waitFor(() => spawned.length >= 2, 'both spawns complete')
    expect(spawned).toHaveLength(2)
    const [first, second] = [...spawned].sort((a, b) => a.startedAt - b.startedAt)
    expect(second!.startedAt).toBeGreaterThanOrEqual(first!.finishedAt)
  })

  test('three back-to-back fires preserve FIFO order', async () => {
    const { exports, spawned } = await bootMemoryPlugin(
      agentDir,
      { idleMs: 60_000, bufferBytes: 0 },
      { spawnDelayMs: 20 },
    )
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: '/tmp/a.jsonl', idleMs: 0 }, ctx)
    await exports.hooks!['session.idle']!({ sessionId: 'ses_b', parentTranscriptPath: '/tmp/b.jsonl', idleMs: 0 }, ctx)
    await exports.hooks!['session.idle']!({ sessionId: 'ses_c', parentTranscriptPath: '/tmp/c.jsonl', idleMs: 0 }, ctx)

    await Promise.all([
      exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx),
      exports.hooks!['session.end']!({ sessionId: 'ses_b' } as SessionEndEvent, ctx),
      exports.hooks!['session.end']!({ sessionId: 'ses_c' } as SessionEndEvent, ctx),
    ])

    await waitFor(() => spawned.length >= 3, 'all three spawns complete')
    expect(spawned).toHaveLength(3)
    expect(spawned.map((s) => (s.payload as { parentSessionId: string }).parentSessionId)).toEqual([
      'ses_a',
      'ses_b',
      'ses_c',
    ])
  })

  test('a failing spawn does not break the chain for subsequent fires', async () => {
    const spawned: SpawnCall[] = []
    const parsed = memoryPlugin.configSchema!.safeParse({ idleMs: 60_000, bufferBytes: 0 })
    if (!parsed.success) throw new Error('config invalid')
    let firstCall = true
    const ctx = createPluginContext({
      name: 'memory',
      version: undefined,
      agentDir,
      config: parsed.data,
      logger: createPluginLogger('m'),
      permissions: noopPermissionService,
      spawnSubagent: async (name, payload) => {
        const startedAt = Date.now()
        if (firstCall) {
          firstCall = false
          throw new Error('first spawn boom')
        }
        spawned.push({ name, payload, options: undefined, startedAt, finishedAt: Date.now() })
      },
      isBooted: () => true,
    })
    const exports = await memoryPlugin.plugin(ctx)
    const hookCtx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }

    await exports.hooks!['session.idle']!(
      { sessionId: 'ses_a', parentTranscriptPath: '/tmp/a.jsonl', idleMs: 0 },
      hookCtx,
    )
    await exports.hooks!['session.idle']!(
      { sessionId: 'ses_b', parentTranscriptPath: '/tmp/b.jsonl', idleMs: 0 },
      hookCtx,
    )

    await Promise.all([
      exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, hookCtx),
      exports.hooks!['session.end']!({ sessionId: 'ses_b' } as SessionEndEvent, hookCtx),
    ])

    await waitFor(() => spawned.length >= 1, 'second spawn after failing first')
    expect(spawned).toHaveLength(1)
    expect((spawned[0]!.payload as { parentSessionId: string }).parentSessionId).toBe('ses_b')
  })
})

describe('logger completion and startup deadlines', () => {
  beforeEach(installFakeClock)
  afterEach(uninstallFakeClock)

  test('a final sweep uses the cursor from a run that finishes after session end', async () => {
    const finish = Promise.withResolvers<void>()
    const streamPath = streamFilePath(agentDir, formatLocalDate())
    await mkdir(join(agentDir, 'memory', 'streams'), { recursive: true })
    const { exports, started, spawned } = await bootMemoryPlugin(
      agentDir,
      { idleMs: 1000, bufferBytes: 0, minIdleDeltaLines: 0 },
      {
        spawnSubagent: async () => {
          if (started.length !== 1) return
          await finish.promise
          await writeFile(streamPath, '{"kind":"fragment"}\n{"kind":"watermark"}\n')
        },
      },
    )
    const ctx = { agentDir, pluginName: 'memory', logger: createPluginLogger('m') }
    const sessionId = 'ses_a'
    await exports.hooks!['session.idle']!(
      { sessionId, parentTranscriptPath: join(agentDir, 'transcript.jsonl'), idleMs: 0 },
      ctx,
    )
    try {
      await tickMs(1000)
      await waitFor(() => started.length === 1, 'first logger starts before session end')
      await exports.hooks!['session.end']!({ sessionId }, ctx)
      expect(spawned).toHaveLength(0)
    } finally {
      finish.resolve()
    }
    await waitFor(() => spawned.length === 2, 'final sweep completes')
    expect(spawned[1]?.payload).toMatchObject({ parentSessionId: sessionId, streamLineCursor: 2 })
  })

  async function runLogger(
    exports: PluginExports,
    name: string,
    payload: unknown,
    createSessionForSubagent: CreateSessionForSubagent,
  ): Promise<void> {
    const declaration = exports.subagents?.[name]
    if (!declaration) throw new Error(`Missing subagent: ${name}`)
    const { tools: _tools, customTools: _customTools, ...subagent } = declaration
    await invokeSubagent(name, {
      registry: { [name]: subagent },
      agentDir,
      userPrompt: '',
      payload,
      createSessionForSubagent,
    })
  }

  // The controlled model turn only needs the prompt and disposal surfaces.
  function modelSession(session: Pick<AgentSession, 'prompt' | 'dispose'>): AgentSession {
    return session as AgentSession
  }

  test('a healthy run past the startup deadline holds the queue without logging a failure', async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const { logger, logs } = makeCapturingLogger()
    const { exports, spawned } = await bootMemoryPlugin(
      agentDir,
      { idleMs: 60_000, bufferBytes: 0, spawnTimeoutMs: 50_000 },
      {
        logger,
        spawnSubagent: async (name, payload) => {
          if ((payload as { parentSessionId: string }).parentSessionId === 'ses_a') {
            await runLogger(exports, name, payload, async () =>
              modelSession({
                prompt: async () => {
                  started.resolve()
                  await finish.promise
                },
                dispose: () => {},
              }),
            )
          }
        },
      },
    )
    const ctx = { agentDir, pluginName: 'memory', logger }
    for (const sessionId of ['ses_a', 'ses_b']) {
      await exports.hooks!['session.idle']!(
        { sessionId, parentTranscriptPath: join(agentDir, `${sessionId}.jsonl`), idleMs: 0 },
        ctx,
      )
      await exports.hooks!['session.end']!({ sessionId }, ctx)
    }
    try {
      await started.promise
      await clock?.tickAsync(70_000)
      expect(logs.error).toEqual([])
      expect(spawned).toHaveLength(0)
    } finally {
      finish.resolve()
      await waitFor(() => spawned.length === 2, 'both logger runs completed')
    }
    expect(spawned.map((run) => run.payload)).toEqual([
      expect.objectContaining({ parentSessionId: 'ses_a' }),
      expect.objectContaining({ parentSessionId: 'ses_b' }),
    ])
    expect(logs.info).toContainEqual(expect.stringContaining('[memory-logger] ses_a done fragments_written=0'))
    expect(logs.error).toEqual([])
  })

  test('a stuck session startup releases the queue and a late session is disposed without prompting', async () => {
    const creating = Promise.withResolvers<void>()
    const lateSession = Promise.withResolvers<CreateSessionForSubagentResult>()
    const cleaned = Promise.withResolvers<void>()
    let prompted = false
    let disposed = false
    const { logger, logs } = makeCapturingLogger()
    const { exports, spawned } = await bootMemoryPlugin(
      agentDir,
      { idleMs: 60_000, bufferBytes: 0, spawnTimeoutMs: 50_000 },
      {
        logger,
        spawnSubagent: async (name, payload) => {
          if ((payload as { parentSessionId: string }).parentSessionId !== 'ses_a') return
          await runLogger(exports, name, payload, () => {
            creating.resolve()
            return lateSession.promise
          })
        },
      },
    )
    const ctx = { agentDir, pluginName: 'memory', logger }
    for (const sessionId of ['ses_a', 'ses_b']) {
      await exports.hooks!['session.idle']!(
        { sessionId, parentTranscriptPath: join(agentDir, `${sessionId}.jsonl`), idleMs: 0 },
        ctx,
      )
      await exports.hooks!['session.end']!({ sessionId }, ctx)
    }
    try {
      await creating.promise
      await clock?.tickAsync(49_999)
      expect(logs.error).toEqual([])
      expect(spawned).toHaveLength(0)
      await clock?.tickAsync(1)
      await waitFor(() => spawned.length === 1, 'next logger run after timed-out startup')
      expect(spawned[0]?.payload).toMatchObject({ parentSessionId: 'ses_b' })
      expect(logs.error).toEqual([expect.stringContaining('session startup timed out after 50000ms')])
    } finally {
      lateSession.resolve({
        session: modelSession({
          prompt: async () => {
            prompted = true
          },
          dispose: () => {
            disposed = true
          },
        }),
        dispose: async () => cleaned.resolve(),
      })
    }
    await cleaned.promise
    expect(disposed).toBe(true)
    expect(prompted).toBe(false)
  })
})

describe('lifecycle logging', () => {
  beforeEach(installFakeClock)
  afterEach(uninstallFakeClock)

  test('logs `memory-logger spawn` with reason=idle when the debounce timer fires', async () => {
    const { logger, logs } = makeCapturingLogger()
    const { exports } = await bootMemoryPlugin(agentDir, { idleMs: 1000 }, { logger })
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }

    await exports.hooks!['session.idle']!(event, { agentDir, pluginName: 'memory', logger })
    await tickMs(1100)
    await waitFor(
      () => logs.info.some((m) => m.includes('memory-logger spawn ses_a') && m.includes('reason=idle')),
      'memory-logger spawn ses_a reason=idle',
    )

    expect(logs.info.some((m) => m.includes('memory-logger spawn ses_a') && m.includes('reason=idle'))).toBe(true)
  })

  test('logs `memory-logger spawn` with reason=session-end when the session closes', async () => {
    const { logger, logs } = makeCapturingLogger()
    const { exports } = await bootMemoryPlugin(agentDir, { idleMs: 60_000 }, { logger })
    const ctx = { agentDir, pluginName: 'memory', logger }

    await exports.hooks!['session.idle']!({ sessionId: 'ses_a', parentTranscriptPath: '/tmp/t.jsonl', idleMs: 0 }, ctx)
    await exports.hooks!['session.end']!({ sessionId: 'ses_a' } as SessionEndEvent, ctx)

    await waitFor(
      () => logs.info.some((m) => m.includes('memory-logger spawn ses_a') && m.includes('reason=session-end')),
      'memory-logger spawn ses_a reason=session-end',
    )
    expect(logs.info.some((m) => m.includes('memory-logger spawn ses_a') && m.includes('reason=session-end'))).toBe(
      true,
    )
  })

  test('logs `buffer-ceiling trip` and `memory-logger spawn reason=buffer-trip` when the size ceiling fires', async () => {
    const transcript = join(agentDir, 'transcript.jsonl')
    await writeFile(transcript, '')

    const { logger, logs } = makeCapturingLogger()
    const { exports, spawned } = await bootMemoryPlugin(agentDir, { idleMs: 60_000, bufferBytes: 10_000 }, { logger })
    const ctx = { agentDir, pluginName: 'memory', logger }
    const event: SessionIdleEvent = { sessionId: 'ses_a', parentTranscriptPath: transcript, idleMs: 0 }

    await exports.hooks!['session.idle']!(event, ctx)
    await appendFile(transcript, 'x'.repeat(10_000))
    await exports.hooks!['session.idle']!(event, ctx)
    await waitFor(() => spawned.length === 1, 'logged buffer-trip spawn')

    expect(logs.info.some((m) => m.includes('buffer-ceiling trip ses_a') && m.includes('bufferBytes=10000'))).toBe(true)
    expect(logs.info.some((m) => m.includes('memory-logger spawn ses_a') && m.includes('reason=buffer-trip'))).toBe(
      true,
    )
  })
})

describe('doctor checks', () => {
  test('dir-writable: memory/topics/ missing → auto-creates and returns ok', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})

    const check = exports.doctorChecks?.['dir-writable']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('ok')
    expect(result.message).toContain('created')
    expect(existsSync(join(agentDir, 'memory', 'topics'))).toBe(true)
  })

  test('dir-writable: memory/topics/ already exists → ok', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})
    await mkdir(join(agentDir, 'memory', 'topics'), { recursive: true })

    const check = exports.doctorChecks?.['dir-writable']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('ok')
    expect(result.message).toContain('writable')
  })

  test('daily-stream-current: memory/streams/<today>.jsonl present → ok', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})
    const today = new Date().toISOString().slice(0, 10)
    await mkdir(join(agentDir, 'memory', 'streams'), { recursive: true })
    await writeFile(join(agentDir, 'memory', 'streams', `${today}.jsonl`), '', 'utf8')

    const check = exports.doctorChecks?.['daily-stream-current']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('ok')
    expect(result.message).toContain('present')
  })

  test('daily-stream-current: missing → warning with fix that creates file', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})

    const check = exports.doctorChecks?.['daily-stream-current']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('warning')
    expect(result.message).toContain('missing')
    expect(result.fix).toBeDefined()
    expect(result.fix!.apply).toBeDefined()

    const fixResult = await result.fix!.apply!({ pluginName: 'memory', agentDir, config: {}, logger })
    const today = new Date().toISOString().slice(0, 10)
    expect(fixResult.changedPaths).toContain(join('memory', 'streams', `${today}.jsonl`))
    expect(existsSync(join(agentDir, 'memory', 'streams', `${today}.jsonl`))).toBe(true)
  })

  test('pre-shard-backup-age: no backup → ok', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})

    const check = exports.doctorChecks?.['pre-shard-backup-age']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('ok')
    expect(result.message).toContain('no pre-shard backup present')
  })

  test('pre-shard-backup-age: backup ≤30 days → ok', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})
    const backupPath = join(agentDir, 'memory', 'MEMORY.md.pre-shard.bak')
    await mkdir(join(agentDir, 'memory'), { recursive: true })
    await writeFile(backupPath, 'backup', 'utf8')
    const now = new Date()
    await utimes(backupPath, now, now)

    const check = exports.doctorChecks?.['pre-shard-backup-age']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('ok')
    expect(result.message).toContain('under 30-day threshold')
  })

  test('pre-shard-backup-age: backup >30 days → warning with fix that deletes', async () => {
    const { exports } = await bootMemoryPlugin(agentDir, {})
    const backupPath = join(agentDir, 'memory', 'MEMORY.md.pre-shard.bak')
    await mkdir(join(agentDir, 'memory'), { recursive: true })
    await writeFile(backupPath, 'backup', 'utf8')
    const old = new Date(Date.now() - 31 * 86_400_000)
    await utimes(backupPath, old, old)

    const check = exports.doctorChecks?.['pre-shard-backup-age']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('warning')
    expect(result.message).toContain('31 days old')
    expect(result.fix).toBeDefined()
    expect(result.fix!.apply).toBeDefined()

    const fixResult = await result.fix!.apply!({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(fixResult.summary).toContain('deleted')
    expect(existsSync(backupPath)).toBe(false)
  })

  test('dreaming-current: reports the pause of the dreaming subagent the plugin registered', async () => {
    const { logger } = makeCapturingLogger()
    const { exports } = await bootMemoryPlugin(agentDir, {}, { logger })
    const ts = new Date(Date.now() - 2 * 86_400_000).toISOString()
    await mkdir(join(agentDir, 'memory', 'streams'), { recursive: true })
    await writeFile(
      join(agentDir, 'memory', 'streams', `${ts.slice(0, 10)}.jsonl`),
      `${JSON.stringify({ type: 'fragment', id: 'f-1', ts, source: 'ses_a', entry: 'e', topic: 'topic', body: 'body' })}\n`,
    )
    const ctx = { userPrompt: '', agentDir, payload: { agentDir } }
    for (let run = 0; run < 2; run++) {
      await expect(
        exports.subagents!['dreaming']!.handler!(ctx, async () => {
          throw new Error('model is not supported')
        }),
      ).rejects.toThrow('model is not supported')
    }

    const result = await exports.doctorChecks!['dreaming-current']!.run({
      pluginName: 'memory',
      agentDir,
      config: {},
      logger,
    })

    expect(result.status).toBe('warning')
    expect(result.details?.join('\n')).toContain('model is not supported')
    expect(result.details?.join('\n')).toContain('paused after 2 failed runs')
  })

  test('vector-index: warns when no index DB exists yet (boot no longer eagerly creates it)', async () => {
    // The append store is opened lazily per write now, so a boot-only agent that
    // never appended has no index DB; the doctor reports the rebuild-on-startup
    // warning rather than a hollow "ok 0/0" from an eagerly-created empty DB.
    const { exports } = await bootMemoryPlugin(agentDir, {})

    const check = exports.doctorChecks?.['vector-index']
    expect(check).toBeDefined()

    const { logger } = makeCapturingLogger()
    const result = await check!.run({ pluginName: 'memory', agentDir, config: {}, logger })
    expect(result.status).toBe('warning')
    expect(result.message).toContain('rebuilds on the next startup')
  })
})
