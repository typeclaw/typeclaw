import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { analyzeGitCommand } from '@/bundled-plugins/github-cli-auth/git-command'
import { createPermissionService } from '@/permissions/permissions'
import { createHookBus } from '@/plugin'
import { buildSandboxedCommand, sessionTmpDir } from '@/sandbox'

import { defaultBuiltinPiToolDefinitions, wrapBuiltinToolDefinition } from './plugin-tools'
import type { SessionOrigin } from './session-origin'

const cleanup: string[] = []

afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function setup(options: { block?: boolean } = {}) {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-bash-cwd-'))
  const sessionId = `bash-cwd-${randomUUID()}`
  cleanup.push(agentDir, sessionTmpDir(sessionId))
  const seen: string[] = []
  const hooks = createHookBus()
  hooks.registerAll('probe', agentDir, { info() {}, warn() {}, error() {}, debug() {} } as never, {
    'tool.before': async (event) => {
      seen.push(String(event.args.command))
      return options.block === true ? { block: true, reason: 'recorded' } : undefined
    },
  })
  const builtin = defaultBuiltinPiToolDefinitions(agentDir).find((tool) => tool.name === 'bash')
  if (builtin === undefined) throw new Error('bash tool definition not found')
  const origin: SessionOrigin = { kind: 'tui', sessionId }
  const bash = wrapBuiltinToolDefinition(builtin, {
    agentDir,
    sessionId,
    hooks,
    getOrigin: () => origin,
    permissions: createPermissionService(),
    // Runs the command on the host without bwrap, through the real pipeline.
    bashSandboxBoundary: {
      ensureAvailable: async () => {},
      resolveProcStrategy: async () => ({ strategy: 'proc-bind' as const }),
      resolveRuntime: async () => ({ env: {}, mounts: [] }),
      buildCommand: (command, policy) => ({ ...buildSandboxedCommand(command, policy ?? {}), commandString: command }),
    },
  })
  const run = (params: Record<string, unknown>) =>
    bash.execute('call', params as never, undefined, undefined, {} as never)
  return { agentDir, seen, run }
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map((part) => part.text ?? '').join('')
}

describe('bash cwd', () => {
  test('runs the command in cwd, quoting a path that holds a single quote', async () => {
    // given a folder whose name needs quoting
    const { agentDir, seen, run } = await setup()
    await mkdir(path.join(agentDir, "it's here"))

    // when bash runs with that relative cwd
    const result = await run({ command: 'pwd', cwd: "it's here" })

    // then hooks saw the cd prefix and the command ran in that folder
    expect(seen).toEqual([`cd './it'\\''s here' || exit\npwd`])
    expect(text(result).trim().endsWith("it's here")).toBe(true)
  })

  test('a missing cwd fails with the shell cd error and the command does not run', async () => {
    // given an agent folder without the requested directory
    const { agentDir, run } = await setup()

    // when bash runs with it as cwd
    const outcome = run({ command: 'touch marker', cwd: 'missing' })

    // then the shell's own cd error names the path and nothing ran
    await expect(outcome).rejects.toThrow(/cd: \.\/missing: No such file or directory/)
    await expect(access(path.join(agentDir, 'marker'))).rejects.toThrow()
  })

  test('a relative cwd that looks like a cd option is still a folder in the agent folder', async () => {
    // given a folder named like a cd flag
    const { agentDir, run } = await setup()
    await mkdir(path.join(agentDir, '-P'))

    // when bash runs with it as cwd
    const result = await run({ command: 'pwd', cwd: '-P' })

    // then the command ran in that folder, not in $HOME
    expect(text(result).trim().endsWith('-P')).toBe(true)
  })

  test.each(['false || touch marker', 'true; touch marker', 'true\ntouch marker'])(
    'a missing cwd runs no part of %p',
    async (command) => {
      // given an agent folder without the requested directory
      const { agentDir, run } = await setup()

      // when a command with ||, ; or several lines runs behind that cwd
      await expect(run({ command, cwd: 'missing' })).rejects.toThrow(/cd: \.\/missing/)

      // then no later part ran in the agent folder
      await expect(access(path.join(agentDir, 'marker'))).rejects.toThrow()
    },
  )

  test('guards analyze a command behind cwd exactly like the hand-typed cd form', async () => {
    // given a guard that records each command and blocks it before it runs
    const { seen, run } = await setup({ block: true })

    // when the same push is sent through cwd and with a typed cd prefix
    await expect(run({ command: 'git push origin main', cwd: '/tmp/repo' })).rejects.toThrow('blocked: recorded')
    await expect(run({ command: 'cd /tmp/repo || exit\ngit push origin main' })).rejects.toThrow('blocked: recorded')

    // then guards see identical commands, and the git broker resolves the checkout from the cd
    expect(seen[0]).toBe(seen[1]!)
    const checkouts: string[] = []
    const decision = await analyzeGitCommand(seen[0]!, {
      cwd: '/agent',
      resolvers: {
        resolveRemoteUrl: async (cwd) => {
          checkouts.push(cwd)
          return 'https://github.com/acme-corp/app.git'
        },
        resolveConfig: async () => null,
        resolveCurrentBranch: async () => 'main',
      },
    })
    expect(decision).toMatchObject({ kind: 'inject', repoSlug: 'acme-corp/app' })
    expect(checkouts).toContain('/tmp/repo')
  })
})
