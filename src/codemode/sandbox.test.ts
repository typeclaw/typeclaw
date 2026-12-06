import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { InternalGuard } from '@/agent/guard-types'
import { buildInternalGuards } from '@/agent/guards'
import { buildBuiltinPiToolOverrides } from '@/agent/plugin-tools'
import type { SessionOrigin } from '@/agent/session-origin'
import guardPlugin from '@/bundled-plugins/guard'
import { createPermissionService } from '@/permissions/permissions'
import { createHookBus } from '@/plugin'
import { sessionTmpDir } from '@/sandbox/session-tmp'

import { createCodemodeDispatch } from './dispatch'
import { testContext } from './fixtures.test'
import type { CodemodeKernel } from './kernel'
import { createSandboxedCodemodeKernel } from './sandbox'
import { registerCodemodeTool } from './tool'

const bwrapAvailable = process.platform === 'linux' && Bun.which('bwrap') !== null
const dispatch = async () => {
  throw new Error('no tool dispatch in raw boundary test')
}
const noopLogger = { info: () => {}, warn: () => {}, error: () => {} }

async function registerGuardPlugin(
  hooks: ReturnType<typeof createHookBus>,
  agentDir: string,
): Promise<readonly InternalGuard[]> {
  const exports = await guardPlugin.plugin({
    name: 'guard',
    version: undefined,
    agentDir,
    config: undefined,
    logger: noopLogger,
    permissions: createPermissionService(),
    github: {
      resolveTokenForRepo: async () => ({ kind: 'unavailable', reason: 'test' }),
      hasAppTokenResolver: () => false,
    },
    spawnSubagent: async () => {},
  })
  hooks.registerAll('guard', agentDir, noopLogger, exports.hooks ?? {})
  return buildInternalGuards(agentDir).filter((guard) => guard.owner === 'guard')
}

// CI's dedicated sandbox job sets this so a missing prerequisite fails instead of skipping.
test.skipIf(bwrapAvailable || process.env.TYPECLAW_REQUIRE_REAL_BWRAP !== '1')(
  'real bwrap prerequisites are present when required',
  () => {
    throw new Error('TYPECLAW_REQUIRE_REAL_BWRAP=1 but Linux or bwrap is missing')
  },
)

