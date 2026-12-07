import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { noopPermissionService } from '@/permissions'
import type { PluginContext, PluginExports, ToolAfterEvent } from '@/plugin'
import { holdSessionTmp, sessionTmpDir } from '@/sandbox'

import toolResultCapPlugin, { resolveCapOptionsFromConfig } from './index'

function makeCtx(overrides: { config: unknown }): {
  ctx: PluginContext<any>
  logs: string[]
} {
  const logs: string[] = []
  const ctx: PluginContext<any> = {
    name: 'tool-result-cap',
    version: undefined,
    agentDir: '/agent',
    config: overrides.config,
    logger: {
      info: (m) => logs.push(`info:${m}`),
      warn: (m) => logs.push(`warn:${m}`),
      error: (m) => logs.push(`error:${m}`),
    },
    permissions: noopPermissionService,
    github: {
      resolveTokenForRepo: async () => ({ kind: 'unavailable', reason: 'test' }),
      hasAppTokenResolver: () => false,
    },
    spawnSubagent: async () => {},
  }
  return { ctx, logs }
}

async function loadPlugin(ctx: PluginContext<any>): Promise<PluginExports> {
  return toolResultCapPlugin.plugin(ctx)
}

function hookCtx(pluginName = 'tool-result-cap') {
  return {
    agentDir: '/agent',
    pluginName,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
}

function defaultEvent(overrides: Partial<ToolAfterEvent>): ToolAfterEvent {
  return {
    tool: 'read',
    sessionId: 'sess-1',
    callId: 'call-1',
    result: { content: [{ type: 'text', text: 'ok' }] },
    ...overrides,
  }
}

describe('tool-result-cap plugin', () => {
  test('rejects imageMaxBytes below 1024', () => {
    expect(() => toolResultCapPlugin.configSchema?.parse({ imageMaxBytes: 100 })).toThrow()
  })

  test('rejects textMaxBytes below 1024', () => {
    expect(() => toolResultCapPlugin.configSchema?.parse({ textMaxBytes: 100 })).toThrow()
  })

  test('returns empty exports when disabled', async () => {
    const config = toolResultCapPlugin.configSchema?.parse({ enabled: false })
    const { ctx } = makeCtx({ config })
    const exports = await loadPlugin(ctx)
    expect(exports).toEqual({})
  })

  test('mutates oversized image results in-place', async () => {
    const config = toolResultCapPlugin.configSchema?.parse({ imageMaxBytes: 1024, textMaxBytes: 1024 })
    const { ctx } = makeCtx({ config })
    const exports = await loadPlugin(ctx)
    const hook = exports.hooks?.['tool.after']
    if (!hook) throw new Error('tool.after hook missing')

    const event = defaultEvent({
      result: { content: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(5000) }] },
    })

    await hook(event, hookCtx())

    expect(event.result.content[0]?.type).toBe('text')
    expect((event.result.content[0] as { text: string }).text).toContain('tool-result-cap')
  })

  test('logs a summary line on every capped tool call', async () => {
    const config = toolResultCapPlugin.configSchema?.parse({ imageMaxBytes: 1024, textMaxBytes: 1024 })
    const { ctx, logs } = makeCtx({ config })
    const exports = await loadPlugin(ctx)
    const hook = exports.hooks?.['tool.after']
    if (!hook) throw new Error('tool.after hook missing')

    await hook(
      defaultEvent({
        result: { content: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(5000) }] },
      }),
      hookCtx(),
    )

    const info = logs.find((l) => l.startsWith('info:[tool-result-cap]'))
    expect(info).toContain('imagesReplaced=1')
    expect(info).toContain('bytesElided=5000')
  })

  test('stays silent when nothing exceeds the thresholds', async () => {
    const config = toolResultCapPlugin.configSchema?.parse(undefined)
    const { ctx, logs } = makeCtx({ config })
    const exports = await loadPlugin(ctx)
    const hook = exports.hooks?.['tool.after']
    if (!hook) throw new Error('tool.after hook missing')

    await hook(defaultEvent({ result: { content: [{ type: 'text', text: 'short' }] } }), hookCtx())

    expect(logs).toEqual([])
  })

  test('skips tools listed in exemptTools', async () => {
    const config = toolResultCapPlugin.configSchema?.parse({
      imageMaxBytes: 1024,
      textMaxBytes: 1024,
      exemptTools: ['read'],
    })
    const { ctx, logs } = makeCtx({ config })
    const exports = await loadPlugin(ctx)
    const hook = exports.hooks?.['tool.after']
    if (!hook) throw new Error('tool.after hook missing')

    const event = defaultEvent({
      tool: 'read',
      result: { content: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(5000) }] },
    })

    await hook(event, hookCtx())

    expect(event.result.content[0]).toEqual({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(5000) })
    expect(logs).toEqual([])
  })
})

