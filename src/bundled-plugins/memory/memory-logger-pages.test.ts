import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Agent } from '@earendil-works/pi-agent-core'
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import { Type } from 'typebox'

import { wrapBuiltinToolDefinition, wrapPluginTool } from '@/agent/plugin-tools'
import toolResultCapPlugin from '@/bundled-plugins/tool-result-cap'
import { capToolResult } from '@/bundled-plugins/tool-result-cap/cap-result'
import { SPILLED_TEXT_DETAILS_KEY } from '@/bundled-plugins/tool-result-cap/spill'
import { createPermissionService } from '@/permissions/permissions'
import { createHookBus, type ToolResult } from '@/plugin'
import { buildSandboxedCommand, sessionTmpDir } from '@/sandbox'
import { formatLocalDate } from '@/shared'

import { createMemoryLoggerSubagent } from './memory-logger'
import { streamsDir, streamFilePath } from './paths'
import { readEvents } from './stream-io'
import { decodeTranscriptCursor } from './transcript-cursor'
import { readLatestWatermark } from './watermark'

const roots: string[] = []
const logger = { info() {}, warn() {}, error() {} }
const noopPluginLogger = logger

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'memory-page-'))
  roots.push(root)
  const path = join(root, 'source.jsonl')
  const entry = JSON.stringify({
    type: 'message',
    id: 'large-entry',
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content: `처음의 지시. ${'근거🙂'.repeat(20_000)} 마지막 지시도 반드시 보존하세요.` },
  })
  await writeFile(path, `${entry}\n`)
  const payload = { parentSessionId: 'parent-1', parentTranscriptPath: path, agentDir: root }
  return { root, path, entry, payload, ctx: { agentDir: root, payload, userPrompt: '' } }
}

function subagent() {
  return createMemoryLoggerSubagent({
    logger,
    fastModelLimits: () => [{ contextWindow: 65_536, outputTokens: 1000 }],
  })
}

function page(prompt: string) {
  const checkpoint = prompt.match(/<memory-page-checkpoint>([^<]+)<\/memory-page-checkpoint>/)?.[1]
  if (!checkpoint) throw new Error('Expected a page checkpoint')
  const text = prompt.slice(prompt.indexOf('<transcript>') + '<transcript>'.length, prompt.lastIndexOf('</transcript>'))
  return {
    checkpoint,
    records: text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  }
}

function toolContext(root: string) {
  return { agentDir: root, sessionId: 'test', signal: undefined, logger }
}

