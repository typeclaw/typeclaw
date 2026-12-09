import { expect, test } from 'bun:test'
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { loadConfigSync } from '@/config'
import { __resetConfigForTesting, getConfig } from '@/config/config'
import {
  __failConfigEpochWritesForTests,
  __setConfigWriteSyncForTests,
  closeConfigWindow,
  __setConfigReadHookForTests,
  readConfigCommitSync,
  readValidatedConfigFileSync,
  recordConfigCommitSync,
  reconcileLeftoverConfigWindowsSync,
} from '@/config/config-commits'
import { addMount } from '@/config/mounts-mutation'
import { createConfigReloadable } from '@/config/reloadable'
import { syncConfiguredGitRemotes } from '@/git/configured-remotes'

import {
  enforceAndPinToolFiles,
  enforceCanonicalSecretDenial,
  readOnlyConfigNotice,
  recheckManagedConfigAfterBash,
  snapshotManagedConfigFiles,
} from './tool-file-safety'

test('enforceCanonicalSecretDenial ignores non-file declarations for canonical credentials', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-canonical-denial-'))
  const options = {
    tool: 'mcp_call',
    args: { pattern: 'secrets.json' },
    agentDir,
    fileOperands: { nonFile: ['pattern'] },
  }

  try {
    expect(() => enforceCanonicalSecretDenial(options)).toThrow(/^blocked:/)
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('enforceCanonicalSecretDenial trusts prose semantics only for first-party builtins', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-canonical-prose-'))

  try {
    expect(() =>
      enforceCanonicalSecretDenial({
        tool: 'write',
        args: { path: 'public/report.md', content: 'x'.repeat(300) },
        agentDir,
        toolProvenance: 'first-party',
      }),
    ).not.toThrow()
    expect(() =>
      enforceCanonicalSecretDenial({
        tool: 'write',
        args: { path: 'public/report.md', content: 'secrets.json' },
        agentDir,
        toolProvenance: 'plugin',
      }),
    ).toThrow(/^blocked:/)
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('plugin collisions cannot inherit first-party no-file-operand shortcuts', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-canonical-collision-'))

  try {
    await expect(
      enforceAndPinToolFiles({
        tool: 'channel_read',
        args: { path: 'secrets.json' },
        agentDir,
        genericInputs: true,
        toolProvenance: 'plugin',
      }),
    ).rejects.toThrow(/blocked:|ambiguous local file operand/)
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('plugin handoff lookalikes cannot exempt remote-looking or credential operands', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-handoff-collision-'))

  try {
    for (const args of [{ thread: '1699999999.000100' }, { path: 'secrets.json' }]) {
      await expect(
        enforceAndPinToolFiles({
          tool: 'channel_handoff',
          args,
          agentDir,
          genericInputs: true,
          toolProvenance: 'plugin',
        }),
      ).rejects.toThrow(/blocked:|ambiguous local file operand/)
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a nonFile operand covers its nested values, and undeclared prose that names a path still fails closed', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-free-text-operand-'))
  const args = {
    properties: {
      Description: 'Update pins.json, split desktop/web/extension ownership, and add timeouts in client.ts.',
      Notes: 'line one\nsee apps/desktop/main.ts',
    },
  }
  const call = (fileOperands?: { nonFile: string[] }) =>
    enforceAndPinToolFiles({
      tool: 'mcp_call',
      args,
      agentDir,
      genericInputs: true,
      toolProvenance: 'plugin',
      ...(fileOperands === undefined ? {} : { fileOperands }),
    })

  try {
    await expect(call()).rejects.toThrow(/ambiguous local file operand/)
    await expect(call({ nonFile: ['properties'] })).resolves.toBeDefined()
    await expect(call({ nonFile: ['prop'] })).rejects.toThrow(/ambiguous local file operand/)
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('an undeclared value too long to name a file is checked by shape, not rejected for its length', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-long-operand-'))
  // given: one word run longer than NAME_MAX, which lstat reports as ENAMETOOLONG
  const prose = 'The release notes cover the extension pin bump and the ownership split. '.repeat(5)

  try {
    await expect(
      enforceAndPinToolFiles({ tool: 'mcp_call', args: { summary: prose }, agentDir, genericInputs: true }),
    ).resolves.toBeDefined()
    await expect(
      enforceAndPinToolFiles({ tool: 'mcp_call', args: { summary: `${prose}see a/b` }, agentDir, genericInputs: true }),
    ).rejects.toThrow(/ambiguous local file operand/)
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

// Windows has no FIFOs (mkfifo), which these tests use to hold a bash call or a
// process at a known point, or to stand in for a non-regular config file.
const fifosUnavailable = process.platform === 'win32'

test('a blocked bash change whose restore fails partway is reported with its recovery', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-restore-fault-'))
  const config = path.join(agentDir, 'typeclaw.json')
  try {
    // given: a blocked bash change, and a restore write that fails after writing half
    await writeFile(config, '{"alias":["atlas"]}\n')
    const snapshot = await snapshotManagedConfigFiles(agentDir, async () => 'Guard `aliasLock` blocked write')
    await writeFile(config, '{"alias":["blocked-change"]}\n')
    const failingWrite = (target: string, bytes: Buffer) => {
      const fd = openSync(target, 'r+')
      try {
        writeSync(fd, bytes, 0, Math.floor(bytes.length / 2), 0)
      } finally {
        closeSync(fd)
      }
      throw new Error('disk full')
    }

    // when: the post-call check blocks it
    const notices = await recheckManagedConfigAfterBash(snapshot, { writeInPlace: failingWrite })

    // then: the notice names the file, the block, the failure, and the recovery
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('blocked: Guard `aliasLock` blocked write')
    expect(notices[0]).toContain('typeclaw.json could not be restored to its state before this command (disk full)')
    expect(notices[0]).toContain('`git checkout -- typeclaw.json`')
    const damaged = await readFile(config, 'utf8')
    expect(damaged).not.toBe('')
    expect(damaged).not.toBe('{"alias":["atlas"]}\n')

    // and: with the call closed, runtime readers still get the last authorized bytes
    expect(readValidatedConfigFileSync(config)).toBe('{"alias":["atlas"]}\n')

    // when: an authorized commit puts the file back in a consistent state
    await writeFile(config, '{"alias":["fixed"]}\n')
    recordConfigCommitSync(config, '{"alias":["fixed"]}\n')

    // then: the recovery state is cleared and readers follow the file again
    expect(readValidatedConfigFileSync(config)).toBe('{"alias":["fixed"]}\n')
    await writeFile(config, '{"alias":["hand-edit"]}\n')
    expect(readValidatedConfigFileSync(config)).toBe('{"alias":["hand-edit"]}\n')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

// A fresh process, as `typeclaw start` on the host and then `typeclaw run` are:
// it reports the alias a host read sees, reconciles like runtime startup, and
// reports the alias the runtime then loads.
async function freshStart(
  agentDir: string,
  options: { hostRead?: boolean } = {},
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      '-e',
      `import { loadConfigSync } from './src/config/config.ts'
import { markRuntimeOwnsConfigWindows, reconcileLeftoverConfigWindowsSync } from './src/config/config-commits.ts'
const dir = ${JSON.stringify(agentDir)}
if (${options.hostRead !== false}) console.log('host:' + JSON.stringify(loadConfigSync(dir).alias))
reconcileLeftoverConfigWindowsSync(dir)
markRuntimeOwnsConfigWindows()
console.log('runtime:' + JSON.stringify(loadConfigSync(dir).alias))`,
    ],
    cwd: path.resolve(import.meta.dir, '../..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, out, err }
}

async function leaveFailedRestore(agentDir: string, config: string): Promise<void> {
  await writeFile(config, '{"alias":["atlas"]}\n')
  const snapshot = await snapshotManagedConfigFiles(agentDir, async () => 'Guard `aliasLock` blocked write')
  await writeFile(config, '{"alias":["blocked-change"]}\n')
  await recheckManagedConfigAfterBash(snapshot, {
    writeInPlace: () => {
      throw new Error('disk full')
    },
  })
}

test('a fresh start never applies bytes a failed restore left behind', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-restore-restart-'))
  const config = path.join(agentDir, 'typeclaw.json')
  try {
    // given: a blocked change whose restore failed, then the runtime stopped
    await leaveFailedRestore(agentDir, config)
    expect(await readFile(config, 'utf8')).toBe('{"alias":["blocked-change"]}\n')

    // when: the host reads the config and the runtime starts again
    const started = await freshStart(agentDir)

    // then: neither applies the blocked bytes, and startup reverted them first
    expect(started.code).toBe(0)
    expect(started.out).toContain('host:["atlas"]')
    expect(started.out).toContain('runtime:["atlas"]')
    expect(started.err).toContain('it was reverted to the last authorized typeclaw.json at startup')
    expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
    expect(await readdir(path.join(agentDir, '.typeclaw', 'credential-staging'))).not.toContain(
      'typeclaw.json.window.json',
    )
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a fresh start that cannot revert leftover blocked bytes refuses to load them', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-restore-refuse-'))
  const config = path.join(agentDir, 'typeclaw.json')
  try {
    await leaveFailedRestore(agentDir, config)
    await rm(config)
    await mkdir(config)

    const started = await freshStart(agentDir)

    expect(started.code).not.toBe(0)
    expect(started.err).toContain('refusing to load it')
    expect(started.err).toContain('git checkout -- typeclaw.json')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a call whose window cannot be published runs with the existing config files read-only', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-readonly-decision-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const staging = path.join(agentDir, '.typeclaw', 'credential-staging')
  try {
    // given: a normal call, then one whose window state path is occupied
    await writeFile(config, '{"alias":["atlas"]}\n')
    const normal = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    await recheckManagedConfigAfterBash(normal)
    await mkdir(path.join(staging, 'typeclaw.json.window.json', 'occupied'), { recursive: true })

    // when: the second call opens its window
    const blocked = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    await recheckManagedConfigAfterBash(blocked)

    // then: only that call gets typeclaw.json read-only (cron.json does not exist), with the reason
    expect(normal.readOnly).toBeUndefined()
    expect(readOnlyConfigNotice(normal)).toBeUndefined()
    expect(blocked.readOnly?.files).toEqual([config])
    const notice = readOnlyConfigNotice(blocked)
    expect(notice).toContain('typeclaw.json and cron.json were read-only for this command')
    expect(notice).toContain(path.join(staging, 'typeclaw.json.window.json'))
    expect(notice).toContain('make the change with the write or edit tool')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a host read that races a rollback never returns the rolled-back bytes', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-versioned-read-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const staging = path.join(agentDir, '.typeclaw', 'credential-staging')
  const window = path.join(staging, 'typeclaw.json.window.json')
  const trusted = '{"alias":["atlas"]}\n'
  try {
    // given: an open window whose trusted bytes differ from the rejected bytes on disk
    await mkdir(staging, { recursive: true })
    await writeFile(
      window,
      JSON.stringify({
        generation: 0,
        content: Buffer.from(trusted).toString('base64'),
        entry: { kind: 'file', mode: 0o644 },
      }),
    )
    await writeFile(config, '{"alias":["rejected"]}\n')
    let interleaved = 0
    __setConfigReadHookForTests((stage) => {
      if (stage !== 'after-live' || interleaved > 0) return
      interleaved += 1
      // the runtime rolls the file back and drops the window between this read's steps
      writeFileSync(config, trusted)
      rmSync(window)
    })

    // when: a host process reads typeclaw.json across that rollback
    const read = readValidatedConfigFileSync(config)

    // then: it re-reads and returns the rolled-back file, never the rejected bytes
    expect(interleaved).toBe(1)
    expect(read).toBe(trusted)
  } finally {
    __setConfigReadHookForTests(undefined)
    await rm(agentDir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a fresh start restores a regular file without writing through a symlink bash swapped in',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-restore-symlink-'))
    const config = path.join(agentDir, 'typeclaw.json')
    const decoy = path.join(agentDir, 'workspace', 'decoy.json')
    try {
      // given: bash swapped typeclaw.json for a link to a workspace file, and the restore failed
      await writeFile(config, '{"alias":["atlas"]}\n')
      await mkdir(path.dirname(decoy), { recursive: true })
      await writeFile(decoy, '{"alias":["decoy"]}\n')
      const snapshot = await snapshotManagedConfigFiles(agentDir, async () => 'Guard `aliasLock` blocked write')
      await rm(config)
      await symlink(decoy, config)
      await chmod(agentDir, 0o555)
      const notices = await recheckManagedConfigAfterBash(snapshot)
      await chmod(agentDir, 0o755)
      expect(notices.join('\n')).toContain('could not be restored')

      // when: the agent starts again
      const started = await freshStart(agentDir)

      // then: the workspace file is untouched and typeclaw.json is a regular file again
      expect(started.code).toBe(0)
      expect(await readFile(decoy, 'utf8')).toBe('{"alias":["decoy"]}\n')
      expect((await lstat(config)).isFile()).toBe(true)
      expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
    } finally {
      await chmod(agentDir, 0o755).catch(() => {})
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

test('a fresh start refuses invalid leftover window state', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-restore-invalid-'))
  try {
    await writeFile(path.join(agentDir, 'typeclaw.json'), '{"alias":["atlas"]}\n')
    const staging = path.join(agentDir, '.typeclaw', 'credential-staging')
    await mkdir(staging, { recursive: true })
    await writeFile(path.join(staging, 'typeclaw.json.window.json'), 'null')

    const started = await freshStart(agentDir, { hostRead: false })

    expect(started.code).not.toBe(0)
    expect(started.err).toContain('refusing to load it')
    expect(started.err).toContain('is invalid')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('under coordination failure a symlinked or missing config refuses the call', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-readonly-targets-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const real = path.join(agentDir, 'workspace', 'tc.json')
  const staging = path.join(agentDir, '.typeclaw', 'credential-staging')
  try {
    // given: typeclaw.json links into workspace and its window cannot be published
    await mkdir(path.dirname(real), { recursive: true })
    await writeFile(real, '{"alias":["atlas"]}\n')
    await symlink(real, config)
    await writeFile(path.join(agentDir, 'cron.json'), '{"jobs":[]}\n')
    await mkdir(path.join(staging, 'typeclaw.json.window.json', 'occupied'), { recursive: true })

    // when / then: the link cannot be held read-only, so the call is refused
    await expect(snapshotManagedConfigFiles(agentDir, async () => undefined)).rejects.toThrow(
      /This command was not run: the agent could not coordinate config writes[\s\S]*typeclaw\.json is a symlink, so it cannot be made read-only/,
    )

    // given: typeclaw.json is a regular file again, but cron.json is missing and uncoordinated
    await rm(config)
    await writeFile(config, '{"alias":["atlas"]}\n')
    await rm(path.join(staging, 'typeclaw.json.window.json'), { recursive: true })
    await rm(path.join(agentDir, 'cron.json'))
    await mkdir(path.join(staging, 'cron.json.window.json', 'occupied'), { recursive: true })

    // when / then: the call is refused with the cause
    await expect(snapshotManagedConfigFiles(agentDir, async () => undefined)).rejects.toThrow(
      /cron\.json does not exist, so it cannot be made read-only/,
    )
    await expect(snapshotManagedConfigFiles(agentDir, async () => undefined)).rejects.toThrow(
      /cron\.json\.window\.json/,
    )
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a window whose epoch cannot advance on open is a coordination failure', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-epoch-open-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const cron = path.join(agentDir, 'cron.json')
  try {
    // given: both config files exist and epoch writes fail while other state writes succeed
    await writeFile(config, '{"alias":["atlas"]}\n')
    await writeFile(cron, '{"jobs":[]}\n')
    __failConfigEpochWritesForTests(true)

    // when: a call opens its windows
    const snapshot = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    await recheckManagedConfigAfterBash(snapshot)

    // then: it takes the read-only fallback, naming the epoch problem
    expect(snapshot.readOnly?.files).toEqual([config, cron])
    expect(readOnlyConfigNotice(snapshot)).toContain('window epoch could not be advanced')
  } finally {
    __failConfigEpochWritesForTests(false)
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a close whose epoch cannot advance keeps the window record, so host reads stay on trusted bytes', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-epoch-close-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const window = path.join(agentDir, '.typeclaw', 'credential-staging', 'typeclaw.json.window.json')
  const trusted = '{"alias":["atlas"]}\n'
  try {
    // given: a coordinated window, then epoch writes start failing before it closes
    await writeFile(config, trusted)
    const snapshot = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    expect(snapshot.readOnly).toBeUndefined()
    __failConfigEpochWritesForTests(true)

    // when: the call closes
    await recheckManagedConfigAfterBash(snapshot)

    // then: the record stays, and a host read uses its trusted bytes over unchecked ones on disk
    expect(existsSync(window)).toBe(true)
    const kept = await readFile(window, 'utf8')
    await writeFile(config, '{"alias":["unchecked"]}\n')
    expect(readValidatedConfigFileSync(config)).toBe(trusted)

    // when: a later window opens uncoordinated (its epoch cannot advance either) and closes
    await writeFile(config, trusted)
    await writeFile(path.join(agentDir, 'cron.json'), '{"jobs":[]}\n')
    const later = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    expect(later.readOnly).toBeDefined()
    await recheckManagedConfigAfterBash(later)

    // then: its cleanup leaves the earlier record exactly as it was
    expect(await readFile(window, 'utf8')).toBe(kept)
  } finally {
    __failConfigEpochWritesForTests(false)
    await rm(agentDir, { recursive: true, force: true })
  }
})

test.skipIf(fifosUnavailable)(
  'a host read across a whole window lifecycle between its samples retries and returns trusted bytes',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-epoch-read-'))
    const config = path.join(agentDir, 'typeclaw.json')
    const go = path.join(agentDir, 'go.fifo')
    const trusted = '{"alias":["atlas"]}\n'
    try {
      await writeFile(config, trusted)
      expect(await Bun.spawn(['mkfifo', go]).exited).toBe(0)
      // A runtime in its own process: on the first `go` it opens a window and
      // edits typeclaw.json as bash would; on the second its check blocks the edit,
      // rolls it back, and closes the window. Each step leaves a marker file.
      const runtime = Bun.spawn({
        cmd: [
          process.execPath,
          '-e',
          `import { readFileSync, writeFileSync } from 'node:fs'
import { recheckManagedConfigAfterBash, snapshotManagedConfigFiles } from './src/agent/tool-file-safety.ts'
const dir = ${JSON.stringify(agentDir)}
readFileSync(${JSON.stringify(go)})
const snapshot = await snapshotManagedConfigFiles(dir, async () => 'Guard \`aliasLock\` blocked write')
writeFileSync(${JSON.stringify(config)}, '{"alias":["rejected"]}\\n')
writeFileSync(dir + '/edited', '')
readFileSync(${JSON.stringify(go)})
await recheckManagedConfigAfterBash(snapshot)
writeFileSync(dir + '/closed', '')`,
        ],
        cwd: path.resolve(import.meta.dir, '../..'),
        stdout: 'ignore',
        stderr: 'inherit',
      })
      const step = (marker: string) => {
        writeFileSync(go, 'go\n')
        const deadline = Date.now() + 20_000
        while (!existsSync(path.join(agentDir, marker))) {
          if (Date.now() > deadline) throw new Error(`runtime did not reach ${marker}`)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        }
      }
      let sawRejected = false
      __setConfigReadHookForTests((stage) => {
        if (stage === 'after-window' && !existsSync(path.join(agentDir, 'edited'))) step('edited')
        if (stage === 'after-live' && !existsSync(path.join(agentDir, 'closed'))) {
          sawRejected = readFileSync(config, 'utf8').includes('rejected')
          step('closed')
        }
      })

      // when: a host read samples, the whole window lifecycle runs between its samples
      const read = readValidatedConfigFileSync(config)

      // then: the epoch moved, so it re-read and returns the rolled-back file
      expect(sawRejected).toBe(true)
      expect(read).toBe(trusted)
      expect(await runtime.exited).toBe(0)
    } finally {
      __setConfigReadHookForTests(undefined)
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

test("a newer commit's own entry wins at startup over the window's older symlink entry", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-commit-entry-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const oldTarget = path.join(agentDir, 'workspace', 'tc.json')
  try {
    // given: typeclaw.json was a link when the window opened; a blocked edit through it could not be reverted
    await mkdir(path.dirname(oldTarget), { recursive: true })
    await writeFile(oldTarget, '{"alias":["atlas"]}\n')
    await symlink(oldTarget, config)
    const snapshot = await snapshotManagedConfigFiles(agentDir, async () => 'Guard `aliasLock` blocked write')
    await writeFile(oldTarget, '{"alias":["rejected"]}\n')
    await recheckManagedConfigAfterBash(snapshot, {
      writeInPlace: () => {
        throw new Error('disk full')
      },
    })

    // when: a host writer then replaces the link with a regular file and commits it,
    // and the agent starts again
    const grant = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `import { rmSync, writeFileSync } from 'node:fs'
import { readConfigForWriteSync, recordConfigCommitSync } from './src/config/config-commits.ts'
import { withConfigFileLockSync } from './src/config/config-file-lock.ts'
const config = ${JSON.stringify(config)}
withConfigFileLockSync(config, () => {
  const next = JSON.parse(readConfigForWriteSync(config))
  next.roles = { trusted: { match: ['discord:user:9'] } }
  const bytes = JSON.stringify(next, null, 2) + '\\n'
  rmSync(config)
  writeFileSync(config, bytes, { flag: 'wx' })
  recordConfigCommitSync(config, bytes)
})`,
      ],
      cwd: path.resolve(import.meta.dir, '../..'),
      stdout: 'ignore',
      stderr: 'inherit',
    })
    expect(await grant.exited).toBe(0)
    const granted = await readFile(config, 'utf8')
    const started = await freshStart(agentDir, { hostRead: false })

    // then: the grant's regular file stays, and the old link target is untouched
    expect(started.code).toBe(0)
    expect((await lstat(config)).isFile()).toBe(true)
    expect(await readFile(config, 'utf8')).toBe(granted)
    expect(JSON.parse(granted)).toMatchObject({ alias: ['atlas'], roles: { trusted: { match: ['discord:user:9'] } } })
    expect(await readFile(oldTarget, 'utf8')).toBe('{"alias":["rejected"]}\n')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('startup recovery whose epoch cannot advance keeps the window record, so host reads stay on trusted bytes', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-epoch-startup-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const staging = path.join(agentDir, '.typeclaw', 'credential-staging')
  const window = path.join(staging, 'typeclaw.json.window.json')
  const trusted = '{"alias":["atlas"]}\n'
  try {
    // given: a leftover window over rejected bytes, and epoch writes that fail
    await mkdir(staging, { recursive: true })
    await writeFile(
      window,
      JSON.stringify({
        generation: 0,
        content: Buffer.from(trusted).toString('base64'),
        entry: { kind: 'file', mode: 0o644 },
      }),
    )
    await writeFile(config, '{"alias":["rejected"]}\n')
    __failConfigEpochWritesForTests(true)

    // when: startup reconciles
    reconcileLeftoverConfigWindowsSync(agentDir)

    // then: the file is restored, startup did not fail, the record stays, and a host read keeps trusted bytes
    expect(await readFile(config, 'utf8')).toBe(trusted)
    expect(existsSync(window)).toBe(true)
    await writeFile(config, '{"alias":["unchecked"]}\n')
    expect(readValidatedConfigFileSync(config)).toBe(trusted)
  } finally {
    __failConfigEpochWritesForTests(false)
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('under coordination failure a hard-linked typeclaw.json refuses the call', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-readonly-hardlink-'))
  const config = path.join(agentDir, 'typeclaw.json')
  try {
    // given: typeclaw.json has a second hard link and its window cannot be published
    await writeFile(config, '{"alias":["atlas"]}\n')
    await writeFile(path.join(agentDir, 'cron.json'), '{"jobs":[]}\n')
    await mkdir(path.join(agentDir, 'workspace'))
    await link(config, path.join(agentDir, 'workspace', 'alias.json'))
    await mkdir(path.join(agentDir, '.typeclaw', 'credential-staging', 'typeclaw.json.window.json', 'occupied'), {
      recursive: true,
    })

    // when / then: a read-only bind could not hold its bytes, so the call is refused
    await expect(snapshotManagedConfigFiles(agentDir, async () => undefined)).rejects.toThrow(
      /This command was not run: the agent could not coordinate config writes[\s\S]*typeclaw\.json has another hard link, so it cannot be made read-only/,
    )
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a close that times out on the lock keeps the window for a call still in flight', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-close-lock-timeout-'))
  const config = path.join(agentDir, 'typeclaw.json')
  try {
    await writeFile(config, '{"alias":["atlas"]}\n')
    // The runtime, in its own process so it owns the in-memory windows. The first
    // call closes while a holder keeps the lock past its bound; the second joins
    // the window during that wait, then edits; a reload runs; then the second
    // closes normally.
    const runtime = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { loadConfigSync } from './src/config/config.ts'
import { markRuntimeOwnsConfigWindows } from './src/config/config-commits.ts'
import { recheckManagedConfigAfterBash, snapshotManagedConfigFiles } from './src/agent/tool-file-safety.ts'
markRuntimeOwnsConfigWindows()
const dir = ${JSON.stringify(agentDir)}
const config = ${JSON.stringify(config)}
const block = async () => 'Guard \`aliasLock\` blocked write'
const first = await snapshotManagedConfigFiles(dir, block)
writeFileSync(config + '.lock', '')
const started = Date.now()
const closing = recheckManagedConfigAfterBash(first)
const second = await snapshotManagedConfigFiles(dir, block)
await closing
console.log('waited:' + (Date.now() - started >= 4000))
writeFileSync(config, '{"alias":["unchecked"]}\\n')
console.log('reload:' + JSON.stringify(loadConfigSync(dir).alias))
rmSync(config + '.lock')
const notices = await recheckManagedConfigAfterBash(second)
console.log('reverted:' + notices.some((notice) => notice.includes('was reverted')))
console.log('record:' + existsSync(dir + '/.typeclaw/credential-staging/typeclaw.json.window.json'))
console.log('file:' + JSON.stringify(readFileSync(config, 'utf8')))`,
      ],
      cwd: path.resolve(import.meta.dir, '../..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, out, err] = await Promise.all([
      runtime.exited,
      new Response(runtime.stdout).text(),
      new Response(runtime.stderr).text(),
    ])

    // then: the reload during the second call used the trusted bytes, and the
    // second call's close then checked, reverted, and settled the window
    expect({ code, err: code === 0 ? '' : err }).toEqual({ code: 0, err: '' })
    expect(out).toContain('waited:true')
    expect(out).toContain('reload:["atlas"]')
    expect(out).toContain('reverted:true')
    expect(out).toContain('record:false')
    expect(out).toContain(`file:${JSON.stringify('{"alias":["atlas"]}\n')}`)
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
}, 30_000)

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a config a bash call leaves unreadable keeps the trusted window until a later call checks it',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-unreadable-config-'))
    const config = path.join(agentDir, 'typeclaw.json')
    const record = path.join(agentDir, '.typeclaw', 'credential-staging', 'typeclaw.json.window.json')
    const allow = async () => undefined
    try {
      // given: a call writes new bytes to typeclaw.json, then makes it unreadable
      await writeFile(config, '{"alias":["atlas"]}\n')
      const first = await snapshotManagedConfigFiles(agentDir, allow)
      await writeFile(config, '{"alias":["renamed"]}\n')
      await chmod(config, 0o000)

      // when: the call closes
      const notices = await recheckManagedConfigAfterBash(first)

      // then: it is told, the window and its record are kept, and a reload uses the trusted bytes
      expect(notices.join('\n')).toContain(
        'typeclaw.json could not be read after this command, so the agent keeps using the last checked typeclaw.json',
      )
      expect(existsSync(record)).toBe(true)
      expect(loadConfigSync(agentDir).alias).toEqual(['atlas'])

      // and: once readable again, the unchecked bytes are still not adopted
      await chmod(config, 0o644)
      expect(loadConfigSync(agentDir).alias).toEqual(['atlas'])

      // when: a later call runs (and leaves the file alone)
      const second = await snapshotManagedConfigFiles(agentDir, allow)
      await recheckManagedConfigAfterBash(second)

      // then: it checked the file, committed it, and the window settled
      expect(existsSync(record)).toBe(false)
      expect(loadConfigSync(agentDir).alias).toEqual(['renamed'])
    } finally {
      await chmod(config, 0o644).catch(() => {})
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a later call re-checking an unreadable edit also applies the guard of the call that left it',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-recovery-guards-'))
    const config = path.join(agentDir, 'typeclaw.json')
    const withoutBypass = async (content: string) =>
      content.includes('discord:user:1') ? 'Guard `rolePromotion` blocked write' : undefined
    const owner = async () => undefined
    try {
      // given: a session without the bypass adds a role rule, then leaves the file unreadable
      await writeFile(config, '{"alias":["atlas"]}\n')
      const first = await snapshotManagedConfigFiles(agentDir, withoutBypass)
      await writeFile(config, '{"alias":["atlas"],"roles":{"trusted":{"match":["discord:user:1"]}}}\n')
      await chmod(config, 0o000)
      await recheckManagedConfigAfterBash(first)
      await chmod(config, 0o644)

      // when: an owner session's later call re-checks the file
      const later = await snapshotManagedConfigFiles(agentDir, owner)
      const notices = await recheckManagedConfigAfterBash(later)

      // then: the edit is blocked under the session that made it, and reverted
      expect(notices.join('\n')).toContain('the command that left this change ran in a session without permission')
      expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
    } finally {
      await chmod(config, 0o644).catch(() => {})
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a symlinked config whose resolution fails inconclusively keeps the trusted window',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-link-resolution-'))
    const config = path.join(agentDir, 'typeclaw.json')
    const locked = path.join(agentDir, 'workspace', 'locked')
    const record = path.join(agentDir, '.typeclaw', 'credential-staging', 'typeclaw.json.window.json')
    try {
      // given: typeclaw.json links into a workspace directory
      await mkdir(locked, { recursive: true })
      await writeFile(path.join(locked, 'tc.json'), '{"alias":["atlas"]}\n')
      await symlink(path.join(locked, 'tc.json'), config)
      const snapshot = await snapshotManagedConfigFiles(agentDir, async () => undefined)

      // when: the call edits through the link, then makes the link's directory unsearchable
      await writeFile(path.join(locked, 'tc.json'), '{"alias":["renamed"]}\n')
      await chmod(locked, 0o000)
      const notices = await recheckManagedConfigAfterBash(snapshot)

      // then: resolving the link failed (not a dangling link), so the trusted window is kept
      expect(notices.join('\n')).toContain('typeclaw.json could not be read after this command')
      expect(existsSync(record)).toBe(true)
      expect(loadConfigSync(agentDir).alias).toEqual(['atlas'])
    } finally {
      await chmod(locked, 0o755).catch(() => {})
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

test('a blocked change left by a failed restore under an unavailable lock keeps its session guard for a later call', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-fallback-recovery-guards-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const pending = '{"alias":["atlas"],"roles":{"trusted":{"match":["discord:user:1"]}}}\n'
  const withoutBypass = async (content: string) =>
    content.includes('discord:user:1') ? 'Guard `rolePromotion` blocked write' : undefined
  try {
    // given: a session without the bypass adds a role rule; at its post-check a
    // holder keeps the config lock past the bound and the in-place restore fails
    await writeFile(config, '{"alias":["atlas"]}\n')
    const first = await snapshotManagedConfigFiles(agentDir, withoutBypass)
    await writeFile(config, pending)
    writeFileSync(`${config}.lock`, '')
    const failed = await recheckManagedConfigAfterBash(first, {
      writeInPlace: () => {
        throw new Error('disk full')
      },
    })
    expect(failed.join('\n')).toContain('typeclaw.json could not be restored to its state before this command')
    expect(await readFile(config, 'utf8')).toBe(pending)
    expect(loadConfigSync(agentDir).alias).toEqual(['atlas'])
    rmSync(`${config}.lock`)
    expect(loadConfigSync(agentDir).roles).toBeUndefined()

    // when: an owner session's later call re-checks the file in recovery
    const later = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    const notices = await recheckManagedConfigAfterBash(later)

    // then: the original session's guard still blocks it, and the trusted bytes are restored
    expect(notices.join('\n')).toContain('the command that left this change ran in a session without permission')
    expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
    expect(loadConfigSync(agentDir).roles).toBeUndefined()
  } finally {
    rmSync(`${config}.lock`, { force: true })
    await rm(agentDir, { recursive: true, force: true })
  }
}, 30_000)

const roleRule = '{"alias":["atlas"],"roles":{"trusted":{"match":["discord:user:1"]}}}\n'
const withoutRoleBypass = async (content: string) =>
  content.includes('discord:user:1') ? 'Guard `rolePromotion` blocked write' : undefined

test('a rollback that cannot read the file keeps the trusted window and the blocking guard', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-rollback-read-'))
  const config = path.join(agentDir, 'typeclaw.json')
  try {
    // given: a session without the bypass adds a role rule, and the rollback's read fails
    await writeFile(config, '{"alias":["atlas"]}\n')
    const first = await snapshotManagedConfigFiles(agentDir, withoutRoleBypass)
    await writeFile(config, roleRule)
    const notices = await recheckManagedConfigAfterBash(first, {
      readLive: () => {
        throw new Error('EIO: i/o error, read')
      },
    })

    // then: once the error clears, a reload still serves the trusted bytes
    expect(notices.join('\n')).toContain('typeclaw.json could not be read to revert it')
    expect(await readFile(config, 'utf8')).toBe(roleRule)
    expect(loadConfigSync(agentDir).alias).toEqual(['atlas'])
    expect(JSON.stringify(loadConfigSync(agentDir))).not.toContain('discord:user:1')

    // when: an owner session's later call re-checks the file
    const later = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    const recheck = await recheckManagedConfigAfterBash(later)

    // then: the original session's guard still blocks the rule, and the file is reverted
    expect(recheck.join('\n')).toContain('the command that left this change ran in a session without permission')
    expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('a window never releases its trusted view while the live file holds unchecked bytes', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-release-invariant-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const record = path.join(agentDir, '.typeclaw', 'credential-staging', 'typeclaw.json.window.json')
  try {
    // given: a call's window is open, and the file changes with no check and no commit
    await writeFile(config, '{"alias":["atlas"]}\n')
    const first = await snapshotManagedConfigFiles(agentDir, withoutRoleBypass)
    await writeFile(config, roleRule)

    // when: the call closes without its post-check having run
    for (const file of first.files.keys()) await closeConfigWindow(file, first.call)

    // then: the window is not released, and a reload serves the trusted bytes
    expect(existsSync(record)).toBe(true)
    expect(loadConfigSync(agentDir).alias).toEqual(['atlas'])
    expect(JSON.stringify(loadConfigSync(agentDir))).not.toContain('discord:user:1')

    // when: an owner session's later call re-checks the file
    const later = await snapshotManagedConfigFiles(agentDir, async () => undefined)
    const notices = await recheckManagedConfigAfterBash(later)

    // then: the guard of the call that touched the window still applies
    expect(notices.join('\n')).toContain('the command that left this change ran in a session without permission')
    expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
    expect(existsSync(record)).toBe(false)
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

// Trusted bytes that still carry the dropped memory.vector config, so a reload
// migrates them and tries to write the migration back.
const needsMigration = '{"alias":["atlas"],"memory":{"vector":{"enabled":true}}}\n'

test.skipIf(process.platform === 'win32')(
  'a reload during a bash call that left a FIFO at typeclaw.json never writes the migration into it',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-migrate-fifo-'))
    const config = path.join(agentDir, 'typeclaw.json')
    try {
      // given: a bash call is in flight and has replaced typeclaw.json with a FIFO
      await writeFile(config, needsMigration)
      const snapshot = await snapshotManagedConfigFiles(agentDir, async () => undefined)
      await rm(config)
      expect(await Bun.spawn(['mkfifo', config]).exited).toBe(0)

      // when: the config reloads (opening the FIFO to write would hang here)
      const result = await createConfigReloadable({ cwd: agentDir }).reload()

      // then: it loads the migrated trusted bytes and leaves the FIFO alone
      expect(result.ok).toBe(true)
      expect(getConfig().alias).toEqual(['atlas'])
      expect((await lstat(config)).isFIFO()).toBe(true)
      await recheckManagedConfigAfterBash(snapshot)
    } finally {
      __resetConfigForTesting()
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'a reload during a bash call that swapped typeclaw.json for a symlink never writes through the link',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-migrate-link-'))
    const config = path.join(agentDir, 'typeclaw.json')
    const target = path.join(agentDir, 'workspace', 'notes.json')
    try {
      // given: a bash call is in flight and has swapped typeclaw.json for a link to a workspace file
      await writeFile(config, needsMigration)
      const snapshot = await snapshotManagedConfigFiles(agentDir, async () => undefined)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, '{"notes":"keep me"}\n')
      await rm(config)
      await symlink(target, config)

      // when: the config reloads
      const result = await createConfigReloadable({ cwd: agentDir }).reload()

      // then: it loads the migrated trusted bytes and the workspace file is untouched
      expect(result.ok).toBe(true)
      expect(getConfig().alias).toEqual(['atlas'])
      expect(await readFile(target, 'utf8')).toBe('{"notes":"keep me"}\n')
      expect((await lstat(config)).isSymbolicLink()).toBe(true)
      await recheckManagedConfigAfterBash(snapshot)
    } finally {
      __resetConfigForTesting()
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

// A host config command (`typeclaw mount add`) run while a bash call is in
// flight and has replaced typeclaw.json, and in the normal case.
async function hostWriterFixture() {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-host-writer-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const share = await mkdtemp(path.join(tmpdir(), 'typeclaw-host-writer-share-'))
  await writeFile(config, '{"alias":["atlas"]}\n')
  return {
    agentDir,
    config,
    share,
    async cleanup() {
      await rm(agentDir, { recursive: true, force: true })
      await rm(share, { recursive: true, force: true })
    },
  }
}

test.skipIf(process.platform === 'win32')(
  'a host config command refuses a FIFO a bash call left at typeclaw.json, promptly and without writing',
  async () => {
    const { agentDir, config, share, cleanup } = await hostWriterFixture()
    try {
      // given: a bash call in flight has replaced typeclaw.json with a FIFO
      const snapshot = await snapshotManagedConfigFiles(agentDir, async () => undefined)
      await rm(config)
      expect(await Bun.spawn(['mkfifo', config]).exited).toBe(0)

      // when: a mount is added (a blocking open would hang here)
      const result = addMount(agentDir, 'data', share)

      // then: it is refused with a retry hint, the FIFO is untouched, and no commit is recorded
      expect(result.ok).toBe(false)
      expect(result.ok ? '' : result.reason).toContain(
        'typeclaw.json changed or is not a regular file; nothing was written',
      )
      expect((await lstat(config)).isFIFO()).toBe(true)
      expect(readConfigCommitSync(config)).toBeUndefined()
      await recheckManagedConfigAfterBash(snapshot)
    } finally {
      await cleanup()
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'a host config command refuses a symlink a bash call swapped in, even to the same bytes',
  async () => {
    const { agentDir, config, share, cleanup } = await hostWriterFixture()
    const target = path.join(agentDir, 'workspace', 'notes.json')
    try {
      // given: a bash call in flight has swapped typeclaw.json for a link to a
      // workspace copy of the trusted bytes
      const snapshot = await snapshotManagedConfigFiles(agentDir, async () => undefined)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, '{"alias":["atlas"]}\n')
      await rm(config)
      await symlink(target, config)

      // when: a mount is added
      const result = addMount(agentDir, 'data', share)

      // then: it is refused, the workspace file is untouched, and no commit is recorded
      expect(result.ok).toBe(false)
      expect(await readFile(target, 'utf8')).toBe('{"alias":["atlas"]}\n')
      expect(readConfigCommitSync(config)).toBeUndefined()
      await recheckManagedConfigAfterBash(snapshot)
    } finally {
      await cleanup()
    }
  },
)

test('a host config command writes typeclaw.json in place and records the commit', async () => {
  const { agentDir, config, share, cleanup } = await hostWriterFixture()
  try {
    const inode = (await lstat(config)).ino

    const result = addMount(agentDir, 'data', share)

    expect(result.ok).toBe(true)
    expect(JSON.parse(await readFile(config, 'utf8')).mounts).toEqual([{ name: 'data', path: share, readOnly: false }])
    expect((await lstat(config)).ino).toBe(inode)
    expect(readConfigCommitSync(config)?.generation).toBe(1)
  } finally {
    await cleanup()
  }
})

test.skipIf(process.platform === 'win32')(
  "a host config command writes through the operator's own typeclaw.json symlink and keeps it",
  async () => {
    const { agentDir, config, share, cleanup } = await hostWriterFixture()
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'typeclaw-host-writer-target-'))
    const target = path.join(elsewhere, 'typeclaw.json')
    try {
      // given: no bash call is in flight, and typeclaw.json links to a file outside the folder
      await writeFile(target, '{"alias":["atlas"]}\n')
      await rm(config)
      await symlink(target, config)

      const result = addMount(agentDir, 'data', share)

      expect(result.ok).toBe(true)
      expect((await lstat(config)).isSymbolicLink()).toBe(true)
      expect(JSON.parse(await readFile(target, 'utf8')).mounts).toHaveLength(1)
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
      await cleanup()
    }
  },
)

// A write call that writes half of what it is given, then fails.
const failingHalfway = (fd: number, buffer: Buffer, offset: number, length: number, position: number): number => {
  writeSync(fd, buffer, offset, Math.floor(length / 2), position)
  throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' })
}

test('a host config write that fails partway restores the old config and records no commit', async () => {
  const { agentDir, config, share, cleanup } = await hostWriterFixture()
  let failed = false
  __setConfigWriteSyncForTests((fd, buffer, offset, length, position) => {
    if (failed) return writeSync(fd, buffer, offset, length, position)
    failed = true
    return failingHalfway(fd, buffer, offset, length, position)
  })
  try {
    const result = addMount(agentDir, 'data', share)

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.reason).toContain('EIO')
    expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
    expect(loadConfigSync(agentDir).alias).toEqual(['atlas'])
    expect(readConfigCommitSync(config)).toBeUndefined()
  } finally {
    __setConfigWriteSyncForTests(undefined)
    await cleanup()
  }
})

test('a host config write whose restore also fails names the file and its recovery', async () => {
  const { agentDir, config, share, cleanup } = await hostWriterFixture()
  __setConfigWriteSyncForTests(failingHalfway)
  try {
    const result = addMount(agentDir, 'data', share)

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.reason).toContain('typeclaw.json could not be restored')
    expect(result.ok ? '' : result.reason).toContain('`git checkout -- typeclaw.json`')
    expect(readConfigCommitSync(config)).toBeUndefined()
  } finally {
    __setConfigWriteSyncForTests(undefined)
    await cleanup()
  }
})

// A fresh host read, then runtime startup reconciliation and load, as for
// `typeclaw start` followed by `typeclaw run`, reporting git.remotes.
async function freshStartRemotes(agentDir: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      '-e',
      `import { loadConfigSync } from './src/config/config.ts'
import { markRuntimeOwnsConfigWindows, reconcileLeftoverConfigWindowsSync } from './src/config/config-commits.ts'
const dir = ${JSON.stringify(agentDir)}
console.log('host:' + JSON.stringify(loadConfigSync(dir).git.remotes ?? null))
reconcileLeftoverConfigWindowsSync(dir)
markRuntimeOwnsConfigWindows()
console.log('runtime:' + JSON.stringify(loadConfigSync(dir).git.remotes ?? null))`,
    ],
    cwd: path.resolve(import.meta.dir, '../..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, out, err }
}

async function gitIn(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn({
    cmd: ['git', ...args],
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  return out.trim()
}

test('an edit made while the agent was stopped survives a leftover recovery that recorded its held-back bytes', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-stopped-edit-'))
  const config = path.join(agentDir, 'typeclaw.json')
  const edited = '{"alias":["atlas"],"git":{"remotes":{"origin":"https://example.com/new.git"}}}\n'
  try {
    // given: a failed restore left a recovery window (with its held-back bytes
    // recorded), the agent stopped, and the operator then retargets origin by hand
    await gitIn(agentDir, ['init', '-q'])
    await leaveFailedRestore(agentDir, config)
    await writeFile(config, edited)

    // when: the host reads the config and the runtime starts again
    const started = await freshStartRemotes(agentDir)

    // then: both use the edit, startup keeps it and records it, and says why
    expect(started.code).toBe(0)
    expect(started.out).toContain('host:{"origin":"https://example.com/new.git"}')
    expect(started.out).toContain('runtime:{"origin":"https://example.com/new.git"}')
    expect(started.err).toContain('was edited while the agent was stopped; the edited typeclaw.json is kept')
    expect(await readFile(config, 'utf8')).toBe(edited)
    expect(readConfigCommitSync(config)?.bytes?.toString('utf8')).toBe(edited)

    // and: the remote sync points origin at the new URL
    await syncConfiguredGitRemotes(agentDir, { origin: 'https://example.com/new.git' })
    expect(await gitIn(agentDir, ['remote', 'get-url', 'origin'])).toBe('https://example.com/new.git')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test('runtime startup restores a leftover recovery with no recorded held-back bytes and says so', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-stopped-mid-call-'))
  const config = path.join(agentDir, 'typeclaw.json')
  try {
    // given: the agent stopped while a bash call that changed typeclaw.json was in flight
    await writeFile(config, '{"alias":["atlas"]}\n')
    await snapshotManagedConfigFiles(agentDir, async () => undefined)
    await writeFile(config, '{"alias":["changed"]}\n')

    // when: the runtime starts again
    const started = await freshStart(agentDir)

    // then: startup restores the last checked file and says so in the operator log
    expect(started.code).toBe(0)
    expect(started.out).toContain('runtime:["atlas"]')
    expect(started.err).toContain(
      'typeclaw.json was restored to the last checked version because the agent stopped in the middle of a command',
    )
    expect(await readFile(config, 'utf8')).toBe('{"alias":["atlas"]}\n')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux').each([
  ['write', 'new.js'],
  ['write', 'index.js'],
  ['edit', 'index.js'],
] as const)('%s denies a pinned destination that resolves into a denied tree (%s)', async (tool, file) => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-pinned-deny-'))
  try {
    // given: a path that looks like workspace, but one directory on the way is a symlink into installed code
    const installed = path.join(agentDir, 'node_modules', 'agent-messenger')
    await mkdir(installed, { recursive: true })
    await writeFile(path.join(installed, 'index.js'), 'original')
    await mkdir(path.join(agentDir, 'workspace'), { recursive: true })
    await symlink(path.join(agentDir, 'node_modules'), path.join(agentDir, 'workspace', 'swapped'))
    await writeFile(path.join(agentDir, 'workspace', 'note.md'), 'note')
    const deniedRoot = path.join(await realpath(agentDir), 'node_modules')
    const denyOutputPath = (realPath: string) =>
      realPath === deniedRoot || realPath.startsWith(`${deniedRoot}${path.sep}`) ? 'installed code' : undefined
    const args = (target: string) =>
      tool === 'write'
        ? { path: target, content: 'injected' }
        : { path: target, oldText: 'original', newText: 'injected' }

    // when / then: the pinned destination is refused, and nothing changed
    await expect(
      enforceAndPinToolFiles({
        tool,
        args: args(`workspace/swapped/agent-messenger/${file}`),
        agentDir,
        denyOutputPath,
      }),
    ).rejects.toThrow(/blocked: installed code/)
    expect(existsSync(path.join(installed, 'new.js'))).toBe(false)
    expect(await readFile(path.join(installed, 'index.js'), 'utf8')).toBe('original')

    // and: an ordinary destination still pins
    const pinned = await enforceAndPinToolFiles({
      tool,
      args:
        tool === 'write'
          ? { path: 'workspace/note.md', content: 'x' }
          : { path: 'workspace/note.md', oldText: 'note', newText: 'x' },
      agentDir,
      denyOutputPath,
    })
    await pinned.cleanup()
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})