describe('tool-result-cap spill', () => {
  const sessionId = `tool-result-cap-spill-${process.pid}-${Date.now()}`
  const spillDir = join(sessionTmpDir(sessionId), 'tool-results')
  const big = `HEAD${'x'.repeat(40_000)}TAIL`

  afterEach(() => {
    rmSync(sessionTmpDir(sessionId), { recursive: true, force: true })
  })

  async function hooks() {
    const { ctx } = makeCtx({ config: toolResultCapPlugin.configSchema?.parse(undefined) })
    const exports = await loadPlugin(ctx)
    const before = exports.hooks?.['tool.before']
    const after = exports.hooks?.['tool.after']
    if (!before || !after) throw new Error('hooks missing')
    return { before, after }
  }

  function textOf(event: ToolAfterEvent): string {
    return (event.result.content[0] as { text: string }).text
  }

  test('saves an oversized bash result to the session scratch dir and points the model at it', async () => {
    const { after } = await hooks()
    const event = defaultEvent({ tool: 'bash', sessionId, result: { content: [{ type: 'text', text: big }] } })

    await after(event, hookCtx())

    const text = textOf(event)
    const path = /(\/tmp\/tool-results\/[0-9a-f]+\.txt)/.exec(text)?.[1]
    expect(path).toBeDefined()
    expect(text.startsWith('HEAD')).toBe(true)
    expect(text.endsWith('TAIL')).toBe(true)
    expect(text.length).toBeLessThanOrEqual(10_240)
    expect(readFileSync(join(sessionTmpDir(sessionId), path!.slice('/tmp/'.length)), 'utf8')).toBe(big)
  })

  test('a thrown bash result keeps its middle up to the configured cap and is not spilled', async () => {
    const output = `${'a'.repeat(10_000)}MIDDLE-MARKER${'b'.repeat(10_000)}`
    const { after } = await hooks()
    const event = defaultEvent({
      tool: 'bash',
      sessionId,
      isError: true,
      result: { content: [{ type: 'text', text: output }] },
    })

    await after(event, hookCtx())

    expect(textOf(event)).toBe(output)
    expect(existsSync(spillDir)).toBe(false)
  })

  test('keeps the spilled text up to the configured cap in details for transcript readers', async () => {
    const { after } = await hooks()
    const event = defaultEvent({
      tool: 'bash',
      sessionId,
      result: {
        content: [
          { type: 'text', text: 'short' },
          { type: 'text', text: big },
        ],
        details: { exitCode: 0 },
      },
    })

    await after(event, hookCtx())

    expect(event.result.details).toEqual({ exitCode: 0, toolResultCapSpilledText: { '1': big.slice(0, 32_768) } })
  })

  test.skipIf(process.platform === 'win32')(
    'the middle of a long single line comes back through a bash character range',
    async () => {
      const line = `${'a'.repeat(40_000)}MIDDLE-MARKER${'b'.repeat(40_000)}`
      const { after } = await hooks()
      const event = defaultEvent({ tool: 'bash', sessionId, result: { content: [{ type: 'text', text: line }] } })

      await after(event, hookCtx())

      expect(textOf(event)).not.toContain('MIDDLE-MARKER')
      const path = /(\/tmp\/tool-results\/[0-9a-f]+\.txt)/.exec(textOf(event))![1]!
      const backing = join(sessionTmpDir(sessionId), path.slice('/tmp/'.length))
      const from = `+${40_001}`
      const range = await Bun.$`tail -c ${from} ${backing} | head -c 13`.text()
      const recovered = defaultEvent({
        tool: 'bash',
        sessionId,
        callId: 'range-1',
        result: { content: [{ type: 'text', text: range }] },
      })
      await after(recovered, hookCtx())
      expect(textOf(recovered)).toBe('MIDDLE-MARKER')
      expect(readdirSync(spillDir)).toHaveLength(1)
    },
  )
  test('keeps the configured cap for tools other than bash and read', async () => {
    const { after } = await hooks()
    const text = 'x'.repeat(20_000)
    const event = defaultEvent({ tool: 'grep', sessionId, result: { content: [{ type: 'text', text }] } })

    await after(event, hookCtx())

    expect(textOf(event)).toBe(text)
  })

  test('does not spill a read of a spill file again', async () => {
    const { before, after } = await hooks()
    const first = defaultEvent({ tool: 'bash', sessionId, result: { content: [{ type: 'text', text: big }] } })
    await after(first, hookCtx())
    const path = /(\/tmp\/tool-results\/[0-9a-f]+\.txt)/.exec(textOf(first))![1]

    await before({ tool: 'read', sessionId, callId: 'read-1', args: { path } }, hookCtx())
    const reread = defaultEvent({
      tool: 'read',
      sessionId,
      callId: 'read-1',
      result: { content: [{ type: 'text', text: `${big}MORE` }] },
    })
    await after(reread, hookCtx())

    expect(textOf(reread)).not.toContain('/tmp/tool-results/')
    expect(textOf(reread)).toContain('textMaxBytes=32768')
    expect(readdirSync(spillDir)).toHaveLength(1)
  })

  test('a read of a spill file returns a long single line whole up to the configured cap', async () => {
    const line = `${'a'.repeat(10_000)}MIDDLE-MARKER${'b'.repeat(10_000)}`
    const { before, after } = await hooks()
    const transcript = defaultEvent({ tool: 'read', sessionId, result: { content: [{ type: 'text', text: line }] } })
    await after(transcript, hookCtx())
    expect(textOf(transcript)).not.toContain('MIDDLE-MARKER')
    const path = /(\/tmp\/tool-results\/[0-9a-f]+\.txt)/.exec(textOf(transcript))![1]

    await before({ tool: 'read', sessionId, callId: 'read-2', args: { path, offset: 1, limit: 1 } }, hookCtx())
    const reread = defaultEvent({
      tool: 'read',
      sessionId,
      callId: 'read-2',
      result: { content: [{ type: 'text', text: line }] },
    })
    await after(reread, hookCtx())

    expect(textOf(reread)).toBe(line)
  })

  test.skipIf(process.platform === 'win32')(
    'a link planted at the spill dir keeps the head only and writes nothing through it',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'spill-outside-'))
      try {
        mkdirSync(sessionTmpDir(sessionId), { recursive: true })
        symlinkSync(outside, spillDir)
        const { after } = await hooks()
        const event = defaultEvent({ tool: 'bash', sessionId, result: { content: [{ type: 'text', text: big }] } })

        await after(event, hookCtx())

        expect(textOf(event)).not.toContain('/tmp/tool-results/')
        expect(textOf(event).startsWith('HEAD')).toBe(true)
        expect(readdirSync(outside)).toEqual([])
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    },
  )

  test.skipIf(process.platform === 'win32')(
    'a link planted at the spill file is replaced, not written through',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'spill-outside-'))
      const target = join(outside, 'victim')
      try {
        writeFileSync(target, 'original')
        const { after } = await hooks()
        const first = defaultEvent({ tool: 'bash', sessionId, result: { content: [{ type: 'text', text: big }] } })
        await after(first, hookCtx())
        const name = /\/tmp\/tool-results\/([0-9a-f]+\.txt)/.exec(textOf(first))![1]!
        rmSync(join(spillDir, name))
        symlinkSync(target, join(spillDir, name))

        const second = defaultEvent({ tool: 'bash', sessionId, result: { content: [{ type: 'text', text: big }] } })
        await after(second, hookCtx())

        expect(readFileSync(target, 'utf8')).toBe('original')
        expect(lstatSync(join(spillDir, name)).isSymbolicLink()).toBe(false)
        expect(readFileSync(join(spillDir, name), 'utf8')).toBe(big)
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    },
  )

  test('spill files go away when the session releases its scratch dir', async () => {
    const release = holdSessionTmp(sessionId)
    const { after } = await hooks()
    await after(
      defaultEvent({ tool: 'bash', sessionId, result: { content: [{ type: 'text', text: big }] } }),
      hookCtx(),
    )
    expect(readdirSync(spillDir)).toHaveLength(1)

    await release()

    expect(existsSync(spillDir)).toBe(false)
  })
})

describe('resolveCapOptionsFromConfig', () => {
  test('returns null when enabled is false (load-time cap disabled)', () => {
    expect(resolveCapOptionsFromConfig({ enabled: false })).toBeNull()
  })

  test('honors user overrides and materializes exemptTools as a Set', () => {
    const opts = resolveCapOptionsFromConfig({ imageMaxBytes: 32_768, textMaxBytes: 8_192, exemptTools: ['read'] })
    expect(opts).not.toBeNull()
    expect(opts!.imageMaxBytes).toBe(32_768)
    expect(opts!.textMaxBytes).toBe(8_192)
    expect(opts!.exemptTools?.has('read')).toBe(true)
  })
})
