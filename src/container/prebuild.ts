import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  autoUpgradeTypeclawDep,
  expectedInstalledAfterUpgrade,
  outcomeRequiresForceInstall,
  type AutoUpgradeOutcome,
} from '@/init/auto-upgrade'
import { resolveTypeclawSpec } from '@/init/cli-version'
import { entrypointShimHash } from '@/init/dockerfile'

import { acquireManagedBuildCache } from './build-cache'
import {
  buildxAvailable,
  containerNameFromCwd,
  defaultDockerExec,
  type DockerExec,
  imageTagFromCwd,
  sanitizeDockerStderr,
} from './shared'
import {
  inspectContainer,
  inspectImageEntrypointShim,
  inspectImageId,
  type PreparedImage,
  renderAgentDockerfile,
  runImageBuild,
} from './start'

export type PrebuildOptions = {
  cwd: string
  forceBuild?: boolean
  streamOutput?: boolean
  onWarning?: (warning: string) => void
  onBuildStart?: () => void
  exec?: DockerExec
  autoUpgrade?: (cwd: string) => Promise<AutoUpgradeOutcome>
  acquireBuildCache?: typeof acquireManagedBuildCache | null
  buildCacheStateDir?: string
}

export type PrebuildResult =
  | { kind: 'skipped' }
  | { kind: 'built'; image: PreparedImage; release: () => Promise<void> }
  | { kind: 'failed'; reason: string }

// Restart builds the image the next start would build while the old container
// still serves, so the build leaves the downtime window and a failed build
// leaves the agent running. Nothing in the agent folder is written: the version
// comes from a dry-run auto-upgrade and the Dockerfile goes to a temp file.
// The next start reuses the image only if it renders the same Dockerfile.
export async function prebuildImage(options: PrebuildOptions): Promise<PrebuildResult> {
  const { cwd, forceBuild = false, exec = defaultDockerExec } = options
  const state = await inspectContainer(exec, containerNameFromCwd(cwd))
  // A stopped or crashed agent has no uptime to protect.
  if (state.kind !== 'present' || !state.running) return { kind: 'skipped' }

  const autoUpgrade =
    options.autoUpgrade ??
    ((dir: string) => autoUpgradeTypeclawDep({ cwd: dir, localSpec: resolveTypeclawSpec(dir), dryRun: true }))
  const upgrade = await autoUpgrade(cwd)
  // Moving between a local checkout and a registry spec flips the Dockerfile
  // between the inline and published-base modes, which only the install settles.
  if (outcomeRequiresForceInstall(upgrade)) return { kind: 'skipped' }
  const typeclawVersion = expectedInstalledAfterUpgrade(upgrade) ?? undefined
  const hasBuildx = await buildxAvailable(exec)
  const rendered = await renderAgentDockerfile(cwd, { buildKit: hasBuildx, typeclawVersion })
  // COPY/ADD and bind mounts read the agent folder, which can change before the cutover.
  if (rendered.readsBuildContext) return { kind: 'skipped' }

  const imageTag = imageTagFromCwd(cwd)
  const needsBuild =
    forceBuild ||
    (await inspectImageId(exec, imageTag)) === null ||
    (await readFile(join(cwd, 'Dockerfile'), 'utf8').catch(() => null)) !== rendered.content ||
    (await inspectImageEntrypointShim(exec, imageTag)) !== entrypointShimHash()
  if (!needsBuild) return { kind: 'skipped' }

  return await serializePrebuild(async () => {
    const tag = `${imageTag}:prepared-${randomBytes(8).toString('hex')}`
    const release = async (): Promise<void> => {
      const removed = await exec(['image', 'rm', tag])
      if (removed.exitCode !== 0) {
        options.onWarning?.(
          `Could not remove temporary Docker image tag ${tag}: ${sanitizeDockerStderr(removed.stderr) || `docker image rm exited with code ${removed.exitCode}`}`,
        )
      }
    }
    const dir = await mkdtemp(join(tmpdir(), 'typeclaw-prebuild-'))
    try {
      const dockerfilePath = join(dir, 'Dockerfile')
      // Start compares against exactly what was built; a legacy fallback builds
      // a fresh render, which never matches start's BuildKit render.
      let builtFrom = rendered.content
      await writeFile(dockerfilePath, builtFrom)
      options.onBuildStart?.()
      const result = await runImageBuild({
        exec,
        cwd,
        cacheScope: containerNameFromCwd(cwd),
        imageTag: tag,
        buildContext: cwd,
        dockerfilePath,
        writeLegacyDockerfile: async () => {
          builtFrom = (await renderAgentDockerfile(cwd, { buildKit: false, typeclawVersion })).content
          await writeFile(dockerfilePath, builtFrom)
        },
        hasBuildx,
        acquireBuildCache:
          options.acquireBuildCache === undefined ? acquireManagedBuildCache : options.acquireBuildCache,
        ...(options.buildCacheStateDir !== undefined ? { buildCacheStateDir: options.buildCacheStateDir } : {}),
        streamOutput: options.streamOutput ?? true,
        onWarning: options.onWarning ?? (() => {}),
      })
      if (!result.ok) {
        await release()
        return { kind: 'failed', reason: `docker build failed (exit code ${result.exitCode})` }
      }
      return { kind: 'built', image: { tag, dockerfile: builtFrom }, release }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

// `compose restart` restarts every agent at once, and each prebuild runs while
// its agent still holds its memory; one build at a time keeps that peak to one
// build on top of the running fleet.
let prebuildQueue: Promise<unknown> = Promise.resolve()

function serializePrebuild<T>(run: () => Promise<T>): Promise<T> {
  const queued = prebuildQueue.then(run)
  prebuildQueue = queued.catch(() => {})
  return queued
}
