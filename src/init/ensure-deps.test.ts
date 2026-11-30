import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, lstatSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { chmod, link, mkdir, readdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { detectMissingDeps, ensureDepsInstalled } from './ensure-deps'
import { agentManifestsChanged } from './manifest-stamp'
import { COPYFILE_INSTALL_MARKER, type InstallResult, runBunInstall, runBunUpdate } from './run-bun-install'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'typeclaw-ensure-deps-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function writePackageJson(dir: string, content: Record<string, unknown>): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), `${JSON.stringify(content, null, 2)}\n`)
}

// Serves one package the way the npm registry does: its postinstall writes generated.txt and its CLI prints it.
async function serveScriptedPackage(dir: string, name: string): Promise<{ url: string; stop: () => void }> {
  const manifest = {
    name,
    version: '1.0.0',
    bin: { [name]: 'cli.js' },
    scripts: { postinstall: 'echo built > generated.txt' },
  }
  await writePackageJson(join(dir, 'package'), manifest)
  await writeFile(
    join(dir, 'package', 'cli.js'),
    "#!/usr/bin/env bun\nconsole.log(require('fs').readFileSync(require('path').join(__dirname, 'generated.txt'), 'utf8'))\n",
  )
  const tar = Bun.spawn(['tar', '-czf', join(dir, 'package.tgz'), '-C', dir, 'package'])
  if ((await tar.exited) !== 0) throw new Error('tar failed')
  const bytes = new Uint8Array(await Bun.file(join(dir, 'package.tgz')).arrayBuffer())
  const integrity = `sha512-${new Bun.CryptoHasher('sha512').update(bytes).digest('base64')}`
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === `/${name}`) {
        const dist = { tarball: `${url.origin}/${name}.tgz`, integrity }
        return Response.json({
          name,
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { ...manifest, hasInstallScript: true, dist } },
        })
      }
      if (url.pathname === `/${name}.tgz`) return new Response(bytes)
      return new Response('{}', { status: 404 })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) }
}

async function installFakeDep(name: string, content: Record<string, unknown> = {}): Promise<void> {
  await writePackageJson(join(root, 'node_modules', name), { name, version: '1.0.0', ...content })
}