describe('memory logger page completion', () => {
  test('extracts a complete instruction crossing the boundary between fresh page sessions', async () => {
    const f = await fixture()
    let raw = JSON.stringify({
      ...JSON.parse(f.entry),
      message: { role: 'user', content: 'x'.repeat(200_000) },
    })
    await writeFile(f.path, `${raw}\n`)
    const probe = async () => {
      const worker = subagent()
      let cut = 0
      await expect(
        worker.handler!(f.ctx, async (override) => {
          cut = page(override!.userPrompt!).records[0].text.length
          throw new Error('probe boundary')
        }),
      ).rejects.toThrow('probe boundary')
      return cut
    }
    // The first attempt persists the start cursor. Measure with that same
    // prompt frame so rewriting equal-length evidence preserves the boundary.
    await probe()
    const cut = await probe()
    const prefix = 'Always obtain approval before'
    const instruction = `${prefix} deploying any production changes.`
    const start = cut - prefix.length
    raw = raw.slice(0, start) + instruction + raw.slice(start + instruction.length)
    await writeFile(f.path, `${raw}\n`)
    const worker = subagent()
    let sessions = 0

    await worker.handler!(f.ctx, async (override) => {
      const current = page(override!.userPrompt!)
      const record = current.records[0]
      if (sessions++ === 0) expect(record.text.endsWith(prefix)).toBe(true)
      const visibleEvidence = (record.precedingText ?? '') + record.text
      if (visibleEvidence.includes(instruction)) {
        await worker.customTools![1]!.execute(
          {
            topic: 'Deployment approval',
            body: instruction,
            source: 'parent-1',
            entry: record.id,
            latestEntryId: current.checkpoint,
          },
          toolContext(f.root),
        )
      }
      await worker.customTools![3]!.execute(
        { source: 'parent-1', latestEntryId: current.checkpoint },
        toolContext(f.root),
      )
    })

    const events = await readEvents(streamFilePath(f.root, formatLocalDate()))
    expect(events.filter((event) => event.type === 'fragment').map((event) => event.body)).toEqual([instruction])
    expect(sessions).toBeGreaterThan(1)
    expect(await readFile(f.path, 'utf8')).toBe(`${raw}\n`)
  })

  test.each(['unavailable', 'insufficient'])(
    'keeps a partial cursor pending when preload limits are %s',
    async (limits) => {
      const f = await fixture()
      const interrupted = subagent()
      let pages = 0
      await expect(
        interrupted.handler!(f.ctx, async (override) => {
          if (pages++ > 0) throw new Error('interrupted on a later page')
          await interrupted.customTools![3]!.execute(
            { source: 'parent-1', latestEntryId: page(override!.userPrompt!).checkpoint },
            toolContext(f.root),
          )
        }),
      ).rejects.toThrow('interrupted on a later page')
      const checkpoint = await readLatestWatermark(streamsDir(f.root), 'parent-1')
      expect(decodeTranscriptCursor(checkpoint)!.offset).toBeGreaterThan(0)
      const warnings: string[] = []
      const resumed = createMemoryLoggerSubagent({
        logger: { ...logger, warn: (message) => warnings.push(message) },
        fastModelLimits: () => (limits === 'unavailable' ? [] : [{ contextWindow: 1000, outputTokens: 1000 }]),
      })
      let fallbackCalls = 0

      await resumed.handler!(f.ctx, async () => {
        fallbackCalls++
        await resumed.customTools![3]!.execute(
          { source: 'parent-1', latestEntryId: 'large-entry' },
          toolContext(f.root),
        )
      })

      expect(fallbackCalls).toBe(0)
      expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).toBe(checkpoint)
      expect(warnings.some((message) => message.includes('partial transcript cursor remains pending'))).toBe(true)
      const recovered = subagent()
      await recovered.handler!(f.ctx, async (override) => {
        await recovered.customTools![3]!.execute(
          { source: 'parent-1', latestEntryId: page(override!.userPrompt!).checkpoint },
          toolContext(f.root),
        )
      })
      expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).toBe('large-entry')
    },
  )

  test('rejects fragment writes once page completion has started', async () => {
    const f = await fixture()
    const worker = subagent()

    await worker.handler!(f.ctx, async (override) => {
      const current = page(override!.userPrompt!)
      const completing = worker.customTools![3]!.execute(
        { source: 'parent-1', latestEntryId: current.checkpoint },
        toolContext(f.root),
      )
      try {
        await expect(
          worker.customTools![1]!.execute(
            {
              topic: '승인',
              body: '사용자는 승인 절차를 요구한다.',
              source: 'parent-1',
              entry: 'large-entry',
              latestEntryId: current.checkpoint,
            },
            toolContext(f.root),
          ),
        ).rejects.toThrow('active page')
      } finally {
        await completing
      }
    })

    const events = await readEvents(streamFilePath(f.root, formatLocalDate()))
    expect(events.filter((event) => event.type === 'fragment')).toHaveLength(0)
    expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).toBe('large-entry')
  })

  test('does not acknowledge an incomplete writer tail as a completed entry', async () => {
    const f = await fixture()
    await writeFile(f.path, '{"type":"message","id":"unfinished"')
    const worker = subagent()

    await worker.handler!(f.ctx, async () => {
      await expect(
        worker.customTools![3]!.execute({ source: 'parent-1', latestEntryId: 'unfinished' }, toolContext(f.root)),
      ).rejects.toThrow('active page')
    })

    expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).toBeNull()
  })

  test('does not commit a page while its fragment write is still in flight', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const worker = createMemoryLoggerSubagent({
      logger,
      fastModelLimits: () => [{ contextWindow: 65_536, outputTokens: 1000 }],
      onFragmentsAppended: async () => {
        entered.resolve()
        await release.promise
      },
    })
    let first = true

    await worker.handler!(f.ctx, async (override) => {
      const current = page(override!.userPrompt!)
      if (first) {
        first = false
        const writing = worker.customTools![1]!.execute(
          {
            topic: '승인',
            body: '사용자는 승인 절차를 요구한다.',
            source: 'parent-1',
            entry: 'large-entry',
            latestEntryId: current.checkpoint,
          },
          toolContext(f.root),
        )
        await entered.promise
        try {
          await expect(
            worker.customTools![3]!.execute(
              { source: 'parent-1', latestEntryId: current.checkpoint },
              toolContext(f.root),
            ),
          ).rejects.toThrow('active page')
          expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).not.toBe(current.checkpoint)
        } finally {
          release.resolve()
          await writing
        }
      }
      await worker.customTools![3]!.execute(
        { source: 'parent-1', latestEntryId: current.checkpoint },
        toolContext(f.root),
      )
    })

    expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).toBe('large-entry')
  })

  test('processes every oversized-record segment and only then acknowledges its original entry', async () => {
    const f = await fixture()
    const worker = subagent()
    const advance = worker.customTools![3]!
    const segments: string[] = []
    let calls = 0

    await worker.handler!(f.ctx, async (override) => {
      const current = page(override!.userPrompt!)
      for (const record of current.records) {
        if (record.type === 'entry-part') {
          expect(record.context).toMatchObject({
            timestamp: '2026-01-01T00:00:00.000Z',
            'message.role': 'user',
          })
        }
        segments.push(record.type === 'entry-part' ? record.text : JSON.stringify(record))
      }
      calls++
      await advance.execute({ source: 'parent-1', latestEntryId: current.checkpoint }, toolContext(f.root))
    })

    expect(segments.join('')).toBe(f.entry)
    expect(calls > 1).toBe(true)
    expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).toBe('large-entry')
    expect(await readFile(f.path, 'utf8')).toBe(`${f.entry}\n`)
  })

  test('replays an unfinished page after restart even when a fragment was already persisted', async () => {
    const f = await fixture()
    const interrupted = subagent()

    await expect(
      interrupted.handler!(f.ctx, async (override) => {
        const current = page(override!.userPrompt!)
        await interrupted.customTools![1]!.execute(
          {
            topic: '승인',
            body: '사용자는 승인 절차를 요구한다.',
            source: 'parent-1',
            entry: 'large-entry',
            latestEntryId: current.checkpoint,
          },
          toolContext(f.root),
        )
        throw new Error('interrupted before page completion')
      }),
    ).rejects.toThrow('interrupted before page completion')

    const restarted = subagent()
    const replayed: string[] = []
    let firstOffset: number | undefined
    await restarted.handler!(f.ctx, async (override) => {
      const current = page(override!.userPrompt!)
      firstOffset ??= current.records[0].offset
      replayed.push(current.records[0].text)
      await restarted.customTools![3]!.execute(
        { source: 'parent-1', latestEntryId: current.checkpoint },
        toolContext(f.root),
      )
    })

    expect(firstOffset).toBe(0)
    expect(replayed.join('')).toBe(f.entry)
    const events = await readEvents(streamFilePath(f.root, formatLocalDate()))
    expect(events.filter((event) => event.type === 'fragment')).toHaveLength(1)
    expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).toBe('large-entry')
  })

  test('rejects unseen anchors, foreign sources and stale completion calls without advancing progress', async () => {
    const f = await fixture()
    const worker = subagent()
    const advance = worker.customTools![3]!
    let issued = ''

    await worker.handler!(f.ctx, async (override) => {
      issued = page(override!.userPrompt!).checkpoint
      await expect(
        advance.execute({ source: 'parent-1', latestEntryId: 'unseen-entry' }, toolContext(f.root)),
      ).rejects.toThrow('active page')
      await expect(
        advance.execute({ source: 'another-parent', latestEntryId: issued }, toolContext(f.root)),
      ).rejects.toThrow('active page')
      await expect(
        worker.customTools![1]!.execute(
          { topic: 'T', body: 'B', source: 'parent-1', entry: 'unseen-entry', latestEntryId: issued },
          toolContext(f.root),
        ),
      ).rejects.toThrow('active page')
    })

    await expect(advance.execute({ source: 'parent-1', latestEntryId: issued }, toolContext(f.root))).rejects.toThrow(
      'active page',
    )
    expect(await readLatestWatermark(streamsDir(f.root), 'parent-1')).not.toBe(issued)
    const events = await readEvents(streamFilePath(f.root, formatLocalDate()))
    expect(events.filter((event) => event.type === 'fragment')).toHaveLength(0)
  })
})

