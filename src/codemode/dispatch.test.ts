import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'

import { buildBuiltinPiToolOverrides, wrapPluginTool } from '@/agent/plugin-tools'
import { createBudgetState, wrapToolDefinitionWithBudget } from '@/agent/tool-result-budget'
import { resolveCapOptionsFromConfig } from '@/bundled-plugins/tool-result-cap'
import { capToolResult } from '@/bundled-plugins/tool-result-cap/cap-result'
import { createPermissionService } from '@/permissions/permissions'
import { createHookBus } from '@/plugin'

import { createCodemodeDispatch } from './dispatch'
import { testContext, testKernel } from './fixtures.test'
import type { CodemodeKernel } from './kernel'

// The kernel spawns bash and kills POSIX process groups; codemode only runs in the
// Linux container stage.
describe.skipIf(process.platform === 'win32')('codemode wrapped tool routing', () => {
  let dir: string
  let kernel: CodemodeKernel
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'typeclaw-codemode-'))
    await mkdir(join(dir, 'workspace'))
    await writeFile(join(dir, 'workspace', 'one.txt'), 'selected line\n')
    await writeFile(join(dir, '.env'), 'HIDDEN=canary')
    kernel = testKernel(dir)
  })
  afterEach(async () => {
    await kernel.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  function tools() {
    return buildBuiltinPiToolOverrides({
      agentDir: dir,
      sessionId: crypto.randomUUID(),
      hooks: createHookBus(),
      permissions: createPermissionService(),
      getOrigin: () => ({ kind: 'tui', sessionId: 'test' }),
    })
  }

  test('a cell batches real wrapped reads and grep while suppressing intermediate data', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['read', 'grep'],
      context: testContext(dir),
    })
    const result = await kernel.run(
      'const results = await parallel([() => tool.read({path:"workspace/one.txt"}), () => tool.grep({pattern:"selected",path:"workspace/one.txt"})]); print(results.length)',
      { dispatch },
    )
    expect(result).toMatchObject({ isError: false, text: '2\n' })
  }, 10_000)

  test('guarded reads from a cell fail exactly like the direct wrapped call', async () => {
    const wrapped = tools()
    const read = wrapped.find((tool) => tool.name === 'read')
    if (read === undefined) throw new Error('missing read tool')
    const context = testContext(dir)
    let directError = ''
    try {
      await read.execute('direct', { path: '.env' }, undefined, undefined, context)
    } catch (error) {
      directError = error instanceof Error ? error.message : String(error)
    }
    expect(directError).not.toBe('')
    const result = await kernel.run(
      'const denied = await tool.read({path:".env"}); print(denied.isError, text(denied))',
      {
        dispatch: createCodemodeDispatch({ tools: wrapped, getActiveNames: () => ['read'], context }),
      },
    )
    expect(result.isError).toBe(false)
    expect(result.text).toContain(`]\ntrue ${directError}\n`)
    expect(result.text).not.toContain('canary')
  })

  test('one failing call in Promise.all keeps its siblings and the cell succeeds', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['read'],
      context: testContext(dir),
    })
    const result = await kernel.run(
      [
        'const [missing, found] = await Promise.all([tool.read({path:"workspace/missing.txt"}), tool.read({path:"workspace/one.txt"})])',
        'print(missing.isError, found.isError ?? false, text(found))',
      ].join('\n'),
      { dispatch },
    )
    expect(result.isError).toBe(false)
    expect(result.text).toContain('true false selected line')
    expect(result.text).toContain('[codemode: 1 tool call(s) returned isError; first: read: ')
  })

  test('the failure notice survives the default tool-result cap', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['read'],
      context: testContext(dir),
    })
    const result = await kernel.run('print("x".repeat(33 * 1024)); await tool.read({path:".env"})', { dispatch })
    const capped = { content: [{ type: 'text' as const, text: result.text }] }
    const options = resolveCapOptionsFromConfig(undefined)
    if (options === null) throw new Error('tool-result cap is disabled by default')
    expect(capToolResult('codemode', capped, options).textsTruncated).toBe(1)
    expect(capped.content[0]?.text).toStartWith('[codemode: 1 tool call(s) returned isError; first: read: ')
  })

  test('a zero-match grep is an ordinary result, not a failure', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['grep'],
      context: testContext(dir),
    })
    const result = await kernel.run(
      'const none = await tool.grep({pattern:"absent-token",path:"workspace/one.txt"}); print(none.isError === true, text(none))',
      { dispatch },
    )
    expect(result).toMatchObject({ isError: false, toolCalls: 1, failedToolCalls: 0 })
    expect(result.text).toStartWith('false No matches found')
  })

  test('the result counts only successful calls so an all-failed cell is distinguishable', async () => {
    const logger = { info() {}, warn() {}, error() {} }
    const failedFetch = wrapPluginTool(
      {
        description: 'fixture',
        parameters: z.object({}),
        execute: async () => ({ content: [{ type: 'text', text: 'fetch failed' }], details: { error: true } }),
      },
      {
        pluginName: 'test',
        toolName: 'plugin_fetch',
        agentDir: dir,
        sessionId: crypto.randomUUID(),
        logger,
        hooks: createHookBus(),
      },
    )
    const dispatch = createCodemodeDispatch({
      tools: [...tools(), failedFetch],
      getActiveNames: () => ['read', 'write', 'plugin_fetch'],
      context: testContext(dir),
    })
    const denied = 'tool.write({path:".env",content:"HIDDEN=changed"})'
    const failed = await kernel.run(`await ${denied}`, { dispatch })
    const rejected = await kernel.run(`await ${denied}; try { await tool.write({}) } catch {}`, { dispatch })
    const reported = await kernel.run(`await Promise.all([${denied}, tool.plugin_fetch({})])`, { dispatch })
    const mixed = await kernel.run(`await Promise.all([${denied}, tool.read({path:"workspace/one.txt"})])`, {
      dispatch,
    })
    const none = await kernel.run('print(1)', { dispatch })
    expect(failed).toMatchObject({ isError: false, toolCalls: 1, failedToolCalls: 1, succeededToolCalls: 0 })
    expect(rejected).toMatchObject({ isError: false, toolCalls: 2, failedToolCalls: 1, succeededToolCalls: 0 })
    expect(reported).toMatchObject({ isError: false, toolCalls: 2, failedToolCalls: 1, succeededToolCalls: 0 })
    expect(mixed).toMatchObject({ isError: false, toolCalls: 2, failedToolCalls: 1, succeededToolCalls: 1 })
    expect(none).toMatchObject({ isError: false, toolCalls: 0, succeededToolCalls: 0 })
    expect(await readFile(join(dir, '.env'), 'utf8')).toBe('HIDDEN=canary')
  })

  test('a cell whose own code throws is still an error', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['read'],
      context: testContext(dir),
    })
    const result = await kernel.run(
      'const missing = await tool.read({path:"workspace/missing.txt"}); if (missing.isError) throw new Error("cell gave up")',
      { dispatch },
    )
    expect(result.isError).toBe(true)
    expect(result.text).toContain('cell gave up')
  })

  test('the final budget wrapper is shared with direct tool calls', async () => {
    const state = createBudgetState()
    const wrapped = tools().map((tool) =>
      wrapToolDefinitionWithBudget(tool, { maxTotalBytes: 1, toolNames: ['read'] }, state),
    )
    const dispatch = createCodemodeDispatch({
      tools: wrapped,
      getActiveNames: () => ['read'],
      context: testContext(dir),
    })
    const result = await kernel.run(
      'await tool.read({path:"workspace/one.txt"}); const second = await tool.read({path:"workspace/one.txt"}); print(second.details.budgetExhausted)',
      { dispatch },
    )
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('true')
    expect(state.exhausted).toBe(true)
  })

  test.each(['codemode', 'spawn_subagent', 'coding_agent', 'channel_send', 'mcp_call', 'not_registered'])(
    'refuses %s before executing any target',
    async (name) => {
      const dispatch = createCodemodeDispatch({
        tools: tools(),
        getActiveNames: () => [name],
        context: testContext(dir),
      })
      await expect(dispatch({ name, args: {}, callId: 'test' }, new AbortController().signal)).rejects.toThrow()
    },
  )

  test('a registered but inactive tool remains inaccessible', async () => {
    const dispatch = createCodemodeDispatch({ tools: tools(), getActiveNames: () => [], context: testContext(dir) })
    await expect(
      dispatch({ name: 'read', args: { path: 'workspace/one.txt' }, callId: 'test' }, new AbortController().signal),
    ).rejects.toThrow()
  })

  test('recursion is refused through the real cell bridge', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['codemode'],
      context: testContext(dir),
    })
    const result = await kernel.run(
      'try { await tool.codemode({code:"print(42)"}) } catch (error) { print(error.kind) }',
      {
        dispatch,
      },
    )
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('refused')
  })

  // Directory grep needs Linux inode anchoring, so this only runs in the
  // container-stage platform.
  test.skipIf(process.platform !== 'linux')(
    'the prompt-hint chain reads nested files from directory grep output',
    async () => {
      await mkdir(join(dir, 'workspace', 'nested'))
      await writeFile(join(dir, 'workspace', 'nested', 'deep.txt'), 'needle body\n')
      const dispatch = createCodemodeDispatch({
        tools: tools(),
        getActiveNames: () => ['grep', 'read'],
        context: testContext(dir),
      })
      const result = await kernel.run(
        [
          "const root = 'workspace'",
          "const hits = await tool.grep({ pattern: 'needle', path: root })",
          "const files = [...new Set(text(hits).split('\\n').filter((l) => l.includes(':')).map((l) => root + '/' + l.split(':')[0]))]",
          'const bodies = await parallel(files.map((f) => () => tool.read({ path: f })))',
          'for (const [i, b] of bodies.entries()) print(files[i], text(b, 200))',
        ].join('\n'),
        { dispatch },
      )
      expect(result.isError).toBe(false)
      expect(result.text).toContain('workspace/nested/deep.txt')
      expect(result.text).toContain('needle body')
    },
  )

  test('a grep regex parse failure names the JS string escape cause', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['grep'],
      context: testContext(dir),
    })
    const broken = await kernel.run(
      'print(text(await tool.grep({pattern:"Text\\(|Label(",path:"workspace/one.txt"})))',
      { dispatch },
    )
    const valid = await kernel.run('print(text(await tool.grep({pattern:"selected",path:"workspace/one.txt"})))', {
      dispatch,
    })
    expect(broken.isError).toBe(false)
    expect(broken.text).toContain('regex parse error')
    expect(broken.text).toContain('literal: true')
    expect(valid.isError).toBe(false)
    expect(valid.text).toContain('selected line')
  })

  test('tool argument validation happens before wrapped execution', async () => {
    const dispatch = createCodemodeDispatch({
      tools: tools(),
      getActiveNames: () => ['read'],
      context: testContext(dir),
    })
    await expect(dispatch({ name: 'read', args: {}, callId: 'test' }, new AbortController().signal)).rejects.toThrow()
  })

  test.each([false, true])('active plugin calls retain their hook gate (allowed=%s)', async (allowed) => {
    let calls = 0
    let checked = 0
    const hooks = createHookBus()
    const logger = { info() {}, warn() {}, error() {} }
    hooks.registerAll('test', dir, logger, {
      'tool.before': () => {
        checked += 1
        return allowed ? undefined : { block: true, reason: 'fixture denial' }
      },
    })
    const wrapped = wrapPluginTool(
      {
        description: 'fixture',
        parameters: z.object({}),
        execute: async () => {
          calls += 1
          return { content: [{ type: 'text', text: 'fixture result' }] }
        },
      },
      { pluginName: 'test', toolName: 'plugin_echo', agentDir: dir, sessionId: crypto.randomUUID(), logger, hooks },
    )
    const result = await kernel.run('const response = await tool.plugin_echo({}); print(response.content.length)', {
      dispatch: createCodemodeDispatch({
        tools: [wrapped],
        getActiveNames: () => ['plugin_echo'],
        context: testContext(dir),
      }),
    })
    expect(result.isError).toBe(false)
    expect(checked).toBe(1)
    expect(calls).toBe(allowed ? 1 : 0)
    expect(result.text.endsWith('1\n')).toBe(true)
    expect(
      result.text.startsWith(
        '[codemode: 1 tool call(s) returned isError; first: plugin_echo: blocked: fixture denial]\n',
      ),
    ).toBe(!allowed)
  })
})