describe('detectMissingDeps', () => {
  test('returns empty when every declared direct dep is installed', async () => {
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: '^0.1.0' } })
    await installFakeDep('typeclaw')

    expect(await detectMissingDeps(root)).toEqual([])
  })

  test('reports missing direct deps by name', async () => {
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: '^0.1.0', other: '^1' } })
    await installFakeDep('typeclaw')

    expect(await detectMissingDeps(root)).toEqual(['other'])
  })

  test('reports a transitive dep missing when the installed direct dep declares it', async () => {
    // given: agent declares typeclaw; typeclaw is installed; typeclaw's package.json
    // declares zod as a dep; zod is NOT installed at the root (the canonical bug).
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: '^0.1.0' } })
    await installFakeDep('typeclaw', { dependencies: { zod: '^4' } })

    expect(await detectMissingDeps(root)).toEqual(['zod'])
  })

  test('does not report a transitive dep that IS hoisted', async () => {
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: '^0.1.0' } })
    await installFakeDep('typeclaw', { dependencies: { zod: '^4' } })
    await installFakeDep('zod')

    expect(await detectMissingDeps(root)).toEqual([])
  })

  test('returns empty when package.json declares no dependencies field', async () => {
    await writePackageJson(root, { name: 'agent' })

    expect(await detectMissingDeps(root)).toEqual([])
  })

  test('returns empty when the agent folder has no package.json at all', async () => {
    expect(await detectMissingDeps(root)).toEqual([])
  })

  test('ignores an unreadable transitive package.json (no false positives from corrupt installs)', async () => {
    // given: typeclaw's package.json is invalid JSON. detectMissingDeps must
    // not throw — it should just skip that transitive walk. Otherwise a single
    // corrupted dep in node_modules/ would brick `typeclaw start`.
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: '^0.1.0' } })
    await mkdir(join(root, 'node_modules', 'typeclaw'), { recursive: true })
    await writeFile(join(root, 'node_modules', 'typeclaw', 'package.json'), 'not json {{{')

    expect(await detectMissingDeps(root)).toEqual([])
  })

  test('returns missing deps in sorted order (deterministic output for diagnostics)', async () => {
    await writePackageJson(root, { name: 'agent', dependencies: { c: '^1', a: '^1', b: '^1' } })

    expect(await detectMissingDeps(root)).toEqual(['a', 'b', 'c'])
  })

  test("finds a transitive dep that lives next to the parent's realpath, not at cwd/node_modules", async () => {
    // given: Bun's isolated linker layout. node_modules/typeclaw is a symlink
    // into .bun/typeclaw@.../node_modules/typeclaw/, and typeclaw's own
    // transitive deps (zod, etc.) live as siblings in that same .bun nested
    // node_modules — NOT hoisted to cwd/node_modules/. The old lexical probe
    // (cwd/node_modules/zod/package.json) reports zod missing here; the
    // realpath-walking probe finds it.
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: 'file:...' } })
    const storeDir = join(root, 'node_modules', '.bun', 'typeclaw@x', 'node_modules')
    await writePackageJson(join(storeDir, 'typeclaw'), {
      name: 'typeclaw',
      version: '1.0.0',
      dependencies: { zod: '^4' },
    })
    await writePackageJson(join(storeDir, 'zod'), { name: 'zod', version: '4.0.0' })
    await symlink(join(storeDir, 'typeclaw'), join(root, 'node_modules', 'typeclaw'))

    expect(await detectMissingDeps(root)).toEqual([])
  })

  test("still flags a transitive dep that's missing from BOTH cwd and the parent's realpath", async () => {
    // given: same isolated-linker layout but zod is not installed anywhere.
    // The walker must reach the filesystem root without finding it and report
    // it missing.
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: 'file:...' } })
    const storeDir = join(root, 'node_modules', '.bun', 'typeclaw@x', 'node_modules')
    await writePackageJson(join(storeDir, 'typeclaw'), {
      name: 'typeclaw',
      version: '1.0.0',
      dependencies: { zod: '^4' },
    })
    await symlink(join(storeDir, 'typeclaw'), join(root, 'node_modules', 'typeclaw'))

    expect(await detectMissingDeps(root)).toEqual(['zod'])
  })

  test('reports a root dep as missing even when an ancestor folder has it installed', async () => {
    // given: the agent folder is nested inside another node project. The
    // ancestor has typeclaw installed at ancestor/node_modules/typeclaw, but
    // the agent folder itself does NOT. Since only the agent folder gets
    // bind-mounted into the container, finding typeclaw in an ancestor must
    // NOT satisfy the gate — otherwise `docker run` would later crash with
    // "Cannot find package 'typeclaw'", which is exactly what this whole
    // module exists to prevent.
    const ancestor = root
    const agentDir = join(ancestor, 'nested', 'agent')
    await writePackageJson(agentDir, { name: 'agent', dependencies: { typeclaw: '^0.1.0' } })
    await writePackageJson(join(ancestor, 'node_modules', 'typeclaw'), {
      name: 'typeclaw',
      version: '1.0.0',
    })

    expect(await detectMissingDeps(agentDir)).toEqual(['typeclaw'])
  })
})