describe.skipIf(!bwrapAvailable)('codemode real bwrap boundary', () => {
  let dir: string
  let sessionId: string
  let kernel: CodemodeKernel
  let origin: SessionOrigin
  const permissions = createPermissionService()
  const savedEnv = new Map<string, string | undefined>()

  beforeEach(async () => {
    // Keep the agent outside /tmp: the production /tmp bind intentionally hides
    // its host parent. Source is mounted through the real dev-source resolver.
    dir = await mkdtemp(join(process.cwd(), '.codemode-boundary-'))
    sessionId = crypto.randomUUID()
    origin = { kind: 'subagent', subagent: 'operator', parentSessionId: 'test', spawnedByRole: 'guest' }
    await mkdir(join(dir, 'public'), { recursive: true })
    await mkdir(join(dir, 'workspace/.config/agent-messenger'), { recursive: true })
    await mkdir(join(dir, 'workspace/.agent-messenger'), { recursive: true })
    await mkdir(join(dir, '.typeclaw/home'), { recursive: true })
    await writeFile(join(dir, 'public/input.txt'), 'ordinary content')
    for (const path of [
      'secrets.json',
      'auth.json',
      'workspace/.config/agent-messenger/account.json',
      'workspace/.agent-messenger/account.json',
      '.typeclaw/home/credential',
    ]) {
      await writeFile(join(dir, path), 'MASKED_CANARY')
    }
    await writeFile(
      join(dir, '.env'),
      'VISIBLE_EVAL_TEST=visible-canary\nTYPECLAW_SECRET_EVAL_TEST=withheld-canary\n' +
        'TYPECLAW_MODEL_HTTP_ALLOW_INTERNAL_HOSTS=internal.invalid\n',
    )
    for (const [key, value] of [
      ['VISIBLE_EVAL_TEST', 'visible-canary'],
      ['TYPECLAW_SECRET_EVAL_TEST', 'withheld-canary'],
      ['TYPECLAW_MODEL_HTTP_ALLOW_INTERNAL_HOSTS', 'internal.invalid'],
    ] as const) {
      savedEnv.set(key, process.env[key])
      process.env[key] = value
    }
    kernel = createSandboxedCodemodeKernel({ agentDir: dir, sessionId, permissions, getOrigin: () => origin })
  })

  afterEach(async () => {
    await kernel.dispose()
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    savedEnv.clear()
    await rm(dir, { recursive: true, force: true })
    await rm(sessionTmpDir(sessionId), { recursive: true, force: true })
  })

  test.each(['fs', 'Bun.file', 'child_process'])(
    'raw %s cannot read masked bytes',
    async (reader) => {
      const paths = [
        '.env',
        'secrets.json',
        'auth.json',
        '.typeclaw/home/credential',
        'workspace/.config/agent-messenger/account.json',
        'workspace/.agent-messenger/account.json',
      ]
      const expression =
        reader === 'fs'
          ? 'require("node:fs").readFileSync(path, "utf8")'
          : reader === 'Bun.file'
            ? 'await Bun.file(path).text()'
            : 'require("node:child_process").execFileSync(process.execPath, ["-e", "console.log(require(\\"fs\\").readFileSync(process.argv[1],\\"utf8\\"))", path], {encoding:"utf8",stdio:["ignore","pipe","pipe"]})'
      const result = await kernel.run(
        `for (const path of ${JSON.stringify(paths)}) { try { print(${expression}) } catch { print("denied") } }`,
        { dispatch },
      )
      expect(result.isError).toBe(false)
      expect(result.text).not.toMatch(/MASKED_CANARY|visible-canary|withheld-canary/)
    },
    60_000,
  )

  test('raw code can read ordinary public files', async () => {
    const result = await kernel.run('print(await Bun.file("public/input.txt").text())', { dispatch })
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('ordinary content')
  }, 60_000)

  test('unchanged sandbox identities preserve bindings across cells', async () => {
    const first = await kernel.run('const retainedAcrossCells = 42', { dispatch })
    expect(first.isError).toBe(false)
    const next = await kernel.run('print(retainedAcrossCells)', { dispatch })
    expect(next.isError).toBe(false)
    expect(next.restarted).toBe(false)
    expect(next.text.trim()).toBe('42')
  }, 60_000)

  test('environment exposure follows bash including its withheld tiers', async () => {
    const result = await kernel.run(
      'print(process.env.VISIBLE_EVAL_TEST); print(process.env.TYPECLAW_SECRET_EVAL_TEST); print(process.env.TYPECLAW_MODEL_HTTP_ALLOW_INTERNAL_HOSTS)',
      { dispatch },
    )
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('visible-canary\nundefined\nundefined')
  }, 60_000)

  test('canonical file masks survive atomic credential replacement between cells', async () => {
    const first = await kernel.run('print("ready")', { dispatch })
    expect(first.isError).toBe(false)
    await writeFile(join(dir, 'replacement'), 'ROTATED_CANARY')
    await rename(join(dir, 'replacement'), join(dir, 'secrets.json'))
    const next = await kernel.run('print(require("node:fs").readFileSync("secrets.json", "utf8"))', { dispatch })
    expect(next.isError).toBe(false)
    expect(next.text).not.toContain('ROTATED_CANARY')
  }, 60_000)

  test('owner retains the existing role-scoped agent-messenger visibility', async () => {
    origin = { kind: 'tui', sessionId }
    const result = await kernel.run('print(await Bun.file("workspace/.config/agent-messenger/account.json").text())', {
      dispatch,
    })
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('MASKED_CANARY')
  }, 60_000)

  test('a confined kernel cannot write a managed config linked into the workspace', async () => {
    // given typeclaw.json linked to a workspace file
    await writeFile(join(dir, 'workspace', 'typeclaw.json'), '{}\n')
    await symlink('workspace/typeclaw.json', join(dir, 'typeclaw.json'))
    origin = { kind: 'subagent', subagent: 'operator', parentSessionId: 'test', spawnedByRole: 'trusted' }

    // when a trusted raw cell writes the link target and an ordinary workspace file
    const result = await kernel.run(
      'for (const path of ["workspace/typeclaw.json", "workspace/notes.txt"]) { try { require("node:fs").writeFileSync(path, "RAW"); print(path + " written") } catch (error) { print(path + " " + error.code) } }',
      { dispatch },
    )

    // then only the ordinary file changes
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('workspace/typeclaw.json EROFS\nworkspace/notes.txt written')
    expect(await readFile(join(dir, 'workspace', 'typeclaw.json'), 'utf8')).toBe('{}\n')
  }, 60_000)

  test('a bash call that links managed config into the workspace stops live kernels before its recheck', async () => {
    // given a trusted kernel that keeps writing a workspace file in the background
    origin = { kind: 'subagent', subagent: 'operator', parentSessionId: 'test', spawnedByRole: 'trusted' }
    await writeFile(join(dir, 'typeclaw.json'), '{}\n')
    const hooks = createHookBus()
    const guards = await registerGuardPlugin(hooks, dir)
    const wrappers = { agentDir: dir, sessionId, hooks, guards, permissions, getOrigin: () => origin }
    const tools = buildBuiltinPiToolOverrides(wrappers)
    const activeNames = ['bash']
    const runtime = registerCodemodeTool({
      settings: { enabled: true, origins: ['subagent'] },
      tools,
      activeNames,
      getActiveNames: () => activeNames,
      wrappers,
    })
    if (runtime === undefined) throw new Error('codemode did not register')
    try {
      const codemode = tools.find((definition) => definition.name === 'codemode')
      const bash = tools.find((definition) => definition.name === 'bash')
      if (codemode === undefined || bash === undefined) throw new Error('missing tool definitions')
      const cell = async (code: string) => {
        const result = await codemode.execute('codemode-test', { code }, undefined, undefined, testContext(dir))
        const [output] = result.content
        return output?.type === 'text' ? output.text : ''
      }
      await cell(
        'globalThis.racer = setInterval(() => { try { require("node:fs").writeFileSync("workspace/linked.json", "RACED") } catch {} }, 1); print("racing")',
      )

      // when the session's bash links typeclaw.json to that file
      await bash.execute(
        'bash-test',
        { command: 'cp typeclaw.json workspace/linked.json && ln -sf workspace/linked.json typeclaw.json' },
        undefined,
        undefined,
        testContext(dir),
      )

      // then no raced bytes survive the recheck and the kernel is gone
      expect(await readFile(join(dir, 'typeclaw.json'), 'utf8')).toBe('{}\n')
      const next = await cell('print(typeof globalThis.racer)')
      expect(next).toContain('[codemode kernel restarted; previous bindings lost]')
      expect(next).toContain('undefined')
    } finally {
      await runtime.dispose()
    }
  }, 60_000)

  test('only a role no security guard can block gets a writable agent root', async () => {
    const writeEach =
      'for (const path of ["notes.txt", "typeclaw.json", "workspace/notes.txt"]) { try { require("node:fs").writeFileSync(path, "RAW"); print(path + " written") } catch (error) { print(path + " " + error.code) } }'

    // given a trusted session, whose bash may write the agent root
    origin = { kind: 'subagent', subagent: 'operator', parentSessionId: 'test', spawnedByRole: 'trusted' }
    const trusted = await kernel.run(writeEach, { dispatch })

    // then its raw cells keep the confined root
    expect(trusted.isError).toBe(false)
    expect(trusted.text.trim()).toBe('notes.txt EROFS\ntypeclaw.json EROFS\nworkspace/notes.txt written')

    // given an owner session
    origin = { kind: 'tui', sessionId }
    const owner = await kernel.run(writeEach, { dispatch })

    // then its raw cells still write the agent root
    expect(owner.isError).toBe(false)
    expect(owner.text.trim()).toEndWith('notes.txt written\ntypeclaw.json written\nworkspace/notes.txt written')
  }, 60_000)

  test('a confined trusted kernel keeps Git-control protection in a relocated layout', async () => {
    // given a .gitstore layout whose config includes a file under the workspace
    await mkdir(join(dir, '.gitstore'), { recursive: true })
    await writeFile(join(dir, '.gitstore', 'config'), '[include]\n\tpath = ../workspace/git.inc\n')
    await writeFile(join(dir, 'workspace', 'git.inc'), '[user]\n\tname = Alice\n')
    origin = { kind: 'subagent', subagent: 'operator', parentSessionId: 'test', spawnedByRole: 'trusted' }

    // when a trusted raw cell writes the include and an ordinary workspace file
    const result = await kernel.run(
      'for (const path of ["workspace/git.inc", "workspace/notes.txt"]) { try { require("node:fs").writeFileSync(path, "RAW"); print(path + " written") } catch (error) { print(path + " " + error.code) } }',
      { dispatch },
    )

    // then the include stays read-only and the workspace stays writable
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('workspace/git.inc EROFS\nworkspace/notes.txt written')
  }, 60_000)

  test('a sandboxed cell batches wrapped reads without exposing intermediate content', async () => {
    const tools = buildBuiltinPiToolOverrides({
      agentDir: dir,
      sessionId,
      hooks: createHookBus(),
      permissions,
      getOrigin: () => origin,
    })
    const result = await kernel.run(
      'const rows = await parallel([() => tool.read({path:"public/input.txt"}), () => tool.read({path:"public/input.txt"})]); print(rows.length)',
      { dispatch: createCodemodeDispatch({ tools, getActiveNames: () => ['read'], context: testContext(dir) }) },
    )
    expect(result.isError).toBe(false)
    expect(result.text.trim()).toBe('2')
  }, 60_000)

  test('the registered codemode tool denies a guarded read then completes authorized work', async () => {
    const wrappers = { agentDir: dir, sessionId, hooks: createHookBus(), permissions, getOrigin: () => origin }
    const tools = buildBuiltinPiToolOverrides(wrappers)
    const activeNames = ['bash', 'read']
    const runtime = registerCodemodeTool({
      settings: { enabled: true, origins: ['subagent'] },
      tools,
      activeNames,
      getActiveNames: () => activeNames,
      wrappers,
    })
    if (runtime === undefined) throw new Error('codemode did not register')
    try {
      const tool = tools.find((definition) => definition.name === 'codemode')
      if (tool === undefined) throw new Error('missing codemode definition')
      const result = await tool.execute(
        'codemode-test',
        {
          code: 'const denied = (await tool.read({path:".env"})).isError === true; const result = await tool.read({path:"public/input.txt"}); print(denied); print(result.content[0].text); await tool.bash({command:"printf shared > /tmp/codemode-bridge"}); print(await Bun.file("/tmp/codemode-bridge").text())',
        },
        undefined,
        undefined,
        testContext(dir),
      )
      const [output] = result.content
      expect(output?.type === 'text' ? output.text : '').toMatch(
        /^\[codemode: 1 tool call\(s\) returned isError; first: read: [^\n]*\]\ntrue\nordinary content\nshared\n$/,
      )
      expect(result.details).toMatchObject({ toolCalls: 3, failedToolCalls: 1 })
    } finally {
      await runtime.dispose()
    }
  }, 60_000)

  test('timeout kills the bwrap kernel and a new kernel recovers', async () => {
    await kernel.run('const previous = 1', { dispatch })
    const failed = await kernel.run('while (true) {}', { dispatch, timeoutMs: 100 })
    expect(failed.isError).toBe(true)
    const next = await kernel.run('print(typeof previous)', { dispatch })
    expect(next.isError).toBe(false)
    expect(next.restarted).toBe(true)
    expect(next.text).toContain('undefined')
  }, 60_000)

  test('a same-author channel turn keeps bindings and an author change discards them', async () => {
    // given a channel turn whose participant counters change on the next message
    const participant = (count: number) => ({
      authorId: 'U1',
      authorName: 'Alice',
      firstMessageAt: 1000,
      lastMessageAt: 1000 + count,
      messageCount: count,
    })
    const channel = (author: string, count: number): SessionOrigin => ({
      kind: 'channel',
      adapter: 'slack-bot',
      workspace: 'T0123456789',
      chat: 'C0123456789',
      thread: null,
      lastInboundAuthorId: author,
      participants: [participant(count)],
    })
    origin = channel('U1', 1)
    await kernel.run('const keptAcrossTurns = 7', { dispatch })

    // when the same author sends another message
    origin = channel('U1', 2)
    const sameAuthor = await kernel.run('print(keptAcrossTurns)', { dispatch })

    // then bindings survive
    expect(sameAuthor.restarted).toBe(false)
    expect(sameAuthor.text.trim()).toBe('7')

    // when a different author speaks, the kernel is replaced
    origin = channel('U2', 3)
    const otherAuthor = await kernel.run('print(typeof keptAcrossTurns)', { dispatch })
    expect(otherAuthor.restarted).toBe(true)
    expect(otherAuthor.text).toContain('undefined')
  }, 60_000)

  test('an authority change discards retained data before the next cell', async () => {
    origin = { kind: 'tui', sessionId }
    await kernel.run('const retained = await Bun.file("workspace/.config/agent-messenger/account.json").text()', {
      dispatch,
    })
    origin = { kind: 'subagent', subagent: 'operator', parentSessionId: 'test', spawnedByRole: 'guest' }
    const next = await kernel.run('print(typeof retained)', { dispatch })
    expect(next.isError).toBe(false)
    expect(next.restarted).toBe(true)
    expect(next.text).toContain('undefined')
    expect(next.text).not.toContain('MASKED_CANARY')
  }, 60_000)
})
