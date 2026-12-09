import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AutoUpgradeOutcome } from '@/init/auto-upgrade'
import { buildDockerfile, entrypointShimHash } from '@/init/dockerfile'

import { prebuildImage } from './prebuild'
import type { DockerExec } from './shared'

let root: string
const LOCALE_ENV_VARS = ['LC_ALL', 'LC_CTYPE', 'LANG'] as const
const savedLocale: Record<string, string | undefined> = {}

beforeEach(async () => {
  // Pin a non-CJK locale so the rendered Dockerfile matches buildDockerfile defaults.
  for (const key of LOCALE_ENV_VARS) {
    savedLocale[key] = process.env[key]
    delete process.env[key]
  }
  process.env.LANG = 'C'
  root = await mkdtemp(join(tmpdir(), 'typeclaw-prebuild-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { typeclaw: '^0.1.0' } }))
})

afterEach(async () => {
  for (const key of LOCALE_ENV_VARS) {
    if (savedLocale[key] === undefined) delete process.env[key]
    else process.env[key] = savedLocale[key]
  }
  await rm(root, { recursive: true, force: true })
})

const upToDate = async (): Promise<AutoUpgradeOutcome> => ({ kind: 'up-to-date', installedVersion: '0.1.0' })
const upgradeTo020 = async (): Promise<AutoUpgradeOutcome> => ({ kind: 'reinstall-needed', from: '0.1.0', to: '0.2.0' })

type BuildCall = { args: string[]; dockerfile: string | null }

function fakeDocker(options: {
  running: boolean
  imageCurrent?: boolean
  buildFails?: boolean
  buildxBuildFails?: boolean
}) {
  const builds: BuildCall[] = []
  const removed: string[] = []
  const exec: DockerExec = async (args) => {
    if (args[0] === 'inspect') {
      return { exitCode: 0, stdout: `${'a'.repeat(64)}|${options.running}\n`, stderr: '' }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      if (!options.imageCurrent) return { exitCode: 1, stdout: '', stderr: 'No such image' }
      const labelProbe = args.some((arg) => arg.includes('Labels'))
      return { exitCode: 0, stdout: `${labelProbe ? entrypointShimHash() : 'sha256:current'}\n`, stderr: '' }
    }
    if (args[0] === 'buildx' && args[1] === 'version') return { exitCode: 0, stdout: 'buildx\n', stderr: '' }
    if (args[0] === 'build' || (args[0] === 'buildx' && args[1] === 'build')) {
      const dockerfilePath = args[args.indexOf('-f') + 1]
      builds.push({ args, dockerfile: dockerfilePath ? await readFile(dockerfilePath, 'utf8') : null })
      if (options.buildxBuildFails && args[0] === 'buildx') return { exitCode: 1, stdout: '', stderr: 'no builder' }
      return options.buildFails
        ? { exitCode: 1, stdout: '', stderr: 'build exploded' }
        : { exitCode: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      removed.push(args.at(-1) ?? '')
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    throw new Error(`unexpected docker call: ${args.join(' ')}`)
  }
  return { exec, builds, removed }
}

describe('prebuildImage', () => {
  test('builds the version about to be installed while the agent runs, without writing the agent folder', async () => {
    const docker = fakeDocker({ running: true })

    const result = await prebuildImage({
      cwd: root,
      exec: docker.exec,
      autoUpgrade: upgradeTo020,
      acquireBuildCache: null,
      streamOutput: false,
    })

    expect(result.kind).toBe('built')
    if (result.kind !== 'built') return
    expect(result.image.tag).toMatch(/:prepared-[0-9a-f]{16}$/)
    expect(result.image.dockerfile).toBe(buildDockerfile(undefined, { baseImageVersion: '0.2.0', typevault: true }))
    expect(docker.builds).toHaveLength(1)
    expect(docker.builds[0]!.args).toContain(result.image.tag)
    expect(docker.builds[0]!.dockerfile).toBe(result.image.dockerfile)
    expect(docker.builds[0]!.args.at(-1)).toBe(root)
    expect(existsSync(join(root, 'Dockerfile'))).toBe(false)
    expect(JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))).toEqual({
      dependencies: { typeclaw: '^0.1.0' },
    })

    await result.release()
    expect(docker.removed).toEqual([result.image.tag])
  })

  test('skips a stopped agent', async () => {
    const docker = fakeDocker({ running: false })

    const result = await prebuildImage({ cwd: root, exec: docker.exec, autoUpgrade: upgradeTo020 })

    expect(result).toEqual({ kind: 'skipped' })
    expect(docker.builds).toEqual([])
  })

  test('skips when the current image already matches what start would build', async () => {
    await writeFile(
      join(root, 'Dockerfile'),
      buildDockerfile(undefined, { baseImageVersion: '0.1.0', typevault: true }),
    )
    const docker = fakeDocker({ running: true, imageCurrent: true })

    const result = await prebuildImage({ cwd: root, exec: docker.exec, autoUpgrade: upToDate })

    expect(result).toEqual({ kind: 'skipped' })
    expect(docker.builds).toEqual([])
  })

  test('still builds an up-to-date Dockerfile when forced', async () => {
    await writeFile(
      join(root, 'Dockerfile'),
      buildDockerfile(undefined, { baseImageVersion: '0.1.0', typevault: true }),
    )
    const docker = fakeDocker({ running: true, imageCurrent: true })

    const result = await prebuildImage({
      cwd: root,
      forceBuild: true,
      exec: docker.exec,
      autoUpgrade: upToDate,
      acquireBuildCache: null,
      streamOutput: false,
    })

    expect(result.kind).toBe('built')
  })

  test('skips when docker.file.append copies from the agent folder', async () => {
    await writeFile(
      join(root, 'typeclaw.json'),
      JSON.stringify({
        models: { default: 'fireworks/accounts/fireworks/routers/kimi-k2p6-turbo' },
        docker: { file: { append: ['COPY tools/ /opt/tools/'] } },
      }),
    )
    const docker = fakeDocker({ running: true })

    const result = await prebuildImage({ cwd: root, exec: docker.exec, autoUpgrade: upgradeTo020 })

    expect(result).toEqual({ kind: 'skipped' })
    expect(docker.builds).toEqual([])
  })

  test('skips appends that bind-mount the build context', async () => {
    await writeFile(
      join(root, 'typeclaw.json'),
      JSON.stringify({
        models: { default: 'fireworks/accounts/fireworks/routers/kimi-k2p6-turbo' },
        docker: { file: { append: ['RUN --mount=type=bind,target=/src cp -r /src/tools /opt/tools'] } },
      }),
    )
    const docker = fakeDocker({ running: true })

    const result = await prebuildImage({ cwd: root, exec: docker.exec, autoUpgrade: upgradeTo020 })

    expect(result).toEqual({ kind: 'skipped' })
    expect(docker.builds).toEqual([])
  })

  test('skips when the install moves between a local checkout and a registry spec', async () => {
    const outcomes: AutoUpgradeOutcome[] = [
      { kind: 'relinked-to-local', from: '^0.1.0', to: 'file:../typeclaw' },
      { kind: 'spec-rewritten', from: 'file:../typeclaw', to: '^0.2.0', cliVersion: '0.2.0' },
    ]
    for (const outcome of outcomes) {
      const docker = fakeDocker({ running: true })

      const result = await prebuildImage({ cwd: root, exec: docker.exec, autoUpgrade: async () => outcome })

      expect(result).toEqual({ kind: 'skipped' })
      expect(docker.builds).toEqual([])
    }
  })

  test('reports the Dockerfile the legacy fallback actually built', async () => {
    const docker = fakeDocker({ running: true, buildxBuildFails: true })

    const result = await prebuildImage({
      cwd: root,
      exec: docker.exec,
      autoUpgrade: upgradeTo020,
      acquireBuildCache: null,
      streamOutput: false,
    })

    expect(result.kind).toBe('built')
    if (result.kind !== 'built') return
    const legacy = buildDockerfile(undefined, { baseImageVersion: '0.2.0', typevault: true, buildKit: false })
    expect(result.image.dockerfile).toBe(legacy)
    expect(docker.builds.at(-1)!.dockerfile).toBe(legacy)
  })

  test('reports a failed build and removes its tag', async () => {
    const docker = fakeDocker({ running: true, buildFails: true })

    const result = await prebuildImage({
      cwd: root,
      exec: docker.exec,
      autoUpgrade: upgradeTo020,
      acquireBuildCache: null,
      streamOutput: false,
    })

    expect(result.kind).toBe('failed')
    expect(docker.removed).toHaveLength(1)
    expect(docker.removed[0]).toMatch(/:prepared-/)
  })

  test('runs concurrent prebuilds one build at a time', async () => {
    // given: two agents restarting at once; the first build blocks until released
    const second = await mkdtemp(join(tmpdir(), 'typeclaw-prebuild-'))
    await writeFile(join(second, 'package.json'), JSON.stringify({ dependencies: { typeclaw: '^0.1.0' } }))
    const active: string[] = []
    const overlaps: string[][] = []
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStarted!: () => void
    const firstBuilding = new Promise<void>((resolve) => {
      firstStarted = resolve
    })
    const blocking = (cwd: string): DockerExec => {
      const base = fakeDocker({ running: true }).exec
      return async (args, opts) => {
        if (args[0] !== 'buildx' || args[1] !== 'build') return await base(args, opts)
        active.push(cwd)
        overlaps.push([...active])
        if (cwd === root) {
          firstStarted()
          await firstHeld
        }
        active.splice(active.indexOf(cwd), 1)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
    }

    try {
      // when
      const first = prebuildImage({
        cwd: root,
        exec: blocking(root),
        autoUpgrade: upgradeTo020,
        acquireBuildCache: null,
        streamOutput: false,
      })
      await firstBuilding
      const next = prebuildImage({
        cwd: second,
        exec: blocking(second),
        autoUpgrade: upgradeTo020,
        acquireBuildCache: null,
        streamOutput: false,
      })
      releaseFirst()
      const results = await Promise.all([first, next])

      // then: the second build started only after the first finished
      expect(results.map((r) => r.kind)).toEqual(['built', 'built'])
      expect(overlaps).toEqual([[root], [second]])
    } finally {
      await rm(second, { recursive: true, force: true })
    }
  })
})