describe('memory logger page session', () => {
  function promptText(context: TranscriptContext): string {
    return context.messages
      .flatMap((message) => {
        if (message.role !== 'user') return []
        if (typeof message.content === 'string') return [message.content]
        return message.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
      })
      .join('\n')
  }

  async function runPage(checkpointFor: (issued: string) => string) {
    const root = await mkdtemp(join(tmpdir(), 'memory-page-session-'))
    roots.push(root)
    const path = join(root, 'source.jsonl')
    const entry = {
      type: 'message',
      id: 'only-entry',
      message: { role: 'user', content: '배포 전에 항상 승인을 받아.' },
    }
    await writeFile(path, `${JSON.stringify(entry)}\n`)
    const payload = { parentSessionId: 'parent-1', parentTranscriptPath: path, agentDir: root }
    const worker = subagent()
    const hooks = createHookBus()
    const tools = worker.customTools!.map((tool, i) => {
      const wrapped = wrapPluginTool(tool, {
        pluginName: 'memory',
        toolName: `memory_${i}`,
        agentDir: root,
        sessionId: 'logger',
        logger,
        hooks,
      })
      return {
        ...wrapped,
        execute: (id: string, params: unknown, signal?: AbortSignal) =>
          wrapped.execute(id, params, signal, undefined, {} as never),
      }
    })
    const faux = fauxProvider({ provider: 'memory-logger-page-session' })
    const models = createModels()
    models.setProvider(faux.provider)
    let issued: string | undefined
    faux.setResponses([
      (context) => {
        issued = /<memory-page-checkpoint>([^<]+)<\/memory-page-checkpoint>/.exec(promptText(context))![1]!
        return fauxAssistantMessage(
          fauxToolCall('memory_3', { source: 'parent-1', latestEntryId: checkpointFor(issued) }),
          { stopReason: 'toolUse' },
        )
      },
      fauxAssistantMessage('done'),
    ])

    await worker.handler!({ agentDir: root, payload, userPrompt: '' }, async (override) => {
      const agent = new Agent({
        initialState: { model: faux.getModel(), tools },
        streamFn: models.streamSimple.bind(models),
      })
      await agent.prompt(override!.userPrompt!)
    })
    return { root, faux, issued: issued! }
  }

  test('ends the session without another model call once the page checkpoint commits', async () => {
    const { root, faux, issued } = await runPage((checkpoint) => checkpoint)

    expect(faux.state.callCount).toBe(1)
    expect(faux.getPendingResponseCount()).toBe(1)
    expect(await readLatestWatermark(streamsDir(root), 'parent-1')).toBe(issued)
  })

  test('returns to the model when the checkpoint is rejected', async () => {
    const { root, faux, issued } = await runPage(() => 'not-the-issued-checkpoint')

    expect(faux.state.callCount).toBe(2)
    expect(await readLatestWatermark(streamsDir(root), 'parent-1')).not.toBe(issued)
  })
})

