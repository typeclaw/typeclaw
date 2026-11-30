import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type BashOperations, createBashToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { wrapBuiltinToolDefinition } from '@/agent/plugin-tools'
import { VAULT_WINDOW_WITHHELD, vaultRedactHook } from '@/bundled-plugins/typevault'
import { noopPermissionService } from '@/permissions'
import { createPermissionService } from '@/permissions/permissions'
import {
  createHookBus,
  type PluginContext,
  type PluginExports,
  type ToolAfterEvent,
  type ToolBeforeEvent,
} from '@/plugin'
import { buildSandboxedCommand, type SandboxPolicy } from '@/sandbox'

import secretRedactionPlugin, { CLIPPED_MARKER, DETAILS_OMITTED, REDACTION_FAILED, WINDOW_WITHHELD } from './index'

const GITHUB_PAT = 'gh' + 'p_' + 'A1b2C3d4'.repeat(5)
const ENV_NAME = 'TEST_SECRET_REDACTION_TOKEN'
const ENV_VALUE = 'env-token-value-0123456789'
const PLACEHOLDER = /«secret:[^#»\s]*#[0-9a-f]{12}»/g
const hookCtx = { agentDir: '/agent', pluginName: 'secret-redaction', logger: console }

async function load(agentDir = '/agent'): Promise<{ hooks: NonNullable<PluginExports['hooks']>; warnings: string[] }> {
  const warnings: string[] = []
  const ctx: PluginContext<any> = {
    name: 'secret-redaction',
    version: undefined,
    agentDir,
    config: undefined,
    logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
    permissions: noopPermissionService,
    github: {
      resolveTokenForRepo: async () => ({ kind: 'unavailable', reason: 'test' }),
      hasAppTokenResolver: () => false,
    },
    spawnSubagent: async () => {},
  }
  const exports = await secretRedactionPlugin.plugin(ctx)
  return { hooks: exports.hooks ?? {}, warnings }
}

async function runTool(
  hooks: NonNullable<PluginExports['hooks']>,
  text: string,
  sessionId = 'sess-1',
  details?: unknown,
): Promise<ToolAfterEvent> {
  const event: ToolAfterEvent = {
    tool: 'read',
    sessionId,
    callId: 'call-1',
    result: { content: [{ type: 'text', text }], ...(details !== undefined ? { details } : {}) },
  }
  await hooks['tool.after']?.(event, hookCtx)
  return event
}

function textOf(event: ToolAfterEvent): string {
  const part = event.result.content[0]
  return part?.type === 'text' ? part.text : ''
}

async function callBefore(
  hooks: NonNullable<PluginExports['hooks']>,
  tool: string,
  args: Record<string, unknown>,
  sessionId = 'sess-1',
): Promise<{ args: Record<string, unknown>; result: unknown }> {
  const event: ToolBeforeEvent = { tool, sessionId, callId: 'call-2', args }
  const result = await hooks['tool.before']?.(event, hookCtx)
  return { args: event.args, result }
}

beforeEach(() => {
  process.env[ENV_NAME] = ENV_VALUE
})

afterEach(() => {
  delete process.env[ENV_NAME]
})

function agentDirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'typeclaw-secret-redaction-'))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  return dir
}