describe('ensureDepsInstalled', () => {
  test('runs install when drift is detected and reports installed=true', async () => {
    let installed = 0
    let detectCalls = 0
    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => {
        detectCalls++
        return detectCalls === 1 ? ['zod'] : []
      },
      install: async () => {
        installed++
        return { ok: true }
      },
    })

    expect(installed).toBe(1)
    expect(detectCalls).toBe(2)
    expect(result).toMatchObject({ ok: true, installed: true })
  })

  test('skips install when no drift is detected and reports installed=false', async () => {
    let installed = 0
    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => [],
      install: async () => {
        installed++
        return { ok: true }
      },
    })

    expect(installed).toBe(0)
    expect(result).toMatchObject({ ok: true, installed: false })
  })

  test('returns ok:false with the install reason when bun install fails', async () => {
    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => ['zod'],
      install: async () => ({ ok: false, reason: 'lockfile is read-only' }),
    })

    expect(result).toEqual({ ok: false, reason: 'lockfile is read-only', missing: ['zod'] })
  })

  test('returns ok:false when install succeeds but deps are still missing afterward', async () => {
    // given: bun install returns 0, but the missing deps did not actually
    // appear. This is the file:-linked dep silent-no-op case the comment in
    // ensure-deps.ts calls out — we MUST surface this rather than proceeding
    // to docker run with a broken node_modules.
    let calls = 0
    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => {
        calls++
        return ['zod']
      },
      install: async () => ({ ok: true }),
    })

    expect(calls).toBe(2)
    expect(result).toMatchObject({
      ok: false,
      missing: ['zod'],
    })
    if (result.ok) throw new Error('expected failure')
    expect(result.reason).toContain('still missing')
    expect(result.reason).toContain('zod')
  })

  test('detects drift end-to-end through the real filesystem (no detect injection)', async () => {
    // given: a real agent folder where typeclaw is installed but its declared
    // zod dep is not. This exercises the actual detectMissingDeps path, so a
    // regression that breaks fs-level detection fails this test.
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: '^0.1.0' } })
    await installFakeDep('typeclaw', { dependencies: { zod: '^4' } })
    await writeFile(join(root, 'node_modules', COPYFILE_INSTALL_MARKER), '')

    let installed = 0
    const result = await ensureDepsInstalled({
      cwd: root,
      install: async () => {
        installed++
        await installFakeDep('zod')
        return { ok: true }
      },
    })

    expect(installed).toBe(1)
    expect(result).toMatchObject({ ok: true, installed: true })
  })

  test('force=true skips pre-install detect and calls install with force=true', async () => {
    // given: drift-detect would report nothing missing (so the default path
    // would skip install entirely). force=true should bypass that and run
    // the install anyway.
    let detectCalls = 0
    const installOptsSeen: Array<{ force?: boolean } | undefined> = []
    const result = await ensureDepsInstalled({
      cwd: root,
      force: true,
      detect: async () => {
        detectCalls++
        return []
      },
      install: async (_cwd, opts) => {
        installOptsSeen.push(opts)
        return { ok: true }
      },
    })

    expect(detectCalls).toBe(1)
    expect(installOptsSeen).toEqual([{ force: true }])
    expect(result).toMatchObject({ ok: true, installed: true })
  })

  test('detaches files shared with an outside cache before a refresh, even when an untrusted marker claims a migration', async () => {
    // given: a pre-copyfile tree hardlinked to outside cache files, plus a marker the agent wrote
    const cache = await mkdtemp(join(tmpdir(), 'typeclaw-ensure-deps-cache-'))
    try {
      await writePackageJson(root, { name: 'agent', dependencies: { dep: '1.0.0' } })
      await installFakeDep('dep')
      await writeFile(join(cache, 'index.js'), 'cache copy')
      await writeFile(join(cache, 'cli'), '#!/bin/sh\n')
      await chmod(join(cache, 'cli'), 0o755)
      await link(join(cache, 'index.js'), join(root, 'node_modules', 'dep', 'index.js'))
      await link(join(cache, 'cli'), join(root, 'node_modules', 'dep', 'cli'))
      await writeFile(join(root, 'node_modules', COPYFILE_INSTALL_MARKER), '')
      const cacheLinksAtInstall: number[] = []

      // when
      const result = await ensureDepsInstalled({
        cwd: root,
        install: async (_cwd, opts) => {
          await opts?.beforeInstall?.()
          cacheLinksAtInstall.push((await stat(join(cache, 'index.js'))).nlink)
          return { ok: true }
        },
      })
      await writeFile(join(root, 'node_modules', 'dep', 'index.js'), 'agent edit')

      // then: the start refreshed once, after the files were detached; the copies keep
      // their bytes and mode, and the cache is untouched
      expect(cacheLinksAtInstall).toEqual([1])
      expect(result).toMatchObject({ ok: true, installed: true })
      expect(await readFile(join(cache, 'index.js'), 'utf8')).toBe('cache copy')
      expect((await stat(join(cache, 'index.js'))).nlink).toBe(1)
      expect((await stat(join(root, 'node_modules', 'dep', 'cli'))).nlink).toBe(1)
      expect(await readFile(join(root, 'node_modules', 'dep', 'cli'), 'utf8')).toBe('#!/bin/sh\n')
      // Windows keeps no POSIX mode bits.
      if (process.platform !== 'win32') {
        expect((await stat(join(root, 'node_modules', 'dep', 'cli'))).mode & 0o777).toBe(0o755)
      }
    } finally {
      await rm(cache, { recursive: true, force: true })
    }
  })

  test('detaching never writes through an existing sibling or a link out of the tree', async () => {
    // given: a shared file whose old staging name and a neighbour are agent-made links to outside files
    const outside = await mkdtemp(join(tmpdir(), 'typeclaw-ensure-deps-outside-'))
    try {
      await writePackageJson(root, { name: 'agent', dependencies: { dep: '1.0.0' } })
      await installFakeDep('dep')
      await writeFile(join(outside, 'cache.js'), 'cache copy')
      await writeFile(join(outside, 'victim'), 'outside file')
      await link(join(outside, 'cache.js'), join(root, 'node_modules', 'dep', 'index.js'))
      await symlink(join(outside, 'victim'), join(root, 'node_modules', 'dep', 'index.js.typeclaw-detached'))
      await writeFile(join(root, 'node_modules', 'dep', 'sibling.js'), 'sibling')
      const before = (await readdir(join(root, 'node_modules', 'dep'))).sort()

      // when
      const result = await ensureDepsInstalled({
        cwd: root,
        install: async (_cwd, opts) => {
          await opts?.beforeInstall?.()
          return { ok: true }
        },
      })

      // then: only the shared file changed, into an independent copy
      expect(result).toMatchObject({ ok: true })
      expect(await readFile(join(outside, 'victim'), 'utf8')).toBe('outside file')
      expect(lstatSync(join(root, 'node_modules', 'dep', 'index.js.typeclaw-detached')).isSymbolicLink()).toBe(true)
      expect(await readFile(join(root, 'node_modules', 'dep', 'sibling.js'), 'utf8')).toBe('sibling')
      expect((await readdir(join(root, 'node_modules', 'dep'))).sort()).toEqual(before)
      expect(await readFile(join(root, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('cache copy')
      expect((await stat(join(outside, 'cache.js'))).nlink).toBe(1)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  test('a failed detach keeps the original file and leaves no staging file behind', async () => {
    // given: a shared file, and publishing its copy fails
    const outside = await mkdtemp(join(tmpdir(), 'typeclaw-ensure-deps-outside-'))
    const renameSpy = spyOn(fsPromises, 'rename').mockImplementation(async () => {
      throw new Error('rename failed')
    })
    try {
      await writePackageJson(root, { name: 'agent', dependencies: { dep: '1.0.0' } })
      await installFakeDep('dep')
      await writeFile(join(outside, 'cache.js'), 'cache copy')
      await link(join(outside, 'cache.js'), join(root, 'node_modules', 'dep', 'index.js'))
      const before = (await readdir(join(root, 'node_modules', 'dep'))).sort()

      // when / then
      await expect(
        ensureDepsInstalled({
          cwd: root,
          install: async (_cwd, opts) => {
            await opts?.beforeInstall?.()
            return { ok: true }
          },
        }),
      ).rejects.toThrow('rename failed')
      expect((await readdir(join(root, 'node_modules', 'dep'))).sort()).toEqual(before)
      expect(await readFile(join(root, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('cache copy')
    } finally {
      renameSpy.mockRestore()
      await rm(outside, { recursive: true, force: true })
    }
  })

  test('a refused host install leaves a shared tree untouched', async () => {
    // given: a shared file, and an installer that refuses before it would start Bun
    const outside = await mkdtemp(join(tmpdir(), 'typeclaw-ensure-deps-outside-'))
    try {
      await writePackageJson(root, { name: 'agent', dependencies: { dep: '1.0.0' } })
      await installFakeDep('dep')
      await writeFile(join(outside, 'cache.js'), 'cache copy')
      await link(join(outside, 'cache.js'), join(root, 'node_modules', 'dep', 'index.js'))
      const before = (await readdir(join(root, 'node_modules', 'dep'))).sort()

      // when
      const result = await ensureDepsInstalled({
        cwd: root,
        install: async () => ({ ok: false, reason: 'refused by its checks' }),
      })

      // then: startup never detached on its own, so the file still shares its inode
      expect(result).toMatchObject({ ok: false, reason: 'refused by its checks' })
      expect((await readdir(join(root, 'node_modules', 'dep'))).sort()).toEqual(before)
      expect((await stat(join(outside, 'cache.js'))).nlink).toBe(2)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  test('keeps an unmarked tree that shares no inodes, such as one the agent reinstalled in the container', async () => {
    // given: the agent wiped and reinstalled node_modules from sandboxed bash, so
    // the marker is gone but no file is hardlinked, and a postinstall built a binary
    await writePackageJson(root, { name: 'agent', dependencies: { cli: '1.0.0' } })
    await installFakeDep('cli')
    await writeFile(join(root, 'node_modules', 'cli', 'native-binary'), 'built by postinstall')
    let installed = 0

    // when
    const result = await ensureDepsInstalled({
      cwd: root,
      install: async () => {
        installed++
        return { ok: true }
      },
    })

    // then: startup leaves the container-built tree alone
    expect(installed).toBe(0)
    expect(result).toMatchObject({ ok: true, installed: false })
    expect(await readFile(join(root, 'node_modules', 'cli', 'native-binary'), 'utf8')).toBe('built by postinstall')
  })

  test('detaches a local file: dependency from its writable source and keeps its postinstall output', async () => {
    // given: Bun linked an agent-local file: dependency to its source under workspace/,
    // which confined roles can write, and its postinstall built a binary
    await writePackageJson(root, { name: 'agent', dependencies: { cli: 'file:./workspace/cli' } })
    await writePackageJson(join(root, 'workspace', 'cli'), { name: 'cli', version: '1.0.0' })
    await writeFile(join(root, 'workspace', 'cli', 'index.js'), 'module.exports = 1\n')
    await mkdir(join(root, 'node_modules', 'cli'), { recursive: true })
    await link(join(root, 'workspace', 'cli', 'package.json'), join(root, 'node_modules', 'cli', 'package.json'))
    await link(join(root, 'workspace', 'cli', 'index.js'), join(root, 'node_modules', 'cli', 'index.js'))
    await writeFile(join(root, 'node_modules', 'cli', 'native-binary'), 'built by postinstall')
    let installed = 0

    // when: startup runs, then the source is written in place
    const result = await ensureDepsInstalled({
      cwd: root,
      install: async (_cwd, opts) => {
        await opts?.beforeInstall?.()
        installed++
        return { ok: true }
      },
    })
    await writeFile(join(root, 'workspace', 'cli', 'index.js'), 'module.exports = 2\n')

    // then: the installed copy no longer follows its source, and the refresh kept the postinstall output
    expect(installed).toBe(1)
    expect(result).toMatchObject({ ok: true, installed: true })
    expect(await readFile(join(root, 'node_modules', 'cli', 'index.js'), 'utf8')).toBe('module.exports = 1\n')
    expect(await readFile(join(root, 'node_modules', 'cli', 'native-binary'), 'utf8')).toBe('built by postinstall')
  })

  test('repairs a regular file at node_modules through the rebuild instead of aborting', async () => {
    // given
    await writePackageJson(root, { name: 'agent' })
    await writeFile(join(root, 'node_modules'), 'not a directory')

    // when
    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => [],
      install: async () => {
        await mkdir(join(root, 'node_modules'))
        return { ok: true }
      },
    })

    // then
    expect(result).toMatchObject({ ok: true, installed: true })
    expect((await stat(join(root, 'node_modules'))).isDirectory()).toBe(true)
    expect(existsSync(join(root, 'node_modules.typeclaw-legacy'))).toBe(false)
  })

  // The agent installs inside the Linux container, so this needs a POSIX shell for the postinstall.
  test.skipIf(process.platform === 'win32')(
    'a restart after the agent reinstalled an isolated tree keeps its CLI runnable',
    async () => {
      const registry = await serveScriptedPackage(join(root, 'registry'), 'gen-cli')
      try {
        // given: the agent wiped node_modules and reinstalled with the isolated linker and
        // scripts enabled, so the marker and manifest stamp are gone. The container's Bun
        // cache is on another filesystem than /agent, so its installs copy.
        const agent = join(root, 'agent')
        await writePackageJson(agent, {
          name: 'agent',
          private: true,
          workspaces: ['packages/*'],
          dependencies: { 'gen-cli': '1.0.0' },
          trustedDependencies: ['gen-cli'],
        })
        await writePackageJson(join(agent, 'packages', 'util'), { name: 'util', version: '1.0.0' })
        await writeFile(join(agent, '.npmrc'), `registry=${registry.url}\n`)
        const agentInstall = Bun.spawn(['bun', 'install', '--linker=isolated', '--backend=copyfile'], {
          cwd: agent,
          env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(root, 'agent-cache') },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        expect(await agentInstall.exited).toBe(0)
        expect(lstatSync(join(agent, 'node_modules', 'gen-cli')).isSymbolicLink()).toBe(true)

        // when: the next start takes the same refresh decision as typeclaw start
        const refresh = await agentManifestsChanged(agent)
        const result = await ensureDepsInstalled({ cwd: agent, refresh })

        // then: the refresh ran, the layout is still isolated, and the CLI still reads its postinstall output
        expect(refresh).toBe(true)
        expect(result).toEqual({ ok: true, installed: true })
        expect(lstatSync(join(agent, 'node_modules', 'gen-cli')).isSymbolicLink()).toBe(true)
        const cli = Bun.spawn(['bun', join(agent, 'node_modules', '.bin', 'gen-cli')], {
          stdout: 'pipe',
          stderr: 'pipe',
        })
        expect(await cli.exited).toBe(0)
        expect((await new Response(cli.stdout).text()).trim()).toBe('built')
      } finally {
        registry.stop()
      }
    },
  )

  test('puts the old entry back when the rebuild installs but a dependency is still missing', async () => {
    await writeFile(join(root, 'node_modules'), 'old')

    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => ['zod'],
      install: async () => ({ ok: true }),
    })

    expect(result).toMatchObject({ ok: false, missing: ['zod'] })
    expect(await readFile(join(root, 'node_modules'), 'utf8')).toBe('old')
    expect(existsSync(join(root, 'node_modules.typeclaw-legacy'))).toBe(false)
  })

  test('restores the backup of an interrupted rebuild before trying again', async () => {
    // given: a rebuild that stopped after Bun created a partial tree beside the backup
    await writeFile(join(root, 'node_modules.typeclaw-legacy'), 'old')
    await mkdir(join(root, 'node_modules', 'partial'), { recursive: true })

    // when: the retry also fails
    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => [],
      install: async () => ({ ok: false, reason: 'registry unreachable' }),
    })

    // then: the last entry is back, not the partial tree
    expect(result).toMatchObject({ ok: false })
    expect(await readFile(join(root, 'node_modules'), 'utf8')).toBe('old')
  })

  test.each(['package.json', 'node_modules'])('refuses to install when the root %s is a symlink', async (name) => {
    // given: the entry is a link into workspace/, which confined sessions can write
    await mkdir(join(root, 'workspace', 'target'), { recursive: true })
    await writeFile(join(root, 'workspace', 'manifest.json'), JSON.stringify({ name: 'agent' }))
    if (name === 'package.json') await symlink(join(root, 'workspace', 'manifest.json'), join(root, 'package.json'))
    else {
      await writePackageJson(root, { name: 'agent' })
      await symlink(join(root, 'workspace', 'target'), join(root, 'node_modules'))
    }
    let installed = 0

    // when
    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => ['zod'],
      install: async () => {
        installed++
        return { ok: true }
      },
    })

    // then: nothing ran, and the reason names the entry and the fix
    expect(installed).toBe(0)
    expect(result).toMatchObject({ ok: false })
    if (result.ok) throw new Error('expected refusal')
    expect(result.reason).toContain(`${name} in `)
    expect(result.reason).toContain('Replace it with the file or directory it points to')
  })

  test('puts the old entry back when the rebuild install fails', async () => {
    await writeFile(join(root, 'node_modules'), 'old')

    const result = await ensureDepsInstalled({
      cwd: root,
      detect: async () => [],
      install: async () => ({ ok: false, reason: 'registry unreachable' }),
    })

    expect(result).toMatchObject({ ok: false, reason: 'registry unreachable' })
    expect(await readFile(join(root, 'node_modules'), 'utf8')).toBe('old')
  })

  test('force=false (default) does not pass force to the install runner', async () => {
    const installOptsSeen: Array<{ force?: boolean } | undefined> = []
    await ensureDepsInstalled({
      cwd: root,
      detect: async () => ['zod'],
      install: async (_cwd, opts) => {
        installOptsSeen.push(opts)
        return { ok: true }
      },
    })

    expect(installOptsSeen).toEqual([{ force: false }])
  })

  test('refresh=true runs a plain install even when nothing is missing', async () => {
    const installOptsSeen: Array<{ force?: boolean } | undefined> = []
    const result = await ensureDepsInstalled({
      cwd: root,
      refresh: true,
      detect: async () => [],
      install: async (_cwd, opts) => {
        installOptsSeen.push(opts)
        return { ok: true }
      },
    })

    expect(installOptsSeen).toEqual([{ force: false }])
    expect(result).toMatchObject({ ok: true, installed: true })
  })

  test('refresh re-copies a changed file: dependency through a real bun install', async () => {
    // given: an agent with a local file: dependency (no deps of its own, so no network) installed once
    const source = join(root, 'local-dep')
    const agent = join(root, 'agent')
    await writePackageJson(source, { name: 'local-dep', version: '1.0.0' })
    await writeFile(join(source, 'index.js'), 'export const value = 1\n')
    await writePackageJson(agent, { name: 'agent', private: true, dependencies: { 'local-dep': 'file:../local-dep' } })
    expect(await ensureDepsInstalled({ cwd: agent })).toEqual({ ok: true, installed: true })

    // when: without a version bump, a source file is atomically replaced and a new one is added, then the copy is refreshed
    await writeFile(join(source, 'index.js.next'), 'export const value = 2\n')
    await rename(join(source, 'index.js.next'), join(source, 'index.js'))
    await writeFile(join(source, 'added.js'), 'export const added = true\n')
    const result = await ensureDepsInstalled({ cwd: agent, refresh: true })

    // then: the installed copy holds the new bytes. Bun may link each file of a file: dependency to its source
    // instead of copying it, which makes the replaced file current without an install; only an install adds the new file.
    const installed = join(agent, 'node_modules', 'local-dep')
    expect(result).toEqual({ ok: true, installed: true })
    expect(await readFile(join(installed, 'index.js'), 'utf8')).toBe('export const value = 2\n')
    expect(await readFile(join(installed, 'added.js'), 'utf8')).toBe('export const added = true\n')
  }, 60_000)

  test('force=true still re-detects post-install (silent no-op guard preserved)', async () => {
    // given: force install succeeds, but the deps the runner was supposed to
    // populate did not appear. The re-detect guard must still fire under
    // force, otherwise --force could hide a broken file:-linked dep that
    // the runner silently no-op'd against.
    await writePackageJson(root, { name: 'agent', dependencies: { typeclaw: '^0.1.0' } })

    const result = await ensureDepsInstalled({
      cwd: root,
      force: true,
      install: async () => ({ ok: true }),
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')
    expect(result.reason).toContain('still missing')
    expect(result.reason).toContain('typeclaw')
  })
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

// Every pending microtask (async detect, the queue hand-off) runs before an
// immediate fires, so this lets started work show up without waiting on time.
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const nothingMissing = async (): Promise<readonly string[]> => []

describe('ensureDepsInstalled concurrency', () => {
  test('concurrent warm refreshes run one at a time', async () => {
    // given: an install whose runs finish only when the test releases them
    const events: string[] = []
    const releases = new Map<string, (result: InstallResult) => void>()
    let closing = false
    const install = async (cwd: string): Promise<InstallResult> => {
      events.push(`start ${cwd}`)
      if (closing) return { ok: true }
      const release = deferred<InstallResult>()
      releases.set(cwd, release.resolve)
      const result = await release.promise
      events.push(`end ${cwd}`)
      return result
    }

    try {
      // when: two warm refreshes start together
      const first = ensureDepsInstalled({ cwd: 'a', refresh: true, detect: nothingMissing, install })
      const second = ensureDepsInstalled({ cwd: 'b', refresh: true, detect: nothingMissing, install })
      await settle()

      // then: the second starts only after the first finished
      expect(events).toEqual(['start a'])
      releases.get('a')?.({ ok: true })
      expect(await first).toEqual({ ok: true, installed: true })
      await settle()
      expect(events).toEqual(['start a', 'end a', 'start b'])
      releases.get('b')?.({ ok: true })
      expect(await second).toEqual({ ok: true, installed: true })
    } finally {
      closing = true
      for (const release of releases.values()) release({ ok: false, reason: 'released' })
    }
  })

  test('a stalled warm refresh does not hold back cold or forced installs', async () => {
    // given: a warm refresh whose install never finishes on its own
    const stalled = deferred<InstallResult>()
    let warmStarted = false
    try {
      const warm = ensureDepsInstalled({
        cwd: 'warm',
        refresh: true,
        detect: nothingMissing,
        install: async () => {
          warmStarted = true
          return stalled.promise
        },
      })
      await settle()
      expect(warmStarted).toBe(true)

      // when: a cold install (a dep is missing) and a forced install start behind it
      let coldDetects = 0
      const settled: string[] = []
      void ensureDepsInstalled({
        cwd: 'cold',
        detect: async () => (coldDetects++ === 0 ? ['zod'] : []),
        install: async () => ({ ok: true }),
      }).then((result) => settled.push(`cold ${result.ok}`))
      void ensureDepsInstalled({
        cwd: 'forced',
        force: true,
        detect: nothingMissing,
        install: async () => ({ ok: true }),
      }).then((result) => settled.push(`forced ${result.ok}`))
      await settle()

      // then: both finished while the warm refresh is still running
      expect(settled.sort()).toEqual(['cold true', 'forced true'])
      stalled.resolve({ ok: true })
      expect(await warm).toEqual({ ok: true, installed: true })
    } finally {
      stalled.resolve({ ok: false, reason: 'released' })
    }
  })

  test('a warm refresh stops waiting behind a stalled one after the wait cap', async () => {
    // given: a warm refresh that stalls, as one resolving a bumped registry pin can while its local copy is stale
    const stalled = deferred<InstallResult>()
    let stalledEnded = false
    try {
      void ensureDepsInstalled({
        cwd: 'stalled',
        refresh: true,
        detect: nothingMissing,
        install: async () => {
          const result = await stalled.promise
          stalledEnded = true
          return result
        },
      })

      // when: another agent's warm refresh queues behind it with a short wait cap
      const refresh = await ensureDepsInstalled({
        cwd: 'healthy',
        refresh: true,
        maxQueueWaitMs: 1,
        detect: nothingMissing,
        install: async () => ({ ok: true }),
      })

      // then: it ran once the cap passed, while the stalled refresh is still running
      expect(refresh).toEqual({ ok: true, installed: true })
      expect(stalledEnded).toBe(false)
    } finally {
      stalled.resolve({ ok: false, reason: 'released' })
    }
  })

  test('a stalled bun update does not hold back a warm refresh', async () => {
    // given: a `bun update` child that exits only when released, and a refresh child that exits at once
    const closed = (): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start(controller) {
          controller.close()
        },
      })
    const fakeChild = (exited: Promise<number>, kill: () => void) =>
      (() => ({ exited, stdout: closed(), stderr: closed(), kill })) as unknown as typeof Bun.spawn
    const updateExit = deferred<number>()
    const refreshExit = deferred<number>()
    const updateSpawn = fakeChild(updateExit.promise, () => updateExit.resolve(137))
    const refreshSpawn = fakeChild(refreshExit.promise, () => refreshExit.resolve(137))
    refreshExit.resolve(0)
    try {
      const update = runBunUpdate('updating', 'typeclaw', { timeoutMs: 600_000, spawn: updateSpawn })

      // when: another agent refreshes its local copy through the real install runner meanwhile
      const settled: string[] = []
      void ensureDepsInstalled({
        cwd: 'refreshing',
        refresh: true,
        detect: nothingMissing,
        install: (cwd, opts) => runBunInstall(cwd, { ...opts, timeoutMs: 600_000, spawn: refreshSpawn }),
      }).then((result) => settled.push(`refresh ${result.ok}`))
      await settle()

      // then: the refresh finished while the update is still running
      expect(settled).toEqual(['refresh true'])
      updateExit.resolve(0)
      expect(await update).toEqual({ ok: true })
    } finally {
      updateExit.resolve(137)
      refreshExit.resolve(137)
    }
  })
})
