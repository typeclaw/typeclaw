import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import githubCliAuth from '@/bundled-plugins/github-cli-auth'
import secretRedaction from '@/bundled-plugins/secret-redaction'
import toolResultCap, { toolResultCapConfigSchema } from '@/bundled-plugins/tool-result-cap'
import { createGithubTokenBridge } from '@/channels/github-token-bridge'
import { createPermissionService, rolesConfigSchema } from '@/permissions'
import { createHookBus } from '@/plugin'
import { buildSandboxedCommand, shellQuote } from '@/sandbox'

import { createProbeRunner, parseProbeFrame, ProbeRegistry } from './runner'
import type { WatchRecord } from './store'
import { MEMORY_TAIL_BYTES } from './verdict'

const id = crypto.randomUUID()
const w: WatchRecord = {
  id,
  probe: { command: 'true' },
  description: 'Probe',
  mode: 'judge',
  createdAt: 0,
  deadline: 1000,
  nextRunAt: 0,
  createdByRole: 'member',
  createdByOrigin: { kind: 'cron', jobId: 'job', jobKind: 'prompt', scheduledByRole: 'member' },
  wakeTarget: { kind: 'fresh' },
  status: 'active',
  consecutiveFailures: 0,
  consecutiveWakes: 0,
  pending: [],
}
test('hook can block a deferred command with the creator role before bash executes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watch-hook-'))
  try {
    const hooks = createHookBus(),
      seen: { sessionId: string; jobId: string; role?: string }[] = []
    hooks.registerAll('test-hook', dir, console, {
      'tool.before': (event) => {
        if (event.origin?.kind === 'cron')
          seen.push({ sessionId: event.sessionId, jobId: event.origin.jobId, role: event.origin.scheduledByRole })
        return { block: true, reason: 'denied by test policy' }
      },
    })
    const runner = createProbeRunner(
      dir,
      createPermissionService(),
      () => hooks,
      createGithubTokenBridge(),
      new ProbeRegistry(),
    )
    await expect(runner.run(w, new AbortController().signal)).rejects.toThrow('denied by test policy')
    expect(seen).toEqual([{ sessionId: `watch-${id}`, jobId: `watch:${id}`, role: 'member' }])
    expect(seen[0]!.sessionId).toMatch(/^[a-zA-Z0-9_-]+$/)
    const path = join(dir, 'workspace', '.typeclaw-watches', id)
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o700)
    await runner.cleanup(id)
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('a role that cannot see workspace keeps command state under public and cleanup clears both roots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watch-state-root-'))
  try {
    const hooks = createHookBus()
    hooks.registerAll('test-hook', dir, console, {
      'tool.before': () => ({ block: true, reason: 'denied by test policy' }),
    })
    const permissions = createPermissionService()
    permissions.replaceRoles(
      rolesConfigSchema.parse({ watcher: { match: ['slack:T0123'], permissions: ['watch.create'] } }),
    )
    const runner = createProbeRunner(dir, permissions, () => hooks, createGithubTokenBridge(), new ProbeRegistry())
    const runAs = (role: string) =>
      expect(
        runner.run(
          {
            ...w,
            createdByRole: role,
            createdByOrigin: { kind: 'cron', jobId: 'job', jobKind: 'prompt', scheduledByRole: role },
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('denied by test policy')
    const masked = join(dir, 'public', '.typeclaw-watches', id)
    const visible = join(dir, 'workspace', '.typeclaw-watches', id)
    await runAs('watcher')
    expect((await stat(masked)).isDirectory()).toBe(true)
    await expect(stat(visible)).rejects.toMatchObject({ code: 'ENOENT' })
    await runAs('member')
    expect((await stat(visible)).isDirectory()).toBe(true)
    await runner.cleanup(id)
    await expect(stat(masked)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(visible)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('a planted entry in public/ does not fail cleanup of workspace state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watch-public-planted-'))
  try {
    const runner = createProbeRunner(
      dir,
      createPermissionService(),
      () => createHookBus(),
      createGithubTokenBridge(),
      new ProbeRegistry(),
    )
    const visible = join(dir, 'workspace', '.typeclaw-watches', id)
    await mkdir(visible, { recursive: true })
    await mkdir(join(dir, 'public'), { recursive: true })
    await writeFile(join(dir, 'public', '.typeclaw-watches'), 'not a directory')

    await runner.cleanup(id)

    await expect(stat(visible)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test.skipIf(!Bun.which('bash'))(
  'short lines survive Pi display truncation and a missing cwd prevents all probe statements',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'watch-frame-'))
    try {
      // Exercise Pi and the complete wrapper; only replace the Linux process
      // boundary so these shell protocol regressions also run on dev machines.
      const hooks = createHookBus(),
        github = createGithubTokenBridge(),
        permissions = createPermissionService()
      const minted: string[] = []
      github.registerResolver(async (repo) => {
        minted.push(repo)
        return { token: 'fixture' }
      })
      let sandboxPreparations = 0
      const plugin = await githubCliAuth.plugin({
        name: 'github-cli-auth',
        version: undefined,
        config: undefined,
        agentDir: dir,
        logger: console,
        permissions,
        github,
        spawnSubagent: async () => {},
      })
      hooks.registerAll('github-cli-auth', dir, console, plugin.hooks!)
      await mkdir(join(dir, 'checkout'))
      await writeFile(join(dir, 'checkout', 'query-result'), 'ready')
      const runner = createProbeRunner(dir, permissions, () => hooks, github, new ProbeRegistry(), {
        ensureAvailable: async () => {
          sandboxPreparations++
        },
        resolveProcStrategy: async () => ({ strategy: 'proc-bind' }),
        resolveRuntime: async () => ({ env: {}, mounts: [] }),
        buildCommand: (command, options) => {
          const built = buildSandboxedCommand(command, options)
          const chdir = built.argv.indexOf('--chdir')
          if (chdir < 0) throw new Error('Missing sandbox cwd')
          // Stand in only for bwrap's chdir and the external GitHub CLI.
          return {
            ...built,
            commandString: `cd -- ${shellQuote(built.argv[chdir + 1]!)} || exit 1\ngh(){ cat query-result; }; export -f gh\n${command}`,
          }
        },
      })
      const run = (command: string, cwd?: string) =>
        runner.run({ ...w, probe: { command, cwd } }, new AbortController().signal)
      const result = await run(`for ((i=0;i<2100;i++)); do echo x; done; echo '끝'; exit 10`)
      expect(result).toMatchObject({ verdict: 'wake', summary: 'x\n'.repeat(2100) + '끝' })
      const query = 'gh pr view 1 -R owner/repo --json state'
      expect((await run(query, 'checkout')).summary).toBe('ready')
      expect(minted).toContain('owner/repo')
      const beforeCancellation = sandboxPreparations
      const minting = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>()
      github.registerResolver(async () => {
        minting.resolve()
        await release.promise
        return { token: 'fixture' }
      })
      const stop = new AbortController()
      const interrupted = runner.run({ ...w, probe: { command: query, cwd: 'checkout' } }, stop.signal)
      await minting.promise
      stop.abort(new Error('probe cancelled'))
      release.resolve()
      await expect(interrupted).rejects.toThrow('probe cancelled')
      expect(sandboxPreparations).toBe(beforeCancellation)
      await expect(run(query, 'missing-directory')).rejects.toThrow('missing-directory')
      await expect(run('echo first\ntouch unexpected\nexit 10', 'missing-directory')).rejects.toThrow(
        'missing-directory',
      )
      expect(await Bun.file(join(dir, 'unexpected')).exists()).toBe(false)
      const diff = (prefix: string, state?: WatchRecord['state']) =>
        runner.run(
          { ...w, mode: 'diff', state, probe: { command: `printf ${prefix}; printf '%08192d' 0` } },
          new AbortController().signal,
        )
      const baseline = await diff('first')
      const changed = await diff('second', baseline.state)
      expect(changed.verdict).toBe('wake')
      expect((await diff('second', changed.state)).verdict).toBe('quiet')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
test.skipIf(process.platform !== 'linux' || !Bun.which('bwrap'))(
  'real sandbox keeps stderr out of the verdict and allows state but not authority writes',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'watch-bwrap-'))
    try {
      const runner = createProbeRunner(
        dir,
        createPermissionService(),
        () => createHookBus(),
        createGithubTokenBridge(),
        new ProbeRegistry(),
      )
      const command = `test -z "\${TYPECLAW_WATCH_LAST_RUN_AT+x}" && test -n "$TYPECLAW_WATCH_ID" && touch "$TYPECLAW_WATCH_STATE_DIR/ok" || exit 1
if echo changed > .typeclaw/watches.json; then exit 1; fi
echo ready; echo diagnostic >&2; exit 10`
      expect(await runner.run({ ...w, probe: { command } }, new AbortController().signal)).toMatchObject({
        verdict: 'wake',
        summary: 'ready',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
test.skipIf(process.platform !== 'linux' || !Bun.which('bwrap'))(
  'real sandbox keeps state across ticks for a role that cannot see workspace',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'watch-bwrap-masked-'))
    try {
      const permissions = createPermissionService()
      permissions.replaceRoles(
        rolesConfigSchema.parse({ watcher: { match: ['slack:T0123'], permissions: ['watch.create'] } }),
      )
      const runner = createProbeRunner(
        dir,
        permissions,
        () => createHookBus(),
        createGithubTokenBridge(),
        new ProbeRegistry(),
      )
      const command = `if [ -f "$TYPECLAW_WATCH_STATE_DIR/seen" ]; then echo second; exit 10; fi
touch "$TYPECLAW_WATCH_STATE_DIR/seen" || exit 1`
      const masked: WatchRecord = {
        ...w,
        probe: { command },
        createdByRole: 'watcher',
        createdByOrigin: { kind: 'cron', jobId: 'job', jobKind: 'prompt', scheduledByRole: 'watcher' },
      }
      expect((await runner.run(masked, new AbortController().signal)).verdict).not.toBe('wake')
      expect(await runner.run(masked, new AbortController().signal)).toMatchObject({
        verdict: 'wake',
        summary: 'second',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
test('registered probe receives parsed parameters, last state and the repo-scoped credential resolver', async () => {
  const registry = new ProbeRegistry(),
    bridge = createGithubTokenBridge()
  bridge.registerResolver(async (repo) => ({ token: `fixture:${repo}` }))
  registry.register({
    kind: 'fixture',
    parseParams: (raw) => String(raw),
    describe: (p) => p,
    async run(ctx) {
      const credential = await ctx.resolveTokenForRepo(ctx.params)
      expect(credential).toMatchObject({ kind: 'token', token: 'fixture:org/repo' })
      return { verdict: 'done', state: [ctx.state, ctx.lastRunAt] }
    },
  })
  const runner = createProbeRunner(tmpdir(), createPermissionService(), () => createHookBus(), bridge, registry)
  expect(
    await runner.run(
      { ...w, probe: { bundled: 'fixture', target: 'org/repo' }, state: 'baseline', lastRunAt: 12 },
      new AbortController().signal,
    ),
  ).toEqual({ verdict: 'done', state: ['baseline', 12] })
})
test('a channel requester can keep probing after a promotion but cannot keep a revoked role', async () => {
  const permissions = createPermissionService()
  const registry = new ProbeRegistry()
  registry.register({
    kind: 'status',
    parseParams: () => null,
    describe: () => 'status',
    run: async () => ({ verdict: 'quiet', state: null }),
  })
  const runner = createProbeRunner(tmpdir(), permissions, () => createHookBus(), createGithubTokenBridge(), registry)
  const key = { adapter: 'slack-bot', workspace: 'workspace', chat: 'room', thread: null } as const
  const record: WatchRecord = {
    ...w,
    probe: { bundled: 'status', target: null },
    wakeTarget: { kind: 'channel', key, requester: { authorAdapter: key.adapter, authorId: 'speaker' } },
  }
  permissions.replaceRoles({
    trusted: { match: [{ kind: 'channel', platform: 'slack', workspace: 'workspace', author: 'speaker' }] },
  })
  expect((await runner.run(record, new AbortController().signal)).verdict).toBe('quiet')
  permissions.replaceRoles({})
  await expect(runner.run(record, new AbortController().signal)).rejects.toThrow('watch.create')
})

test('polls deny a process PAT to a member, allow an entitled owner, and retain channel repo scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watch-poll-pat-'))
  const saved = process.env.GH_TOKEN
  const token = 'ghp_' + 'fixture'
  process.env.GH_TOKEN = token
  const bridge = createGithubTokenBridge()
  const registry = new ProbeRegistry()
  const used: string[] = []
  registry.register({
    kind: 'fixture',
    parseParams: (raw) => String(raw),
    describe: (repo) => repo,
    async run(ctx) {
      const result = await ctx.resolveTokenForRepo(ctx.params)
      if (result.kind === 'unavailable') throw new Error(result.reason)
      used.push(result.token)
      return { verdict: 'quiet', state: null }
    },
  })
  const permissions = createPermissionService()
  const runner = createProbeRunner(dir, permissions, createHookBus, bridge, registry)
  const run = (createdByRole: string, repo: string) =>
    runner.run({ ...w, createdByRole, probe: { bundled: 'fixture', target: repo } }, new AbortController().signal)
  try {
    await expect(run('member', 'acme/widgets')).rejects.toThrow('No GitHub polling credential')
    expect(used).toEqual([])
    await expect(run('owner', 'acme/widgets')).resolves.toMatchObject({ verdict: 'quiet' })
    await writeFile(join(dir, '.env'), `GH_TOKEN=${token}\n`)
    await expect(run('member', 'acme/widgets')).resolves.toMatchObject({ verdict: 'quiet' })
    bridge.registerPatResolver(async (repo) => {
      if (repo !== 'acme/widgets') throw new Error('Repo not in configured allowlist')
      return { token: 'channel fixture' }
    })
    await expect(run('owner', 'acme/other')).rejects.toThrow('configured allowlist')
    await expect(run('member', 'acme/widgets')).rejects.toThrow('not entitled')
    await expect(run('owner', 'acme/widgets')).resolves.toMatchObject({ verdict: 'quiet' })
    expect(used).toEqual([token, token, 'channel fixture'])
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = saved
    await rm(dir, { recursive: true, force: true })
  }
})

test.skipIf(!Bun.which('bash'))('memory probes keep whole items under the default bash result cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watch-memory-'))
  try {
    // given: the real wrapper with the default result cap; only the sandbox
    // process boundary is replaced so this runs on dev machines too
    const hooks = createHookBus(),
      permissions = createPermissionService()
    const cap = await toolResultCap.plugin({
      name: 'tool-result-cap',
      version: undefined,
      config: toolResultCapConfigSchema.parse(undefined),
      agentDir: dir,
      logger: console,
      permissions,
      github: createGithubTokenBridge(),
      spawnSubagent: async () => {},
    } as never)
    hooks.registerAll('tool-result-cap', dir, console, cap.hooks!)
    const runner = createProbeRunner(dir, permissions, () => hooks, createGithubTokenBridge(), new ProbeRegistry(), {
      ensureAvailable: async () => {},
      resolveProcStrategy: async () => ({ strategy: 'proc-bind' }),
      resolveRuntime: async () => ({ env: {}, mounts: [] }),
      buildCommand: (command, options) => ({ ...buildSandboxedCommand(command, options), commandString: command }),
    })
    // Prints `count` lines of exactly `width` bytes, newline included.
    const items = async (count: number, width: number) => {
      const command = `for ((i=0;i<${count};i++)); do printf '%0${width - 1}d\\n' "$i"; done`
      const result = await runner.run({ ...w, mode: 'memory', probe: { command } }, new AbortController().signal)
      return result.items ?? []
    }

    // when / then: well over 10 KiB, cut mid-line
    const midLine = await items(200, 100)
    expect(midLine).toHaveLength(Math.floor(MEMORY_TAIL_BYTES / 100))
    expect(midLine.every((item) => /^\d{99}$/.test(item))).toBe(true)
    expect(midLine.at(-1)).toBe('199'.padStart(99, '0'))

    // when / then: cut exactly on a line boundary keeps every line in the window
    const aligned = await items(200, 64)
    expect(aligned).toHaveLength(MEMORY_TAIL_BYTES / 64)
    expect(aligned[0]).toBe(String(200 - MEMORY_TAIL_BYTES / 64).padStart(63, '0'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.skipIf(!Bun.which('bash'))(
  'memory probes parse the complete redacted frame even when redaction pushes it past the display cap',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'watch-memory-redact-'))
    try {
      const runnerWith = async (capConfig: unknown) => {
        const hooks = createHookBus(),
          permissions = createPermissionService()
        const pluginCtx = (name: string, config: unknown) =>
          ({
            name,
            version: undefined,
            config,
            agentDir: dir,
            logger: console,
            permissions,
            github: createGithubTokenBridge(),
            spawnSubagent: async () => {},
          }) as never
        // Production order: redaction rewrites the result before the cap sees it.
        const redaction = await secretRedaction.plugin(pluginCtx('secret-redaction', undefined))
        hooks.registerAll('secret-redaction', dir, console, redaction.hooks!)
        const cap = await toolResultCap.plugin(pluginCtx('tool-result-cap', toolResultCapConfigSchema.parse(capConfig)))
        hooks.registerAll('tool-result-cap', dir, console, cap.hooks!)
        return createProbeRunner(dir, permissions, () => hooks, createGithubTokenBridge(), new ProbeRegistry(), {
          ensureAvailable: async () => {},
          resolveProcStrategy: async () => ({ strategy: 'proc-bind' }),
          resolveRuntime: async () => ({ env: {}, mounts: [] }),
          buildCommand: (command, options) => ({ ...buildSandboxedCommand(command, options), commandString: command }),
        })
      }
      // Every 64-byte line carries an access key ID, which redaction replaces
      // with a longer placeholder; stderr is filled too.
      const command = `for ((i=0;i<300;i++)); do printf 'item %04d AKIAIOSFODNN7EXAMPLE %032d\\n' "$i" 0; done; for ((i=0;i<40;i++)); do echo AKIAIOSFODNN7EXAMPLE >&2; done`
      const memory = { ...w, mode: 'memory' as const, probe: { command } }

      // when / then: the default cap spills the display copy, yet every whole item is parsed
      const items = (await (await runnerWith(undefined)).run(memory, new AbortController().signal)).items ?? []
      expect(items).toHaveLength(MEMORY_TAIL_BYTES / 64)
      expect(items.at(-1)).toStartWith('item 0299 ')
      expect(items.every((item) => /^item \d{4} /.test(item))).toBe(true)

      // when / then: a cap lower than the frame fails the run rather than dropping records
      await expect(
        (await runnerWith({ textMaxBytes: 8192 })).run(memory, new AbortController().signal),
      ).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)

test('a frame cut before its exit status and final newline is incomplete, never a success', () => {
  const m = 'MARK'
  const full = `${m}\nitem\n${m}\nwarn\n${m}\n7\n`
  expect(parseProbeFrame(full, m)).toEqual({ stdout: '\nitem\n', stderr: '\nwarn\n', code: 7 })
  // Clipped right after the third marker, inside the status, or before the final newline.
  for (const cut of [
    `${m}\nitem\n${m}\nwarn\n${m}`,
    `${m}\nitem\n${m}\nwarn\n${m}\n`,
    `${m}\nitem\n${m}\nwarn\n${m}\n7`,
  ])
    expect(() => parseProbeFrame(cut, m)).toThrow('Incomplete probe result')
})