describe('secret-redaction plugin', () => {
  test('replaces env secrets and vendor tokens in tool output and details', async () => {
    const { hooks } = await load()
    const event = await runTool(hooks, `token=${ENV_VALUE}\npat=${GITHUB_PAT}\nok`, 'sess-1', {
      diff: `+${GITHUB_PAT}`,
      lines: 3,
    })

    const text = textOf(event)
    expect(text).not.toContain(ENV_VALUE)
    expect(text).not.toContain(GITHUB_PAT)
    expect(text).toMatch(
      new RegExp(
        `^token=«secret:${ENV_NAME}#[0-9a-f]{12}»\\npat=«secret:github_personal_access_token#[0-9a-f]{12}»\\nok$`,
      ),
    )
    expect(JSON.stringify(event.result.details)).not.toContain(GITHUB_PAT)
    expect((event.result.details as { lines: number }).lines).toBe(3)
  })

  test('gives the same secret the same placeholder across calls', async () => {
    const { hooks } = await load()
    const first = textOf(await runTool(hooks, GITHUB_PAT))
    const second = textOf(await runTool(hooks, `again ${GITHUB_PAT}`))
    expect(second).toBe(`again ${first}`)
  })

  test('leaves output without secrets byte-identical', async () => {
    const { hooks } = await load()
    const text = 'const token = process.env.GH_TOKEN\n토큰은 환경 변수에 있습니다'
    expect(textOf(await runTool(hooks, text))).toBe(text)
  })

  test('write restores placeholders the session was shown into the file content', async () => {
    const { hooks } = await load()
    const shown = textOf(await runTool(hooks, `GH_TOKEN=${GITHUB_PAT}`))

    const { args, result } = await callBefore(hooks, 'write', { path: '.env.local', content: `${shown}\n` })

    expect(result).toBeUndefined()
    expect(args.content).toBe(`GH_TOKEN=${GITHUB_PAT}\n`)
  })

  test('edit restores placeholders in oldText and newText without touching the original edits', async () => {
    const { hooks } = await load()
    const shown = textOf(await runTool(hooks, `token: ${ENV_VALUE}`))
    const edits = [{ oldText: shown, newText: `${shown}\nextra: 1` }]

    const { args, result } = await callBefore(hooks, 'edit', { path: 'config.yaml', edits })

    expect(result).toBeUndefined()
    expect(args.edits).toEqual([{ oldText: `token: ${ENV_VALUE}`, newText: `token: ${ENV_VALUE}\nextra: 1` }])
    expect(edits[0]!.oldText).toBe(shown)
  })

  test('other tools receive the placeholder text unchanged', async () => {
    const { hooks } = await load()
    const shown = textOf(await runTool(hooks, GITHUB_PAT))

    const { args, result } = await callBefore(hooks, 'bash', { command: `curl -H "Authorization: ${shown}" x` })

    expect(result).toBeUndefined()
    expect(args.command).toBe(`curl -H "Authorization: ${shown}" x`)
  })

  test('blocks a write whose placeholder another session produced', async () => {
    const { hooks } = await load()
    const shown = textOf(await runTool(hooks, GITHUB_PAT, 'owner-session'))
    const placeholder = shown.match(PLACEHOLDER)?.[0] ?? ''

    const { result } = await callBefore(hooks, 'write', { path: 'out.txt', content: shown }, 'other-session')

    expect(result).toMatchObject({ block: true })
    expect((result as { reason: string }).reason).toContain(placeholder)
  })

  test('forgets a session placeholders when the session ends', async () => {
    const { hooks } = await load()
    const shown = textOf(await runTool(hooks, GITHUB_PAT))
    await hooks['session.end']?.({ sessionId: 'sess-1' } as never, hookCtx)

    const { result } = await callBefore(hooks, 'write', { path: 'out.txt', content: shown })

    expect(result).toMatchObject({ block: true })
  })

  test('withholds a result it cannot scan instead of passing it through', async () => {
    const { hooks, warnings } = await load()
    const event: ToolAfterEvent = {
      tool: 'read',
      sessionId: 'sess-1',
      callId: 'call-1',
      result: {
        content: [
          {
            type: 'text',
            get text(): string {
              throw new Error('boom')
            },
          } as never,
        ],
      },
    }

    await hooks['tool.after']?.(event, hookCtx)

    expect(event.result.content).toEqual([{ type: 'text', text: REDACTION_FAILED }])
    expect(warnings.some((w) => w.includes('boom'))).toBe(true)
  })

  test('registers no hooks when the operator turns it off in .env, and says so in the log', async () => {
    const dir = agentDirWith({ '.env': 'TYPECLAW_REDACT_SECRETS=off\n' })
    try {
      const { hooks, warnings } = await load(dir)
      expect(hooks).toEqual({})
      expect(warnings.some((w) => w.includes('TYPECLAW_REDACT_SECRETS'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('ignores an opt-out from agent-writable dotenv variants and the process environment', async () => {
    const dir = agentDirWith({ '.env': 'OTHER=1\n', '.env.local': 'TYPECLAW_REDACT_SECRETS=off\n' })
    process.env.TYPECLAW_REDACT_SECRETS = 'off'
    try {
      const { hooks } = await load(dir)
      expect(textOf(await runTool(hooks, GITHUB_PAT))).not.toContain(GITHUB_PAT)
    } finally {
      delete process.env.TYPECLAW_REDACT_SECRETS
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('stays on for any other value of the switch', async () => {
    const dir = agentDirWith({ '.env': 'TYPECLAW_REDACT_SECRETS=on\n' })
    try {
      const { hooks } = await load(dir)
      expect(textOf(await runTool(hooks, GITHUB_PAT))).not.toContain(GITHUB_PAT)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('scans detail keys and replaces data it cannot scan', async () => {
    const { hooks } = await load()
    class Opaque {
      token: string
      constructor(token: string) {
        this.token = token
      }
    }
    let deep: Record<string, unknown> = { leaf: GITHUB_PAT }
    for (let i = 0; i < 40; i++) deep = { next: deep }
    class Tokens extends Array<string> {
      toJSON(): string {
        return GITHUB_PAT
      }
    }
    const event = await runTool(hooks, 'ok', 'sess-1', {
      byToken: { [GITHUB_PAT]: 1 },
      opaque: new Opaque(GITHUB_PAT),
      subclass: Tokens.from(['x']),
      serializer: { safe: 'ok', toJSON: () => GITHUB_PAT },
      deep,
    })

    const serialized = JSON.stringify(event.result.details)
    expect(serialized).not.toContain(GITHUB_PAT)
    expect((event.result.details as { opaque: unknown }).opaque).toBe(DETAILS_OMITTED)
    expect(serialized).toContain(DETAILS_OMITTED)
  })

  test('masks a private key whose BEGIN line was cut from a truncated bash result', async () => {
    const { hooks } = await load()
    const tail = [
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU',
      '-----END OPENSSH PRIVATE KEY-----',
      'build ok',
      '',
      '[Showing lines 4001-6000 of 6000. Full output: /tmp/pi-bash-1.log]',
    ].join('\n')

    const text = textOf(await runTool(hooks, tail))

    expect(text).not.toContain('b3BlbnNzaC1rZXktdjEAAAAABG5vbmU')
    expect(text).toMatch(/^«secret:private_key#[0-9a-f]{12}»\nbuild ok\n/)
  })

  test('masks secrets in a failed bash result', async () => {
    const { hooks } = await load()
    const failed = `curl: (22) 401 for token ${ENV_VALUE}\n\nCommand exited with code 22`
    const text = textOf(await runTool(hooks, failed))
    expect(text).not.toContain(ENV_VALUE)
    expect(text).toEndWith('Command exited with code 22')
  })

  const BASH_NOTICE = '[Showing lines 3-5 of 5. Full output: /tmp/pi-bash-1.log]'
  const PASSPHRASE = 'correct horse battery staple'

  function bashEvent(window: string, completeOutput: string | undefined): ToolAfterEvent {
    return {
      tool: 'bash',
      sessionId: 'sess-1',
      callId: 'call-1',
      result: {
        content: [{ type: 'text', text: `${window}\n\n${BASH_NOTICE}` }],
        details: { truncation: { content: window, truncated: true } },
      },
      ...(completeOutput !== undefined ? { completeOutput } : {}),
    }
  }

  async function withEnv<T>(name: string, value: string, run: () => Promise<T>): Promise<T> {
    process.env[name] = value
    try {
      return await run()
    } finally {
      delete process.env[name]
    }
  }

  test('masks the visible lines of a multiline secret that the bash window cut, short lines included', async () => {
    const value = ['header-line-of-the-key', 'body-line-one-AAAAAAAAAAAA', 'short', 'tail=='].join('\n')
    await withEnv('TEST_SECRET_REDACTION_MULTI_KEY', value, async () => {
      const { hooks } = await load()
      const window = ['short', 'tail==', 'build ok'].join('\n')
      const event = bashEvent(window, `start\n${value}\nbuild ok`)

      await hooks['tool.after']?.(event, hookCtx)

      expect(textOf(event)).toMatch(/^«secret-clipped»\nbuild ok\n\n\[Showing lines/)
      expect(JSON.stringify(event.result)).not.toContain('tail==')
    })
  })

  test('masks the visible part of a passphrase that the window cut mid-line', async () => {
    await withEnv('TEST_SECRET_REDACTION_PASSWORD', PASSPHRASE, async () => {
      const { hooks } = await load()
      const window = 'battery staple","next":1}'
      const event = bashEvent(window, `{"password":"${PASSPHRASE}","next":1}`)

      await hooks['tool.after']?.(event, hookCtx)

      expect(textOf(event)).toMatch(/^«secret-clipped»","next":1\}/)
      expect(JSON.stringify(event.result)).not.toContain('battery staple')
    })
  })

  test('leaves a window alone when nothing crosses its cut', async () => {
    const { hooks } = await load()
    const event = bashEvent('line 3\nline 4\nline 5', 'line 1\nline 2\nline 3\nline 4\nline 5')
    await hooks['tool.after']?.(event, hookCtx)
    expect(textOf(event)).toBe(`line 3\nline 4\nline 5\n\n${BASH_NOTICE}`)
  })

  test('withholds the window when the complete output is not available', async () => {
    const { hooks } = await load()
    const event = bashEvent('tail of a log larger than pi keeps', undefined)

    await hooks['tool.after']?.(event, hookCtx)

    expect(textOf(event)).toBe(WINDOW_WITHHELD)
    expect((event.result.details as { truncation: { content?: string } }).truncation.content).toBeUndefined()
  })

  describe('through the builtin bash wrapper with typevault redacting first', () => {
    const vaultValue = 'vault-only-value-0123'
    const window = `battery staple" ${vaultValue}\nbuild ok`
    const complete = `{"password":"${PASSPHRASE}" ${vaultValue}\nbuild ok`
    const boundary = {
      ensureAvailable: async () => {},
      resolveProcStrategy: async () => ({ strategy: 'proc-bind' as const }),
      resolveRuntime: async () => ({ env: {}, mounts: [] }),
      buildCommand(command: string, options: SandboxPolicy | undefined) {
        return { ...buildSandboxedCommand(command, options), commandString: command }
      },
    }

    let calls = 0

    async function runBash(
      piResult: Record<string, unknown> | (() => never),
      vaultValues: readonly string[] = [vaultValue],
      options: { uncoordinatedConfig?: boolean; secretRedaction?: boolean } = {},
    ): Promise<{ text: string; serialized: string }> {
      const agentDir = agentDirWith({})
      if (options.uncoordinatedConfig === true) {
        // An occupied window-state path makes the call uncoordinated, so the
        // wrapper prepends its read-only config notice to the bash output.
        writeFileSync(join(agentDir, 'typeclaw.json'), '{}\n')
        mkdirSync(join(agentDir, '.typeclaw', 'credential-staging', 'typeclaw.json.window.json', 'occupied'), {
          recursive: true,
        })
      }
      const silent = { info: () => {}, warn: () => {}, error: () => {} }
      const bus = createHookBus()
      bus.registerAll('typevault', agentDir, silent, {
        'tool.after': vaultRedactHook(async () => vaultValues, silent),
      })
      if (options.secretRedaction !== false) {
        bus.registerAll('secret-redaction', agentDir, silent, (await load(agentDir)).hooks)
      }
      const tool = {
        name: 'bash',
        label: 'bash',
        description: '',
        parameters: Type.Object({ command: Type.String() }),
        async execute() {
          return typeof piResult === 'function' ? piResult() : (piResult as never)
        },
      }
      const wrapped = wrapBuiltinToolDefinition(tool, {
        agentDir,
        sessionId: 'sess-1',
        hooks: bus,
        getOrigin: () => ({ kind: 'tui', sessionId: 'sess-1' }),
        permissions: createPermissionService(),
        bashSandboxBoundary: boundary,
      })
      try {
        // A distinct command per call keeps the shared loop guard out of the way.
        const command = `cat app-${++calls}.log`
        const result = await wrapped.execute('c', { command }, undefined, undefined, {} as never)
        const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
        return { text, serialized: JSON.stringify(result) }
      } catch (error) {
        // A nonzero exit reaches the model as the thrown error's message.
        const text = error instanceof Error ? error.message : String(error)
        return { text, serialized: text }
      } finally {
        rmSync(agentDir, { recursive: true, force: true })
      }
    }

    test('success', async () => {
      await withEnv('TEST_SECRET_REDACTION_PASSWORD', PASSPHRASE, async () => {
        const { text, serialized } = await runBash({
          content: [{ type: 'text', text: `${window}\n\n${BASH_NOTICE}` }],
          details: { truncation: { content: window, truncated: true } },
          structuredContent: { output: complete, truncated: false, exit_code: 0 },
        })

        expect(text).toMatch(/^«secret-clipped»/)
        expect(text).not.toContain(vaultValue)
        expect(serialized).not.toContain('battery staple')
        expect(serialized).not.toContain(vaultValue)
      })
    })

    test('nonzero exit', async () => {
      await withEnv('TEST_SECRET_REDACTION_PASSWORD', PASSPHRASE, async () => {
        const { text, serialized } = await runBash({
          content: [{ type: 'text', text: `${window}\n\n${BASH_NOTICE}\n\nCommand exited with code 1` }],
          details: { truncation: { content: window, truncated: true } },
          structuredContent: { output: complete, truncated: false, exit_code: 1 },
          isError: true,
        })

        expect(text).toMatch(/^«secret-clipped»/)
        expect(text).toContain('Command exited with code 1')
        expect(text).not.toContain(vaultValue)
        expect(serialized).not.toContain('battery staple')
      })
    })

    test('redacts the visible part of a vault-only value that the window cut', async () => {
      const vaultOnly = 'vault-only-secret-4567'
      const cutWindow = `${vaultOnly.slice(6)}\nbuild ok`
      const { text, serialized } = await runBash(
        {
          content: [{ type: 'text', text: `${cutWindow}\n\n${BASH_NOTICE}` }],
          details: { truncation: { content: cutWindow, truncated: true } },
          structuredContent: { output: `token=${vaultOnly}\nbuild ok\n`, truncated: false, exit_code: 0 },
        },
        [vaultOnly],
      )

      expect(text).toStartWith('[redacted]\nbuild ok')
      expect(serialized).not.toContain(vaultOnly.slice(6))
    })

    describe('a Base64 vault-only value cut by the window', () => {
      const vaultOnly = 'vault-only-secret-4567'
      const encoded = Buffer.from(vaultOnly).toString('base64')
      const cutWindow = `${encoded.slice(8)}\nbuild ok`
      const piResult = (extra: Record<string, unknown>, suffix = '') => ({
        content: [{ type: 'text', text: `${cutWindow}\n\n${BASH_NOTICE}${suffix}` }],
        details: { truncation: { content: cutWindow, truncated: true } },
        structuredContent: { output: `token=${encoded}\nbuild ok\n`, truncated: false, exit_code: 0 },
        ...extra,
      })

      test('success', async () => {
        const { text, serialized } = await runBash(piResult({}), [vaultOnly])
        expect(text).toStartWith('[redacted]\nbuild ok')
        expect(serialized).not.toContain(encoded.slice(8))
      })

      test('nonzero exit', async () => {
        const { text } = await runBash(piResult({ isError: true }, '\n\nCommand exited with code 1'), [vaultOnly])
        expect(text).toStartWith('[redacted]\nbuild ok')
        expect(text).toContain('Command exited with code 1')
      })

      test('success with secret-redaction turned off', async () => {
        const { text, serialized } = await runBash(piResult({}), [vaultOnly], { secretRedaction: false })
        expect(text).toStartWith('[redacted]\nbuild ok')
        expect(serialized).not.toContain(encoded.slice(8))
      })

      test('a clipped timeout with secret-redaction turned off is withheld by typevault', async () => {
        const { text } = await runBash(
          () => {
            throw new Error(`${encoded.slice(8)}\nbuild ok\n\n${BASH_NOTICE}\n\nCommand timed out after 5 seconds`)
          },
          [vaultOnly],
          { secretRedaction: false },
        )
        expect(text).toStartWith(`${VAULT_WINDOW_WITHHELD}\n\nCommand timed out after 5 seconds`)
        expect(text).not.toContain(encoded.slice(8))
      })

      test('an over-bound success with secret-redaction turned off is withheld by typevault', async () => {
        const { text, serialized } = await runBash(
          {
            content: [{ type: 'text', text: `${cutWindow}\n\n${BASH_NOTICE}` }],
            details: { truncation: { content: cutWindow, truncated: true }, fullOutputPath: '/tmp/pi-bash-9.log' },
            structuredContent: { output: 'first megabyte only', truncated: true, exit_code: 0 },
          },
          [vaultOnly],
          { secretRedaction: false },
        )
        expect(text).toBe(`${VAULT_WINDOW_WITHHELD}\n\nFull output: /tmp/pi-bash-9.log`)
        expect(serialized).not.toContain(encoded.slice(8))
      })

      test('nonzero exit behind the read-only config notice', async () => {
        const { text } = await runBash(piResult({ isError: true }, '\n\nCommand exited with code 1'), [vaultOnly], {
          uncoordinatedConfig: true,
        })
        expect(text).toStartWith('[TypeClaw config guard]')
        expect(text).toContain('[redacted]\nbuild ok')
        expect(text).toContain('Command exited with code 1')
        expect(text).not.toContain(encoded.slice(8))
      })
    })

    test('withholds a grep line pi clipped, keeping its location and the other lines', async () => {
      const agentDir = agentDirWith({ 'app.min.js': 'x' })
      const silent = { info: () => {}, warn: () => {}, error: () => {} }
      const bus = createHookBus()
      bus.registerAll('typevault', agentDir, silent, {
        'tool.after': vaultRedactHook(async () => [vaultValue], silent),
      })
      bus.registerAll('secret-redaction', agentDir, silent, (await load(agentDir)).hooks)
      const output = [
        `app.min.js:3: secret-part\r${'a'.repeat(480)}token=clipped-cred... [truncated]`,
        'app.min.js:9: short safe line',
        '',
        '[Some lines truncated to 500 chars. Use read tool to see full lines]',
      ].join('\n')
      const tool = {
        name: 'grep',
        label: 'grep',
        description: '',
        parameters: Type.Object({ pattern: Type.String(), path: Type.String() }),
        async execute() {
          return {
            content: [{ type: 'text' as const, text: output }],
            details: { linesTruncated: true, truncation: { content: output, truncated: true } },
          }
        },
      }
      const wrapped = wrapBuiltinToolDefinition(tool, {
        agentDir,
        sessionId: 'sess-1',
        hooks: bus,
        getOrigin: () => ({ kind: 'tui', sessionId: 'sess-1' }),
        permissions: createPermissionService(),
      })
      try {
        const result = await wrapped.execute(
          'c',
          { pattern: 'token', path: join(agentDir, 'app.min.js') },
          undefined,
          undefined,
          {} as never,
        )
        const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')

        expect(text).toStartWith('app.min.js:3: [long line withheld')
        expect(text).toContain('app.min.js:9: short safe line')
        expect(JSON.stringify(result)).not.toContain('clipped-cred')
        expect(JSON.stringify(result)).not.toContain('secret-part')
      } finally {
        rmSync(agentDir, { recursive: true, force: true })
      }
    })

    test('ignores an empty vault field while checking a cut window', async () => {
      const { text } = await runBash(
        {
          content: [{ type: 'text', text: `line 3\nline 4\n\n${BASH_NOTICE}` }],
          details: { truncation: { content: 'line 3\nline 4', truncated: true } },
          structuredContent: { output: 'line 1\nline 2\nline 3\nline 4\n', truncated: false, exit_code: 0 },
        },
        ['', vaultValue],
      )
      expect(text).toStartWith('line 3\nline 4')
    })

    test('withholds the output when another hook rewrote the start of the window', async () => {
      await withEnv('TEST_SECRET_REDACTION_PASSWORD', PASSPHRASE, async () => {
        const { text, serialized } = await runBash(
          {
            content: [{ type: 'text', text: `${window}\n\n${BASH_NOTICE}` }],
            details: { truncation: { content: window, truncated: true }, fullOutputPath: '/tmp/pi-bash-1.log' },
            structuredContent: { output: complete, truncated: false, exit_code: 0 },
          },
          ['staple"'],
        )

        expect(text).toBe(`${WINDOW_WITHHELD}\n\nFull output: /tmp/pi-bash-1.log`)
        expect(serialized).not.toContain('battery')
      })
    })

    describe('real pi bash with a scripted backend', () => {
      function scripted(output: string, end: 'timeout' | 'abort' | 'exit'): BashOperations {
        return {
          async exec(_command, _cwd, { onData }) {
            onData(Buffer.from(output))
            if (end === 'timeout') throw new Error('timeout:5')
            if (end === 'abort') throw new Error('aborted')
            return { exitCode: 0 }
          },
        }
      }

      async function runPiBash(output: string, end: 'timeout' | 'abort' | 'exit'): Promise<string> {
        const agentDir = agentDirWith({})
        const silent = { info: () => {}, warn: () => {}, error: () => {} }
        const bus = createHookBus()
        bus.registerAll('secret-redaction', agentDir, silent, (await load(agentDir)).hooks)
        const tool = createBashToolDefinition(agentDir, {
          operations: scripted(output, end),
          exposeSessionEnvironment: false,
        })
        const wrapped = wrapBuiltinToolDefinition(tool, {
          agentDir,
          sessionId: 'sess-1',
          hooks: bus,
          getOrigin: () => ({ kind: 'tui', sessionId: 'sess-1' }),
          permissions: createPermissionService(),
          bashSandboxBoundary: boundary,
        })
        try {
          const command = `run-${++calls}`
          const result = await wrapped.execute('c', { command }, undefined, undefined, {} as never)
          return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        } finally {
          rmSync(agentDir, { recursive: true, force: true })
        }
      }

      const longOutput = Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`).join('\n')

      test('withholds a truncated timeout window, keeping the status', async () => {
        const text = await runPiBash(longOutput, 'timeout')
        expect(text).toStartWith(`${WINDOW_WITHHELD}\n\nCommand timed out after 5 seconds`)
        expect(text).not.toContain('line 2500')
      })

      test('withholds a truncated abort window, keeping the status', async () => {
        const text = await runPiBash(longOutput, 'abort')
        expect(text).toStartWith(`${WINDOW_WITHHELD}\n\nCommand aborted`)
        expect(text).not.toContain('line 2500')
      })

      test('keeps the output of a timeout that pi did not cut', async () => {
        const text = await runPiBash('server listening on :3000', 'timeout')
        expect(text).toStartWith('server listening on :3000\n\nCommand timed out after 5 seconds')
      })

      test('keeps a short newline-terminated tail after an oversized earlier line', async () => {
        const text = await runPiBash(`${'x'.repeat(120_000)}\nall tests passed\n`, 'exit')
        expect(text).toContain('all tests passed')
        expect(text).not.toContain(WINDOW_WITHHELD)
      })

      test('keeps a tail window that ends in a blank line', async () => {
        const text = await runPiBash(`${longOutput}\n\n`, 'exit')
        expect(text).toContain('line 2500')
        expect(text).not.toContain(WINDOW_WITHHELD)
      })

      test('keeps the newline-terminated tail window of a successful run with nothing cut', async () => {
        const text = await runPiBash(`${longOutput}\n`, 'exit')
        expect(text).toContain('line 2500')
        expect(text).not.toContain(WINDOW_WITHHELD)
      })
    })
  })

  test('refuses to write a clipped marker, while full placeholders still round-trip', async () => {
    const { hooks } = await load()
    const shown = textOf(await runTool(hooks, GITHUB_PAT))

    const clipped = await callBefore(hooks, 'write', { path: 'out.txt', content: `token=${CLIPPED_MARKER}` })
    const clippedEdit = await callBefore(hooks, 'edit', {
      path: 'out.txt',
      edits: [{ oldText: 'x', newText: `${shown} ${CLIPPED_MARKER}` }],
    })
    const full = await callBefore(hooks, 'write', { path: 'out.txt', content: `token=${shown}` })

    expect(clipped.result).toMatchObject({ block: true })
    expect(clippedEdit.result).toMatchObject({ block: true })
    expect(full.result).toBeUndefined()
    expect(full.args.content).toBe(`token=${GITHUB_PAT}`)
  })

  test('restores a passphrase with spaces byte-exact', async () => {
    const passphrase = 'correct horse battery staple'
    process.env.TEST_SECRET_REDACTION_PASSWORD = passphrase
    try {
      const { hooks } = await load()
      const shown = textOf(await runTool(hooks, `password: ${passphrase}`))
      expect(shown).not.toContain(passphrase)

      const { args } = await callBefore(hooks, 'write', { path: 'db.yaml', content: shown })

      expect(args.content).toBe(`password: ${passphrase}`)
    } finally {
      delete process.env.TEST_SECRET_REDACTION_PASSWORD
    }
  })

  test('restores a form-encoded value to the same encoded bytes', async () => {
    const value = "pass word+with'(punct)*~!"
    const formEncoded = new URLSearchParams({ v: value }).toString().slice(2)
    expect(formEncoded).not.toBe(value)
    expect(formEncoded).not.toBe(encodeURIComponent(value))
    process.env.TEST_SECRET_REDACTION_FORM_TOKEN = value
    try {
      const { hooks } = await load()
      const shown = textOf(await runTool(hooks, `POST body: token=${formEncoded}&q=1`))
      expect(shown).not.toContain(formEncoded)

      const { args } = await callBefore(hooks, 'write', { path: 'request.txt', content: shown })

      expect(args.content).toBe(`POST body: token=${formEncoded}&q=1`)
    } finally {
      delete process.env.TEST_SECRET_REDACTION_FORM_TOKEN
    }
  })
})