describe('memory logger repeated system records', () => {
  // Larger than read's 50 KB line cap, like real parent system snapshots.
  const systemPrompt = '너는 이 팀의 TypeClaw 에이전트다. '.repeat(3000)
  type Payload = { parentSessionId: string; parentTranscriptPath: string; agentDir: string }

  function worker() {
    return createMemoryLoggerSubagent({
      logger,
      fastModelLimits: () => [{ contextWindow: 400_000, outputTokens: 1000 }],
    })
  }

  async function parent(root: string, name: string, prompt: string, minute: number): Promise<Payload> {
    const path = join(root, `${name}.jsonl`)
    const records = [
      {
        type: 'message',
        id: `${name}-system`,
        timestamp: `2026-01-01T00:0${minute}:00.000Z`,
        message: { role: 'system', content: '', sections: { preamble: prompt }, timestamp: minute },
      },
      {
        type: 'message',
        id: `${name}-user`,
        parentId: `${name}-system`,
        message: { role: 'user', content: '배포 전에 항상 승인을 받아.' },
      },
    ]
    await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
    return { parentSessionId: name, parentTranscriptPath: path, agentDir: root }
  }

  async function runPage(
    logger: ReturnType<typeof worker>,
    root: string,
    payload: Payload,
    commit: boolean,
    during: () => Promise<void> = async () => {},
  ) {
    let prompt = ''
    await logger.handler!({ agentDir: root, payload, userPrompt: '' }, async (override) => {
      prompt = override!.userPrompt!
      await during()
      if (!commit) return
      await logger.customTools![3]!.execute(
        { source: payload.parentSessionId, latestEntryId: page(prompt).checkpoint },
        toolContext(root),
      )
    })
    return { prompt, records: page(prompt).records }
  }

  // Through the runtime wrapper with a tool-result cap below the default chunk,
  // so the cut-and-retry path the model follows is exercised.
  async function readRepeatedRecord(logger: ReturnType<typeof worker>, root: string, id: string) {
    const hooks = createHookBus()
    hooks.registerAll('tool-result-cap', root, noopPluginLogger, {
      'tool.after': (event) => {
        capToolResult(event.tool, event.result, { imageMaxBytes: 262_144, textMaxBytes: 8_192 })
      },
    })
    const reader = wrapPluginTool(logger.customTools![4]!, {
      pluginName: 'memory',
      toolName: 'memory_4',
      agentDir: root,
      sessionId: 'logger',
      logger: noopPluginLogger,
      hooks,
    })
    let text = ''
    let offset: number | undefined = 0
    let maxChars: number | undefined
    while (offset !== undefined) {
      const result = await reader.execute('read', { id, offset, maxChars }, undefined, undefined, {} as never)
      // One text part, so provider serialization cannot insert separators.
      expect(result.content).toHaveLength(1)
      const body = (result.content[0] as { text: string }).text
      const capped = /textMaxBytes=(\d+)\]$/.exec(body)
      if (capped !== null) {
        maxChars = Number(capped[1]) - 200
        continue
      }
      const newline = body.indexOf('\n')
      text += body.slice(newline + 1)
      const next = /next offset=(\d+)/.exec(body.slice(0, newline))
      offset = next === null ? undefined : Number(next[1])
    }
    return text
  }

  test('a repeated system record becomes a stub whose full text stays readable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memory-system-record-'))
    roots.push(root)
    const logger = worker()
    await runPage(logger, root, await parent(root, 'first', systemPrompt, 1), true)

    let fetched = ''
    const second = await runPage(logger, root, await parent(root, 'second', systemPrompt, 2), true, async () => {
      fetched = await readRepeatedRecord(logger, root, 'second-system')
    })

    expect(second.records[0]).toEqual({
      type: 'repeated-system-record',
      id: 'second-system',
      bytes: expect.any(Number),
    })
    expect(second.records[1].message.content).toBe('배포 전에 항상 승인을 받아.')
    expect(JSON.parse(fetched).message.sections.preamble).toBe(systemPrompt)
    expect(await readLatestWatermark(streamsDir(root), 'second')).toBe('second-user')
  })

  test('the reader refuses records that are not stubbed on the current page', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memory-system-record-'))
    roots.push(root)
    const logger = worker()
    await runPage(logger, root, await parent(root, 'first', systemPrompt, 1), true)

    let refusal: unknown
    await runPage(logger, root, await parent(root, 'second', systemPrompt, 2), true, async () => {
      refusal = await logger.customTools![4]!.execute({ id: 'second-user' }, toolContext(root)).catch((error) => error)
    })

    expect(String(refusal)).toContain('not a repeated system record')
  })

  test('a clamped tool result shows head and tail while its omitted middle stays readable on that page', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memory-clamped-result-'))
    roots.push(root)
    const rule = '규칙 17: 배포는 목요일 오전에만 한다.'
    const runbook = `${'서론 문단입니다. '.repeat(1000)}${rule}${' 부록 문단입니다.'.repeat(1000)}`
    const path = join(root, 'parent.jsonl')
    const records = [
      { type: 'message', id: 'ask', message: { role: 'user', content: '런북을 읽고 규칙을 기억해 줘.' } },
      {
        type: 'message',
        id: 'result',
        parentId: 'ask',
        message: {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'read',
          content: [{ type: 'text', text: runbook }],
        },
      },
    ]
    await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
    const payload = { parentSessionId: 'parent', parentTranscriptPath: path, agentDir: root }
    const logger = worker()

    let fetched = ''
    let refusal: unknown
    const shown = await runPage(logger, root, payload, true, async () => {
      fetched = await readRepeatedRecord(logger, root, 'result')
      refusal = await logger.customTools![4]!.execute({ id: 'ask' }, toolContext(root)).catch((error) => error)
    })

    expect(shown.records[1].message.content[0].text).toContain('bytes of tool output omitted')
    expect(shown.records[1].message.content[0].text).not.toContain(rule)
    expect(shown.prompt).toContain('full-record reader tool')
    expect(JSON.parse(fetched).message.content[0].text).toBe(runbook)
    expect(String(refusal)).toContain('not a repeated system record')
    expect(await readLatestWatermark(streamsDir(root), 'parent')).toBe('result')
  })

  test('a tool result spilled by tool-result-cap stays readable in full after the session scratch is gone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memory-spilled-result-'))
    roots.push(root)
    const rule = '규칙 17: 배포는 목요일 오전에만 한다.'
    const output = `${'서론 문단입니다. '.repeat(1000)}${rule}${' 부록 문단입니다.'.repeat(1000)}`
    const sessionId = `memory-spill-${process.pid}-${Date.now()}`
    const cap = await toolResultCapPlugin.plugin({
      config: toolResultCapPlugin.configSchema?.parse(undefined),
      logger: noopPluginLogger,
    } as never)
    const result: ToolResult = { content: [{ type: 'text', text: output }] }
    await cap.hooks!['tool.after']!(
      { tool: 'bash', sessionId, callId: 'call-1', result },
      { agentDir: root, pluginName: 'tool-result-cap', logger: noopPluginLogger },
    )
    await rm(sessionTmpDir(sessionId), { recursive: true, force: true })
    expect(result.content[0]).not.toEqual({ type: 'text', text: output })
    const path = join(root, 'parent.jsonl')
    const records = [
      { type: 'message', id: 'ask', message: { role: 'user', content: '런북을 읽고 규칙을 기억해 줘.' } },
      {
        type: 'message',
        id: 'result',
        parentId: 'ask',
        message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', ...result },
      },
    ]
    await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
    const payload = { parentSessionId: 'parent', parentTranscriptPath: path, agentDir: root }
    const logger = worker()

    let fetched = ''
    const shown = await runPage(logger, root, payload, true, async () => {
      fetched = await readRepeatedRecord(logger, root, 'result')
    })

    expect(shown.prompt).not.toContain(rule)
    expect(JSON.stringify(shown.records[1])).not.toContain(SPILLED_TEXT_DETAILS_KEY)
    expect(JSON.parse(fetched).message.content[0].text).toBe(output)
  })

  test('a long failed bash result stays recoverable through the logger after the session scratch is gone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memory-failed-bash-'))
    roots.push(root)
    const rule = '규칙 17: 배포는 목요일 오전에만 한다.'
    const output = `${'서론 문단입니다. '.repeat(1000)}${rule}${' 부록 문단입니다.'.repeat(1000)}\n\nCommand exited with code 1`
    const sessionId = `memory-failed-bash-${process.pid}-${Date.now()}`
    const hooks = createHookBus()
    const cap = await toolResultCapPlugin.plugin({
      config: toolResultCapPlugin.configSchema?.parse(undefined),
      logger: noopPluginLogger,
    } as never)
    hooks.registerAll('tool-result-cap', root, noopPluginLogger, cap.hooks!)
    const bash = {
      name: 'bash',
      label: 'bash',
      description: '',
      parameters: Type.Object({ command: Type.String() }),
      async execute() {
        return { content: [{ type: 'text' as const, text: output }], details: undefined, isError: true }
      },
    }
    const wrapped = wrapBuiltinToolDefinition(bash, {
      agentDir: root,
      sessionId,
      hooks,
      getOrigin: () => ({ kind: 'tui', sessionId }),
      permissions: createPermissionService(),
      bashSandboxBoundary: {
        ensureAvailable: async () => {},
        resolveProcStrategy: async () => ({ strategy: 'proc-bind' as const }),
        buildCommand: buildSandboxedCommand,
      },
    })

    const thrown = await wrapped
      .execute('call-1', { command: 'cat runbook.md; exit 1' }, undefined, undefined, {} as never)
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      )
    await rm(sessionTmpDir(sessionId), { recursive: true, force: true })
    // Pi stores a thrown tool call from its message alone, with no details.
    const path = join(root, 'parent.jsonl')
    const records = [
      { type: 'message', id: 'ask', message: { role: 'user', content: '런북을 읽고 규칙을 기억해 줘.' } },
      {
        type: 'message',
        id: 'result',
        parentId: 'ask',
        message: {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'bash',
          content: [{ type: 'text', text: thrown!.message }],
          details: {},
          isError: true,
        },
      },
    ]
    await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
    const payload = { parentSessionId: 'parent', parentTranscriptPath: path, agentDir: root }
    const logger = worker()

    let fetched = ''
    await runPage(logger, root, payload, true, async () => {
      fetched = await readRepeatedRecord(logger, root, 'result')
    })

    expect(thrown?.message).not.toContain('/tmp/tool-results/')
    expect(JSON.parse(fetched).message.content[0].text).toContain(rule)
  })

  test('keeps showing a system record in full when the page that showed it was not committed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memory-system-record-'))
    roots.push(root)
    const logger = worker()

    await runPage(logger, root, await parent(root, 'first', systemPrompt, 1), false)
    const second = await runPage(logger, root, await parent(root, 'second', systemPrompt, 2), true)

    expect(second.records[0].message.sections.preamble).toBe(systemPrompt)
    expect(second.prompt).not.toContain('repeated-system-record')
  })

  test('shows a changed system record in full', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memory-system-record-'))
    roots.push(root)
    const logger = worker()

    await runPage(logger, root, await parent(root, 'first', systemPrompt, 1), true)
    const changed = await runPage(logger, root, await parent(root, 'second', `${systemPrompt} 새 규칙.`, 2), true)

    expect(changed.records[0].message.sections.preamble).toBe(`${systemPrompt} 새 규칙.`)
  })
})
