import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, posix, relative, resolve } from 'node:path'

import { migrateAgentMessengerConfigDir, resolveAgentMessengerConfigPolicy } from '@/agent-messenger/config-dir'
import { expandMountPath, loadConfigSync, withDefaultPlugins, type Config, type PortForward } from '@/config'
import { leftoverRecoveryNotice, settleLeftoverConfigRecoverySync } from '@/config/config-commits'
import { applyBoundGcConfig } from '@/git/bound-gc-config'
import { syncConfiguredGitRemotes } from '@/git/configured-remotes'
import { commitGitignoreWithUntracks, untrackTrulyIgnoredFiles } from '@/git/reconcile-ignored'
import {
  ensureGitIdentity,
  resolveGitIdentity,
  isFallbackGitIdentity,
  syncConfiguredGitIdentity,
  type GitIdentity,
} from '@/git/resolve-identity'
import { commitSystemFile as commitSystemFileShared } from '@/git/system-commit'
import { send as sendToDaemon } from '@/hostd/client'
import { ensureModels as ensureHostModels } from '@/hostd/models'
import { homeRoot } from '@/hostd/paths'
import type { HttpInfoResult } from '@/hostd/protocol'
import { ensureDaemon, type EnsureDaemonResult } from '@/hostd/spawn'
import {
  autoUpgradeTypeclawDep,
  type AutoUpgradeOutcome,
  expectedInstalledAfterUpgrade,
  outcomeForcesInstall,
  outcomeRequiresForceInstall,
  readInstalledTypeclawVersionFromAgent,
} from '@/init/auto-upgrade'
import { resolveBaseImageVersion, resolveTypeclawSpec, typeclawCheckoutRoot } from '@/init/cli-version'
import {
  buildDockerfile,
  classifyDockerfileAppend,
  DOCKERFILE,
  ENTRYPOINT_SHIM_LABEL,
  entrypointShimHash,
} from '@/init/dockerfile'
import { ensureDepsInstalled, type EnsureDepsResult } from '@/init/ensure-deps'
import { readEnvFile } from '@/init/env-file'
import { buildGitignore, GITIGNORE_FILE } from '@/init/gitignore'
import { localSourceFingerprint, readLocalSourceStamp, writeLocalSourceStamp } from '@/init/local-source-stamp'
import { agentManifestInputs, agentManifestsChanged, writeAgentManifestStamp } from '@/init/manifest-stamp'
import { refreshPackageJson } from '@/init/packagejson'
import { reconcilePluginDeps } from '@/init/reconcile-plugin-deps'
import { linkedAgentPackageRefusal, runBunUpdate, type UpdateRunner } from '@/init/run-bun-install'
import { linkWindowsDevTypeclaw, resolveBunLinkedPackage, type RunBunLink } from '@/init/windows-dev-link'
import { runStartupMigrations } from '@/migrations'
import { SESSION_TMP_ROOT } from '@/sandbox/session-tmp'
import {
  provisionGithubCliStore,
  type GithubCliProvisionResult,
  type ProvisionGithubCliStoreOptions,
} from '@/secrets/provision-github-cli-store'
import { SecretsBackend } from '@/secrets/storage'
import { isWindows } from '@/shared'
import { hostLocaleIsCjk } from '@/shared/host-locale'
import { ensureSpotlightExclusion, spotlightWarning, type SpotlightExclusionOutcome } from '@/spotlight'
import { agentRuntimeReadsVault, reconcileTypevault } from '@/typevault/lifecycle'

import { type AgentOperationLease, type WithAgentOperationLock, withAgentOperationLock } from './agent-operation-lock'
import { acquireManagedBuildCache, type ManagedBuildCacheLease } from './build-cache'
import { COMPOSE_PROJECT } from './compose-project'
import { inspectContainerExit, sealObservedExit } from './exit-reason'
import { archiveContainerLogs, dockerLogsUnavailableWarning, type DockerLogArchiver } from './log-archive'
import { formatMemorySize, readDockerTotalMemory, resolveMemoryLimit } from './memory-limit'
import {
  decideMemoryOversubscription,
  formatOversubscriptionWarning,
  readRunningAgentMemoryClaims,
} from './memory-oversubscription'
import { CONTAINER_PORT, TUI_TOKEN_LABEL, findFreePort, isPortAllocatedError, resolveTuiToken } from './port'
import {
  buildxAvailable,
  cleanupRunCorpse,
  containerNameFromCwd,
  defaultDockerExec,
  type DockerExec,
  type DockerExecResult,
  dockerBindMount,
  dockerConfigDir,
  imageTagFromCwd,
  isContainerNameConflict,
  isGenuineMissingContainer,
  isMissingDockerCredentialHelper,
  parseContainerInspectOutput,
  sanitizeDockerConfigJson,
  sanitizeDockerStderr,
} from './shared'
import {
  buildCrashReason,
  createVerifyRunning,
  describeUnremovableContainer,
  type VerifyRunningFn,
} from './verify-running'

const PACKAGE_FILE = 'package.json'
const TYPECLAW_PACKAGE = 'typeclaw'
const DEV_SOURCE_CONTAINER_PATH = '/agent/node_modules/typeclaw'
const BUN_LOCK_FILE = 'bun.lock'
const DEPENDENCY_FILES = [PACKAGE_FILE, BUN_LOCK_FILE] as const
const ENV_FILE = '.env'
const CONTAINER_HOSTD_HOST = 'host.docker.internal'
const HOST_GATEWAY_ALIAS = `${CONTAINER_HOSTD_HOST}:host-gateway`

const MOUNT_TARGET_PREFIX = '/agent/mounts'
const HOST_FONTS_TARGET_PREFIX = '/usr/share/fonts/host'

// Only user-installed folders: macOS `/System/Library/Fonts` is licensed for
// macOS only and mostly holds system UI fonts no document needs.
export function resolveHostFontMounts({
  platform,
  home,
  exists = existsSync,
}: {
  platform: NodeJS.Platform
  home: string
  exists?: (path: string) => boolean
}): Array<{ src: string; dst: string; readonly: true }> {
  const sources: Array<[string, string]> =
    platform === 'darwin'
      ? [
          ['user', posix.join(home, 'Library', 'Fonts')],
          ['system', '/Library/Fonts'],
        ]
      : platform === 'linux'
        ? [
            ['user', posix.join(home, '.local', 'share', 'fonts')],
            ['system', '/usr/share/fonts'],
          ]
        : []
  return sources
    .filter(([, src]) => exists(src))
    .map(([name, src]) => ({ src, dst: `${HOST_FONTS_TARGET_PREFIX}-${name}`, readonly: true }))
}

export type StartPlan = {
  containerName: string
  imageTag: string
  buildContext: string
  dockerfile: string
  runArgs: string[]
  needsBuild: boolean
  hostPort: number
  tuiToken: string | null
  memoryLimitBytes: number
  mountWarnings: string[]
}

export type PlanStartOptions = {
  cwd: string
  hostPort: number
  imageExists: boolean
  forceBuild?: boolean
  hostdControl?: HostDaemonControl
  publishHost?: string
  tuiToken?: string | null
  // Defaults to `process.platform`; tests inject it to exercise the native-
  // Windows dev-source mount branch without running on a Windows host.
  platform?: NodeJS.Platform
  // POSIX identity whose ownership bind-mounted runtime writes must retain.
  // Omitted when unavailable (native Windows and unusual JS hosts).
  hostIdentity?: { uid: number; gid: number } | null
  gitIdentity?: GitIdentity | null
  // Total memory of the machine the CONTAINER runs on, used only to clamp the
  // default memory limit down when it will not fit. On macOS and Windows that
  // is the Docker VM, not the workstation, so start() reads it from the daemon
  // rather than from os.totalmem(). Omitted by callers that have no exec (and
  // by tests), in which case the default applies unclamped.
  totalMemoryBytes?: number | undefined
  hostHome?: string
}

export type HostDaemonControl = {
  url: string
  token: string
  brokerToken: string
}

// Mirrors the `register` RPC's fields minus `kind`; shared by socket and
// in-process registration so both paths record the same registry entry.
export type HostDaemonRegisterPayload = {
  containerName: string
  cwd: string
  restartToken: string
  wsHostPort: number
  portForward: PortForward
  brokerToken: string
}

// Injected only on the daemon-owned restart path (reuseCurrentHostDaemon).
// The daemon updates the container registration in-process and reports its own
// HTTP port, so restart lifecycle changes skip socket self-RPCs — those
// round-trips can time out under IPC congestion and silently drop the
// TYPECLAW_HOSTD_* env triple or leave stale broker state behind.
export type CurrentHostDaemon = {
  httpPort: number
  register: (payload: HostDaemonRegisterPayload) => Promise<{ ok: true } | { ok: false; reason: string }>
  deregister: (containerName: string) => Promise<void>
}

export type StartOptions = {
  cwd: string
  preferredHostPort: number
  forceBuild?: boolean
  // A parent live renderer must be the terminal's only cursor owner. Compose
  // disables process output so child progress and warnings cannot corrupt it.
  streamOutput?: boolean
  onWarning?: (warning: string) => void
  // Compose runs one fleet-wide check after every agent settled instead.
  skipMemoryOversubscriptionCheck?: boolean
  exec?: DockerExec
  // Test seam: allows tests to inject a deterministic port allocator. In
  // production we go through the real kernel via `findFreePort`.
  allocatePort?: (preferred: number) => Promise<number>
  cliEntry?: string
  // Hostd's supervisor restart callback already runs inside the daemon process.
  // Reusing that daemon avoids a self-shutdown when disk source has drifted.
  reuseCurrentHostDaemon?: boolean
  // Set by hostd's supervisor restart wrapper. When present, registration
  // lifecycle changes go through the daemon in-process (no socket round-trips),
  // so known-good control values and rollback survive IPC congestion.
  // See type docs.
  currentHostDaemon?: CurrentHostDaemon
  ensureDeps?: (cwd: string, opts?: { force?: boolean; refresh?: boolean }) => Promise<EnsureDepsResult>
  // Test seam for host embedding model provisioning. Production callers use
  // the file-locked host cache downloader.
  ensureModels?: () => Promise<void>
  // Test seam for the typeclaw-version auto-upgrade. Production callers omit
  // this and get the real autoUpgradeTypeclawDep (which reads the CLI's own
  // package.json). Tests inject a stub to simulate `bun -g update typeclaw`
  // having bumped the CLI without touching the agent folder.
  autoUpgrade?: (cwd: string) => Promise<AutoUpgradeOutcome>
  // Test seam for the auto-upgrade-triggered registry resolution. Defaults
  // to `bun update typeclaw --latest`. Cannot be `runBunInstall` — see the
  // module header in src/init/auto-upgrade.ts for why install doesn't move
  // an already-locked in-range dep.
  forceBunUpdate?: UpdateRunner
  // Test seam for the post-install verification. Reads the version actually
  // present in <agent>/node_modules/typeclaw/package.json after the upgrade
  // install completes. Defaults to readInstalledTypeclawVersionFromAgent.
  // Verification is mandatory: `bun update` can succeed (exit 0) but still
  // resolve to an older version than expected if the registry has issues
  // or the spec resolution surprises us; we MUST refuse to proceed to
  // refreshDockerfile in that case, otherwise the Dockerfile pins a stale
  // base image and the build either fails or runs against the wrong runtime.
  readInstalledVersion?: (cwd: string) => string | null
  // Post-`docker run` verifier. `docker run -d` returns exit 0 the moment the
  // container is created, even if its entrypoint crashes milliseconds later.
  // The default verifier polls `docker inspect` for 1.5s and converts crashes
  // (or unrecoverable daemon errors) into start failures, with the crashed
  // container's `docker logs` captured into the failure reason. Pass a custom
  // function to override the wait window or to bypass verification entirely
  // (e.g. a no-op `async () => ({ ok: true })` for unit tests that don't care).
  verifyRunning?: VerifyRunningFn
  // Test seam for the native-Windows dev-link step run before ensureDeps when a
  // local-checkout reconcile emits `link:typeclaw`. Defaults to `bun link` in
  // the checkout. Mirrors init's `runBunLink` seam.
  runBunLink?: RunBunLink
  // Defaults to `process.platform`; tests inject it to exercise the
  // native-Windows dev-link reconcile path off a non-Windows runner.
  platform?: NodeJS.Platform
  hostIdentity?: { uid: number; gid: number } | null
  // Test seam for the host-stage writable-config preflight.
  assertConfigWritable?: (cwd: string) => void
  provisionGithubCliStore?: (
    options: ProvisionGithubCliStoreOptions,
  ) => GithubCliProvisionResult | Promise<GithubCliProvisionResult>
  archiveLogs?: DockerLogArchiver
  operationLock?: WithAgentOperationLock
  operationLease?: AgentOperationLease
  buildCacheStateDir?: string
  acquireBuildCache?: typeof acquireManagedBuildCache | null
  // Test seam for the macOS Spotlight Privacy-list exclusion of the agent folder.
  excludeFromSpotlight?: (cwd: string) => Promise<SpotlightExclusionOutcome>
  // An image restart built while the old container still ran. Used in place of
  // the build only when the Dockerfile this start rendered is identical to the
  // one it was built from; any drift (config edited, a newer in-range version
  // installed) builds here as before.
  preparedImage?: PreparedImage
}

export type PreparedImage = { tag: string; dockerfile: string }

export type HostDaemonStatus =
  | { state: 'registered' }
  | { state: 'unavailable'; reason: string }
  | { state: 'disabled' }

export type StartResult =
  | {
      ok: true
      plan: StartPlan
      containerId: string
      built: boolean
      hostPort: number
      tuiToken: string | null
      hostd: HostDaemonStatus
      // True when the container was already running and start() became a no-op.
      // Callers that want to distinguish "I just launched it" from "it was up
      // already" (CLI output, compose summaries) gate on this flag. False on
      // every fresh launch, including post-stale-corpse archival and ID-keyed
      // non-force removal — that path rebuilds the container from scratch.
      alreadyRunning: boolean
      autoUpgrade: AutoUpgradeOutcome
      // npm plugins dropped this start because their package 404s in the
      // registry. Non-fatal by design: a typo'd or unpublished plugin warns
      // instead of blocking the launch.
      skippedPlugins: string[]
      // Non-fatal warnings from docker.file.append: unsafe lines stripped from
      // the generated Dockerfile, plus warn-but-allow lines (curl|bash, remote
      // ADD). Surfaced by the CLI so a stripped line is never a silent no-op.
      dockerfileWarnings: string[]
    }
  | { ok: false; reason: string }

export async function start(options: StartOptions): Promise<StartResult> {
  const operationLock = options.operationLock ?? withAgentOperationLock
  try {
    const locked = await operationLock(
      { agentDir: options.cwd, operation: 'start', lease: options.operationLease },
      async () => await runStart(options),
    )
    return locked.ok ? locked.value : { ok: false, reason: locked.reason }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

async function runStart({
  cwd,
  preferredHostPort,
  forceBuild = false,
  streamOutput = true,
  onWarning,
  skipMemoryOversubscriptionCheck = false,
  exec = defaultDockerExec,
  allocatePort = findFreePort,
  cliEntry,
  reuseCurrentHostDaemon = false,
  currentHostDaemon,
  ensureDeps = (dir, opts) => ensureDepsInstalled({ cwd: dir, ...opts }),
  ensureModels = ensureHostModels,
  autoUpgrade = (dir) => autoUpgradeTypeclawDep({ cwd: dir, localSpec: resolveTypeclawSpec(dir) }),
  forceBunUpdate = runBunUpdate,
  readInstalledVersion = readInstalledTypeclawVersionFromAgent,
  verifyRunning = createVerifyRunning({ exec }),
  runBunLink,
  platform = process.platform,
  hostIdentity = currentHostIdentity(),
  assertConfigWritable = assertAgentConfigWritable,
  provisionGithubCliStore: provisionGithubCliStoreForAgent = provisionGithubCliStore,
  archiveLogs = archiveContainerLogs,
  buildCacheStateDir,
  acquireBuildCache = acquireManagedBuildCache,
  excludeFromSpotlight = (dir) => ensureSpotlightExclusion(dir, { platform }),
  preparedImage,
}: StartOptions): Promise<StartResult> {
  try {
    const containerName = containerNameFromCwd(cwd)
    const imageTagValue = imageTagFromCwd(cwd)
    const archiveBeforeRemove = async (containerId: string) => {
      const exit = await inspectContainerExit(exec, containerId)
      const archive = await archiveLogs({
        agentDir: cwd,
        containerId,
        retentionDays: (await loadTypeclawConfig(cwd)).logs.retentionDays,
      })
      if (!archive.ok && archive.kind === 'failed') return { ok: false as const, reason: archive.reason }
      if (exit?.kind === 'stopped') await sealObservedExit(cwd, exit, archive.ok ? archive.path : null, 'start')
      // Dispatch on the callback, NOT on streamOutput. `streamOutput` defaults
      // to true, and standalone start/restart both stream Docker build output
      // AND pass a collector so they can render warnings after their spinner
      // settles; keying on streamOutput writes under the live spinner and
      // leaves that collector empty. stderr stays the no-callback fallback.
      if (!archive.ok) {
        const warning = dockerLogsUnavailableWarning(containerId)
        if (onWarning !== undefined) onWarning(warning)
        else if (streamOutput) process.stderr.write(`${warning}\n`)
      }
      if (exit?.kind === 'stopped' && exit.reason !== null) {
        if (onWarning !== undefined) onWarning(exit.reason)
        else if (streamOutput) process.stderr.write(`typeclaw: ${exit.reason}\n`)
      }
      return { ok: true as const }
    }

    // Probe container state BEFORE refreshing Dockerfile/.gitignore: when the
    // container is already running, start() is a no-op and must not produce
    // side effects (template writes, .gitignore commits, package.json migration)
    // that would surprise a user invoking `compose start` against a partially-up
    // tree.
    let state = await inspectContainer(exec, containerName)

    // Bound gc/repack memory even when start() is an already-running no-op below:
    // the running agent's backup keeps committing, so it must not keep using the
    // unbounded Git defaults until a full stop/restart. This is a machine-local
    // `git config` write (never committed, no template/side effect), so unlike the
    // Dockerfile/.gitignore/package.json refreshes it is safe before the running
    // return — no surprise for `compose start` against a partially-up tree.
    await applyBoundGcConfig(cwd)
    // Same machine-local category: runtime commits read this config through the
    // /agent bind mount, so a filled-in identity also unblocks a running agent.
    await ensureGitIdentity(cwd)

    if (state.kind === 'malformed') {
      return {
        ok: false,
        reason: `docker inspect returned malformed container identity/state (${state.reason}); preserving container ${containerName} and its logs.`,
      }
    }

    if (state.kind === 'indeterminate') {
      return {
        ok: false,
        reason: `Docker state could not be determined for container ${containerName}; TypeClaw is refusing to migrate or launch while the container may be live. Resolve Docker access and retry. ${state.reason}`,
      }
    }

    if (state.kind === 'present' && state.running) {
      return await reportAlreadyRunning(exec, cwd, containerName)
    }

    assertConfigWritable(cwd)

    const agentMessengerPolicy = resolveAgentMessengerConfigPolicy(cwd)
    state = await inspectContainer(exec, containerName)
    if (state.kind === 'malformed') {
      return {
        ok: false,
        reason: `docker inspect returned malformed container identity/state (${state.reason}); preserving container ${containerName} and its logs.`,
      }
    }
    if (state.kind === 'indeterminate') {
      return {
        ok: false,
        reason: `Docker state could not be determined for container ${containerName}; TypeClaw is refusing to migrate or launch while the container may be live. Resolve Docker access and retry. ${state.reason}`,
      }
    }
    if (state.kind === 'present' && state.running) {
      return {
        ok: false,
        reason: `Container ${containerName} became running during start preflight; refusing to migrate agent-messenger credentials or launch a replacement.`,
      }
    }

    // A leftover recovery whose held-back bytes are unknown restores the last
    // checked config; launching on it would apply stale remotes and identity
    // while the operator's edit is silently gone, so this start stops and says so.
    let restored: string[]
    try {
      restored = settleLeftoverConfigRecoverySync(cwd)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    if (restored.length > 0) return { ok: false, reason: restored.map(leftoverRecoveryNotice).join(' ') }
    const githubCliConfig = await loadTypeclawConfig(cwd)
    // The container is confirmed down here, so no sandbox holds the read-only
    // .git/config bind that git's rename-based config writes below would detach.
    if (!(await syncConfiguredGitIdentity(cwd, githubCliConfig.git.user))) {
      const warning =
        'typeclaw: could not copy typeclaw.json#git.user into the agent repo, or a repo-level override such as config.worktree still shadows it; the container still uses git.user.'
      if (streamOutput) process.stderr.write(`${warning}\n`)
      else onWarning?.(warning)
    }
    const remotesSync = await syncConfiguredGitRemotes(cwd, githubCliConfig.git.remotes)
    if (remotesSync.failed !== undefined) {
      return {
        ok: false,
        reason: `${remotesSync.failed}, so start stopped rather than let backups push to the previous destination. If no git process is running, remove a stale .git/config.lock in the agent folder, then run typeclaw start again.`,
      }
    }
    for (const problem of remotesSync.warnings) {
      const warning = `typeclaw: ${problem}.`
      if (streamOutput) process.stderr.write(`${warning}\n`)
      else onWarning?.(warning)
    }
    // Never fatal: a missing or broken private Spotlight API only costs the
    // operator a warning with the manual Privacy-list fix. Dispatch on the
    // callback so standalone start/restart render it after their spinner.
    const spotlightNotice = spotlightWarning(cwd, await excludeFromSpotlight(cwd))
    if (spotlightNotice !== null) {
      if (onWarning !== undefined) onWarning(spotlightNotice)
      else if (streamOutput) process.stderr.write(`${spotlightNotice}\n`)
    }

    if (agentMessengerPolicy.migrate) {
      const agentMessengerMigration = await migrateAgentMessengerConfigDir(cwd)
      if (!agentMessengerMigration.ok) return { ok: false, reason: agentMessengerMigration.reason }
    }

    // TypeClaw owns Dockerfile, .gitignore, and the bun-workspaces shape of
    // package.json. Refresh them from the current CLI templates on every fresh
    // start (not just --build) so version drift between the agent folder and
    // the CLI is corrected automatically. The Dockerfile is gitignored
    // (regenerated on every start, never tracked), so only .gitignore and the
    // package.json migration land in git. The package.json migration is
    // one-shot and idempotent — once `workspaces` is set, refreshPackageJson
    // is a no-op, so users who never edit their agent folder pay zero cost on
    // subsequent starts and users who customized `workspaces` are not clobbered.
    //
    // typeclaw.json migration is NOT triggered explicitly here — it follows
    // the disk rewrite via persistMigratedConfig (src/config/config.ts), so
    // every entry point that reads typeclaw.json (host CLI, hostd daemon,
    // container runtime) also produces the commit. start() therefore only
    // needs to orchestrate the .gitignore / package.json side; the
    // refreshGitignore call below reads typeclaw.json and will incidentally
    // trigger the migration commit if the file was legacy.
    await refreshGitignore(cwd)
    // Machine-local `git config` that bounds gc/repack memory on the agent repo.
    // Runs alongside the other managed-file refreshes; not committed (local scope).
    await applyBoundGcConfig(cwd)
    // Before anything writes the manifest (this refresh, plugin reconcile,
    // auto-upgrade), so a linked entry is never written through.
    const linkedPackage = linkedAgentPackageRefusal(cwd)
    if (linkedPackage !== undefined) return { ok: false, reason: linkedPackage }
    const pkgRefresh = await refreshPackageJson(cwd)
    const { untracked } = await untrackTrulyIgnoredFiles(cwd, (await loadTypeclawConfig(cwd)).git.ignore.append)
    if (untracked.length > 0) {
      await commitGitignoreWithUntracks(cwd, GITIGNORE_FILE, untracked, 'Untrack newly-ignored files')
    } else {
      await commitSystemFile(cwd, GITIGNORE_FILE, 'Update .gitignore')
    }
    if (pkgRefresh.changed) {
      await commitSystemFile(cwd, pkgRefresh.files, 'Enable bun workspaces (packages/*)')
    }

    // Align the agent's typeclaw dep with the global CLI version BEFORE
    // ensureDeps runs. The classic regression this prevents: `bun -g update
    // typeclaw` bumps the global CLI but the agent's node_modules/typeclaw
    // stays pinned to whatever was installed at init time. refreshDockerfile
    // then pins FROM ghcr/typeclaw-base:<old-version> and the docker build
    // either fails (image never published) or runs against a stale runtime.
    //
    // We use `bun update typeclaw --latest` (NOT `bun install`) because plain
    // install honors the lockfile and is a no-op when the lockfile already
    // satisfies the declared spec — which is the canonical regression case
    // (lockfile pins 0.1.0, spec says ^0.1.0, CLI is 0.1.2; install does
    // nothing, update force-resolves to 0.1.2).
    //
    // After the update we MUST verify the installed version actually matches
    // the upgrade target. `bun update` can exit 0 but resolve to a stale
    // version (registry hiccups, surprising spec resolution). If verification
    // fails we abort before refreshDockerfile so we never pin a stale base
    // image to a fresh container build.
    const upgrade = await autoUpgrade(cwd)
    const upgradeCommitMessage = commitMessageForAutoUpgrade(upgrade)
    // Any agent on a `link:typeclaw` spec (native-Windows dev) needs the
    // checkout registered with `bun link` BEFORE ensureDeps, exactly as init's
    // maybeLinkWindowsDevTypeclaw does — otherwise bun can't resolve the link:
    // spec. We gate on the EFFECTIVE on-disk spec, not the transition outcome:
    // a prior start that wrote `link:` but failed/interrupted before
    // registering would otherwise leave the next start (which sees the spec
    // already local → skipped-dev-mode) reaching ensureDeps unregistered.
    // `bun link` is idempotent, so re-running it on every link: start is safe
    // and self-heals that gap. No-op off Windows (linkWindowsDevTypeclaw → null).
    // True when this is a native-Windows agent on a `link:typeclaw` spec, after
    // (re)registering its checkout. Forces ensureDeps below: ensureDeps' drift
    // detector only looks for MISSING dep names, so a stale npm-installed
    // node_modules/typeclaw left by an interrupted relink would make it skip the
    // install and leave the agent on the old runtime. Forcing materializes the
    // link. Off Windows / non-link specs this stays false.
    let registeredWindowsLink = false
    if ((await readTypeclawDepSpec(cwd))?.startsWith('link:') === true) {
      const checkout = typeclawCheckoutRoot()
      if (checkout !== null) {
        const linked = await linkWindowsDevTypeclaw(checkout, {
          platform,
          ...(runBunLink !== undefined ? { runBunLink } : {}),
        })
        registeredWindowsLink = linked !== null
      }
    }
    if (outcomeForcesInstall(upgrade)) {
      const forced = await forceBunUpdate(cwd, 'typeclaw')
      if (!forced.ok) {
        return { ok: false, reason: `typeclaw auto-upgrade install failed: ${forced.reason}` }
      }
      const expected = expectedInstalledAfterUpgrade(upgrade)
      const installedAfter = readInstalledVersion(cwd)
      if (expected !== null && (installedAfter === null || !installedReachesTarget(installedAfter, expected))) {
        return {
          ok: false,
          reason: `typeclaw auto-upgrade verification failed: bun update reported success but <agent>/node_modules/typeclaw is ${installedAfter ?? 'missing'} (expected >= ${expected}). Refusing to build a Docker image against a stale runtime.`,
        }
      }
    }

    // Run `bun install` BEFORE the dependency-drift commit so the lockfile
    // changes the install produces are caught by the same commit. Without
    // this, upgrading the typeclaw CLI to a version that adds a new dep
    // (e.g. a new transitive dep that needs hoisting) leaves the agent's
    // node_modules/ partially populated. The container then crashes with
    // `Cannot find package 'x'` because the agent folder is bind-mounted into
    // /agent and the container has no node_modules of its own.
    //
    // `--build` with typeclaw declared via a local link keeps its full
    // `--force` reinstall. Registry-spec users skip that path because their
    // install is already cache-correct.

    // Materialize typeclaw.json#plugins into package.json BEFORE ensureDeps so
    // the drift detector below sees the newly-written deps as missing and
    // installs them in the same pass. This makes the plugin list a single
    // source of truth: the user edits typeclaw.json and never touches
    // package.json. The agent cannot abuse this to load arbitrary plugin code —
    // the security plugin's `pluginAddition` guard gates writes to the plugins
    // field at owner/trusted trust, so by the time this host-side step runs the
    // field is trustworthy by construction.
    const pluginReconcile = await reconcilePluginDeps({
      cwd,
      plugins: withDefaultPlugins((await loadTypeclawConfig(cwd)).plugins),
    }).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }) as const)
    if ('error' in pluginReconcile) {
      return { ok: false, reason: `plugin dependency reconcile failed: ${pluginReconcile.error}` }
    }

    // Force install when reconcile rewrote package.json. ensureDeps' drift
    // detector only checks for MISSING dependency names, so a managed plugin's
    // version bump (dir already present) or a removal (stale dir left behind)
    // would otherwise leave bun.lock/node_modules out of sync with the
    // reconciled package.json.
    //
    // A `file:` dep is a snapshot copy taken at install time, so pulling or
    // editing the checkout leaves the agent running old code until something
    // re-copies it. Fingerprint the checkout and run a plain install only when
    // it moved since the last install, so routine restarts stay fast. A plain
    // install already re-copies `file:` deps; `--force` would re-install every
    // package, which made a fleet `compose restart` after a pull several times
    // slower.
    const staleLocalFingerprint = await staleLocalTypeclawCopyFingerprint(cwd)
    const forceDepsReinstall =
      (forceBuild && (await hasLocallyLinkedTypeclawDep(cwd))) ||
      pluginReconcile.changed ||
      outcomeRequiresForceInstall(upgrade) ||
      registeredWindowsLink
    // A workspace-only change (a new package under packages/, a dependency of
    // one) adds no missing root dependency, so a restart refreshes the install
    // whenever the agent package's manifests changed since the last start.
    const manifestInputsBefore = await agentManifestInputs(cwd)
    const manifestsChanged = await agentManifestsChanged(cwd, manifestInputsBefore)
    const deps = await ensureDeps(cwd, {
      force: forceDepsReinstall,
      ...((staleLocalFingerprint !== null || manifestsChanged) && !forceDepsReinstall ? { refresh: true } : {}),
    })
    if (!deps.ok) {
      return { ok: false, reason: `dependency install failed: ${deps.reason}` }
    }
    if (staleLocalFingerprint !== null) await writeLocalSourceStamp(cwd, staleLocalFingerprint)
    // Only an install that ran records the manifests it read. A skipped install
    // or a manifest edited while Bun ran leaves the stamp as it was, so the next
    // restart installs again.
    if (deps.installed && (await agentManifestInputs(cwd)) === manifestInputsBefore)
      await writeAgentManifestStamp(cwd, manifestInputsBefore)
    await commitSystemFile(cwd, DEPENDENCY_FILES, upgradeCommitMessage ?? 'Update dependencies')
    // After the install, so the runtime check sees the TypeClaw the container
    // will load, and before anything else touches secrets.json, so the GitHub
    // CLI housekeeping below works on whichever store this start settles on.
    // The config is read again: the install can take long enough for an operator
    // to change typevault or githubCli, and the housekeeping must follow that.
    const credentialConfig = await loadTypeclawConfig(cwd)
    // A legacy auth.json becomes secrets.json first, so the vault takes the
    // agent's real credentials instead of an empty store. compose start reaches
    // each agent only through here, never through the CLI entry's own pass.
    runStartupMigrations(cwd, (message) => {
      const warning = `typeclaw: ${message}`
      if (streamOutput) process.stderr.write(`${warning}\n`)
      else onWarning?.(warning)
    })
    // An auth.json still here means the import above failed. Until it succeeds,
    // nothing may write credentials into secrets.json: sealing it into the vault
    // would hide auth.json from the next import, and a refreshed GitHub CLI store
    // would turn a transient failure into a lasting conflict. Disabling the vault
    // only restores secrets.json, so it still runs.
    const legacyImportPending = existsSync(join(cwd, 'auth.json'))
    const typevaultReconcile =
      legacyImportPending && credentialConfig.typevault.enabled
        ? ({
            action: 'skipped',
            warning:
              'auth.json could not be imported into secrets.json (see the migration warning above), so the vault was left as it is. Resolve it and run typeclaw start again.',
          } as const)
        : await reconcileTypevault(cwd, credentialConfig.typevault.enabled, {
            runtimeReadsVault: agentRuntimeReadsVault(cwd),
          })
    if (typevaultReconcile.action === 'refused') return { ok: false, reason: `TypeVault: ${typevaultReconcile.reason}` }
    if (typevaultReconcile.action === 'skipped') {
      const warning = `TypeVault: ${typevaultReconcile.warning}`
      if (streamOutput) process.stderr.write(`${warning}\n`)
      else onWarning?.(warning)
    }
    if (!credentialConfig.githubCli.importHostAuth) {
      const removalFailure = removeGithubCliStore(cwd)
      if (removalFailure !== null) return { ok: false, reason: removalFailure }
    }
    if (legacyImportPending && credentialConfig.githubCli.importHostAuth) {
      const warning =
        'typeclaw: the host GitHub CLI login was not copied into secrets.json while auth.json is still unimported; it is copied on the first start after the import succeeds.'
      if (streamOutput) process.stderr.write(`${warning}\n`)
      else onWarning?.(warning)
    }
    const githubCliWarning =
      credentialConfig.githubCli.importHostAuth && !legacyImportPending
        ? await refreshGithubCliStore(
            cwd,
            resolveGithubCliDeniedRoots(cwd, credentialConfig),
            provisionGithubCliStoreForAgent,
          )
        : null
    if (githubCliWarning !== null) {
      if (streamOutput) process.stderr.write(githubCliWarning)
      else onWarning?.(githubCliWarning.trim())
    }
    // Probe buildx up front so the Dockerfile we write matches the builder we
    // will use. buildx present -> emit the BuildKit Dockerfile and build with
    // `docker buildx build` (fast, cache mounts honored). buildx absent -> emit
    // the BuildKit-stripped variant and fall back to legacy `docker build`, so
    // `typeclaw start` still succeeds (just without cross-build apt/bun caches).
    const hasBuildx = await buildxAvailable(exec)
    // Dockerfile refresh AFTER ensureDeps so the version pin in the FROM
    // line resolves against the agent's installed node_modules/typeclaw —
    // ensures the base image's CLI version matches the runtime the
    // container will actually load.
    const dockerfileRefresh = await refreshDockerfile(cwd, { buildKit: hasBuildx })

    // The container embedder runs with local_files_only, so the model must
    // already be on the host's ~/.typeclaw/models cache before the container
    // boots. Kick the download off here (idempotent + file-locked) so it
    // overlaps the docker build, then await it just before `docker run`. The
    // `.catch` swallow only keeps an early return between here and the await
    // from logging an unhandled rejection; the real error is surfaced below.
    const modelsReady = ensureModels()
    modelsReady.catch(() => {})

    if (state.kind === 'present') {
      // Setup above can take long enough for the historical stopped state to
      // change. Re-probe immediately before archival/removal and route through
      // the same ID-keyed, non-force cleanup used by failed docker-run paths.
      // A container that became running is preserved, while a successful rm is
      // still followed by waitForRemoval before reusing the name.
      const cleanup = await cleanupRunCorpse(exec, containerName, archiveBeforeRemove)
      if (typeof cleanup === 'object') {
        return {
          ok: false,
          reason: `Could not archive logs for the stale container: ${cleanup.archiveFailed}. Preserving the Docker container as the source of truth.`,
        }
      }
      if (cleanup === 'running') {
        return {
          ok: false,
          reason: `Container ${containerName} became running during start preflight; preserving it and refusing to launch a replacement.`,
        }
      }
      if (cleanup === 'stuck') {
        const reason = `Container ${containerName} could not be safely inspected or removed; preserving it and refusing to docker run --name to avoid a conflict.`
        const diagnosis = await describeUnremovableContainer(exec, state.containerId)
        return {
          ok: false,
          reason: diagnosis === null ? reason : `${reason} ${diagnosis}`,
        }
      }
    }

    const previousImageId = await inspectImageId(exec, imageTagValue)
    const staleEntrypoint =
      previousImageId !== null && (await inspectImageEntrypointShim(exec, imageTagValue)) !== entrypointShimHash()

    // First attempt uses the user's preferred host port (8973 by default, or
    // whatever they passed via --port / typeclaw.json). If it's already bound
    // we fall through to a kernel-assigned ephemeral port. The container's
    // internal port stays fixed at CONTAINER_PORT regardless.
    let hostPort = await allocatePort(preferredHostPort)

    // Register AFTER port allocation so the daemon's portbroker has the right
    // wsHostPort. Re-register on TOCTOU retry below if the port changes.
    let hostd: PreparedHostDaemonStatus = cliEntry
      ? await registerWithDaemon({ cwd, containerName, cliEntry, hostPort, reuseCurrentHostDaemon, currentHostDaemon })
      : { state: 'disabled' as const }
    let hostdControl = hostd.state === 'registered' ? hostd.control : undefined

    const publishHost = await resolvePublishHost(exec)
    const tuiToken = randomBytes(32).toString('base64url')
    const totalMemoryBytes = await readDockerTotalMemory(exec)
    let plan = await planStart({
      cwd,
      hostPort,
      imageExists: previousImageId !== null,
      forceBuild: forceBuild || dockerfileRefresh.changed || staleEntrypoint,
      hostdControl,
      publishHost,
      tuiToken,
      platform,
      hostIdentity,
      totalMemoryBytes,
    })

    for (const warning of plan.mountWarnings) {
      if (onWarning !== undefined) onWarning(warning)
      else if (streamOutput) process.stderr.write(`typeclaw: warning: ${warning}\n`)
    }

    if (!skipMemoryOversubscriptionCheck) {
      await warnOnMemoryOversubscription({
        exec,
        containerName,
        memoryLimitBytes: plan.memoryLimitBytes,
        totalMemoryBytes,
        onWarning,
        streamOutput,
      })
    }

    // Retag only here, after the install succeeded, so an aborted start never
    // leaves the agent's tag on a base newer than its installed runtime.
    let built =
      plan.needsBuild &&
      preparedImage?.dockerfile === dockerfileRefresh.content &&
      (await exec(['image', 'tag', preparedImage.tag, plan.imageTag])).exitCode === 0
    if (plan.needsBuild && !built) {
      const buildWarning = (warning: string): void => {
        if (streamOutput) process.stderr.write(`typeclaw: ${warning}\n`)
        else onWarning?.(warning)
      }
      const protection = await protectImageForRebuild(exec, plan.imageTag, previousImageId)
      if (protection.warning !== null) {
        if (streamOutput) process.stderr.write(`typeclaw: ${protection.warning}\n`)
        else onWarning?.(protection.warning)
      }

      let buildResult: Awaited<ReturnType<typeof runImageBuild>>
      try {
        buildResult = await runImageBuild({
          exec,
          cwd,
          cacheScope: containerName,
          imageTag: plan.imageTag,
          buildContext: plan.buildContext,
          writeLegacyDockerfile: () => refreshDockerfile(cwd, { buildKit: false }),
          hasBuildx,
          acquireBuildCache,
          buildCacheStateDir,
          streamOutput,
          onWarning: buildWarning,
        })
      } finally {
        if (protection.tag !== null) {
          const releaseWarning = await releaseImageProtection(exec, protection.tag)
          if (releaseWarning !== null) {
            if (streamOutput) process.stderr.write(`typeclaw: ${releaseWarning}\n`)
            else onWarning?.(releaseWarning)
          }
        }
      }
      if (!buildResult.ok) {
        await cleanupHostDaemonRegistration(containerName, hostd)
        const retryDetail = buildResult.credentialHelperRetried
          ? ' The build was also retried without the configured Docker credential helper.'
          : ''
        const detail = streamOutput
          ? ''
          : ` (exit code ${buildResult.exitCode}). Run \`typeclaw start --build\` from this agent directory to view the full build output.${retryDetail}`
        return { ok: false, reason: `docker build failed${detail}` }
      }
      built = true
    }

    try {
      await modelsReady
    } catch (error) {
      await cleanupHostDaemonRegistration(containerName, hostd)
      return {
        ok: false,
        reason: `embedding model unavailable; ensure network access on first start or a populated model cache: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    // The build and model provisioning above can outlive a hostd registration.
    // Refresh both the registry entry and the launch plan at the run boundary:
    // a broker restart may have invalidated the initial control tokens while
    // those pre-run steps were in flight. Keep that early registration because
    // it remains the cleanup target for build/model failures.
    const initialHostd = hostd
    try {
      if (cliEntry) {
        const refreshedHostd = await registerWithDaemon({
          cwd,
          containerName,
          cliEntry,
          hostPort,
          reuseCurrentHostDaemon,
          currentHostDaemon,
        })
        if (refreshedHostd.state !== 'registered') {
          await cleanupHostDaemonRegistration(containerName, initialHostd)
        }
        hostd = refreshedHostd
        hostdControl = refreshedHostd.state === 'registered' ? refreshedHostd.control : undefined
        plan = await planStart({
          cwd,
          hostPort,
          imageExists: true,
          forceBuild: false,
          hostdControl,
          publishHost,
          tuiToken,
          platform,
          hostIdentity,
          totalMemoryBytes,
        })
      }
    } catch (error) {
      await cleanupHostDaemonRegistration(containerName, hostd.state === 'registered' ? hostd : initialHostd)
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }

    let run = await execRunWithConflictRetry(exec, plan.runArgs, cwd, containerName, archiveBeforeRemove)

    // TOCTOU: another process may have grabbed the port between our probe and
    // `docker run`, or the kernel-assigned port may itself have been claimed.
    // Treat docker as the authority and retry once with a fresh ephemeral port.
    // Skip rebuild on retry: the image is already on disk from the first attempt.
    // Re-register so the daemon's broker resolver returns the new port.
    //
    // Failed `docker run -p` calls can leave a created-but-not-running
    // container record behind: depending on daemon version, Docker creates
    // the container before binding the port, so the bind failure aborts
    // start but leaves the corpse holding the name. The port-TOCTOU retry
    // would then re-run `docker run --name <same>` and hit a name conflict
    // against that corpse. Clean it up before the retry so the new run sees
    // a free name. cleanupRunCorpse is safe: it only targets a freshly-inspected
    // non-running ID and uses non-force removal, so Docker rejects a running race.
    if (run.exitCode !== 0 && isPortAllocatedError(run.stderr)) {
      const cleanup = await cleanupRunCorpse(exec, containerName, archiveBeforeRemove)
      if (typeof cleanup === 'object') {
        await cleanupHostDaemonRegistration(containerName, hostd)
        return {
          ok: false,
          reason: `docker run failed (${sanitizeDockerStderr(run.stderr) || 'port bind'}) and its container logs could not be archived: ${cleanup.archiveFailed}. Preserving the failed-run container.`,
        }
      }
      if (cleanup === 'running') {
        await cleanupHostDaemonRegistration(containerName, hostd)
        return {
          ok: false,
          reason: `docker run failed (port bind) but cleanup found ${containerName} now running — refusing to retry against a live container.`,
        }
      }
      if (cleanup === 'stuck') {
        await cleanupHostDaemonRegistration(containerName, hostd)
        return {
          ok: false,
          reason: `docker run failed (${sanitizeDockerStderr(run.stderr) || 'port bind'}) and the failed-run corpse for ${containerName} did not disappear within 10s; refusing to retry.`,
        }
      }
      hostPort = await allocatePort(0)
      if (cliEntry) {
        const previousHostd = hostd
        const retriedHostd = await registerWithDaemon({
          cwd,
          containerName,
          cliEntry,
          hostPort,
          reuseCurrentHostDaemon,
          currentHostDaemon,
        })
        if (retriedHostd.state !== 'registered') {
          await cleanupHostDaemonRegistration(containerName, previousHostd)
        }
        hostd = retriedHostd
        hostdControl = retriedHostd.state === 'registered' ? retriedHostd.control : undefined
      }
      plan = await planStart({
        cwd,
        hostPort,
        imageExists: true,
        forceBuild: false,
        hostdControl,
        publishHost,
        tuiToken,
        platform,
        // Every replan must carry the daemon total. planStart resolves the
        // memory limit from it, so dropping it here silently replaces a
        // clamped limit with the unconditional default right before
        // `docker run` — the launch would exceed what the VM can honor while
        // the already-emitted warning still described the clamped figure.
        totalMemoryBytes,
      })
      run = await execRunWithConflictRetry(exec, plan.runArgs, cwd, containerName, archiveBeforeRemove)
    }

    if (run.exitCode !== 0) {
      await cleanupHostDaemonRegistration(containerName, hostd)
      return { ok: false, reason: `docker run failed: ${sanitizeDockerStderr(run.stderr) || 'no stderr'}` }
    }

    const containerId = run.stdout.trim()

    const verification = await verifyRunning(containerName)
    if (!verification.ok) {
      await cleanupHostDaemonRegistration(containerName, hostd)
      return { ok: false, reason: buildCrashReason(containerName, verification) }
    }

    return {
      ok: true,
      plan,
      containerId,
      built,
      hostPort,
      tuiToken,
      hostd: stripHostDaemonControl(hostd),
      alreadyRunning: false,
      autoUpgrade: upgrade,
      skippedPlugins: pluginReconcile.skipped,
      dockerfileWarnings: dockerfileRefresh.warnings,
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

async function refreshGithubCliStore(
  agentDir: string,
  deniedRoots: readonly string[],
  provision: (options: ProvisionGithubCliStoreOptions) => GithubCliProvisionResult | Promise<GithubCliProvisionResult>,
): Promise<string | null> {
  let refreshed = false
  try {
    refreshed = (await provision({ agentDir, deniedRoots })).ok
  } catch {
    refreshed = false
  }
  if (refreshed) return null

  // Only a failure that leaves an EXISTING store to go stale is worth an
  // operator warning; with no store nothing regressed. This credential is
  // OPTIONAL — authenticated `git push` and PR review ride the agent's own
  // per-repo App token (`github.resolveTokenForRepo`, injected via GIT_ASKPASS
  // by `github-cli-auth` and the backup runner), and the host store only backs
  // `gh` invocations the broker cannot scope to a literal owner/repo. Warning
  // unconditionally told every agent to run `gh auth login` for a capability
  // most never use, citing a persisted store that did not exist.
  if (!hasPersistedGithubCliStore(agentDir)) return null

  return (
    'typeclaw: warning: Could not refresh GitHub CLI credentials from the host. ' +
    'Keeping the previously persisted credential store. Run `gh auth login --hostname github.com` on the host, ' +
    'then restart TypeClaw.\n'
  )
}

// Without opt-in, a store persisted by an earlier start (when copying was
// unconditional) still carries the operator's identity. The container exports
// whatever store secrets.json holds, so a failed removal must stop the launch
// rather than run the agent as the operator.
function removeGithubCliStore(agentDir: string): string | null {
  try {
    new SecretsBackend(join(agentDir, 'secrets.json')).removeGithubCliSync()
    return null
  } catch {
    return (
      'Could not remove the host GitHub CLI credential from secrets.json (githubCli.importHostAuth is off). ' +
      'Delete the `githubCli` entry from secrets.json by hand, or fix the file if it is malformed, then run typeclaw start again.'
    )
  }
}

// An unreadable or malformed secrets.json cannot prove the store is absent, so
// it takes the warning — silence is reserved for a confirmed no-store agent.
function hasPersistedGithubCliStore(agentDir: string): boolean {
  try {
    return new SecretsBackend(join(agentDir, 'secrets.json')).tryReadGithubCliSync() !== undefined
  } catch {
    return true
  }
}

function resolveGithubCliDeniedRoots(cwd: string, config: Config): string[] {
  return [
    realpathSync(cwd),
    ...config.mounts.filter((mount) => !mount.readOnly).map((mount) => expandMountPath(mount.path, cwd)),
  ]
}

function commitMessageForAutoUpgrade(outcome: AutoUpgradeOutcome): string | null {
  if (outcome.kind === 'spec-rewritten') return `Upgrade typeclaw to ${outcome.to}`
  if (outcome.kind === 'reinstall-needed') return `Upgrade typeclaw to ${outcome.to}`
  if (outcome.kind === 'relinked-to-local') return `Link typeclaw to local checkout (${outcome.to})`
  return null
}

function installedReachesTarget(installed: string, target: string): boolean {
  const ai = installed.match(/^(\d+)\.(\d+)\.(\d+)$/)
  const at = target.match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!ai || !at) return false
  for (let i = 1; i <= 3; i++) {
    const a = Number.parseInt(ai[i]!, 10)
    const t = Number.parseInt(at[i]!, 10)
    if (a !== t) return a > t
  }
  return true
}

function currentHostIdentity(): { uid: number; gid: number } | null {
  if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return null
  return { uid: process.getuid(), gid: process.getgid() }
}

function assertAgentConfigWritable(cwd: string): void {
  const configPath = join(cwd, 'typeclaw.json')
  if (!existsSync(configPath)) return
  try {
    accessSync(configPath, fsConstants.R_OK | fsConstants.W_OK)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `typeclaw.json is not writable by the current host user: ${configPath}. ` +
        `Inspect ownership with \`ls -ln "${configPath}"\` and run \`typeclaw doctor\` for repair guidance. ${detail}`,
    )
  }
}

export async function planStart({
  cwd,
  hostPort,
  imageExists,
  forceBuild = false,
  hostdControl,
  publishHost = '127.0.0.1',
  tuiToken = null,
  platform = process.platform,
  hostIdentity = currentHostIdentity(),
  gitIdentity,
  totalMemoryBytes,
  hostHome = homedir(),
}: PlanStartOptions): Promise<StartPlan> {
  const containerName = containerNameFromCwd(cwd)
  const imageTag = imageTagFromCwd(cwd)

  const devSourcePath = await detectDevSource(cwd)
  const cfg = await loadTypeclawConfig(cwd)
  const mounts = cfg.mounts
  const memoryLimit = resolveMemoryLimit({ totalMemoryBytes })
  const memoryLimitArg = formatMemorySize(memoryLimit.bytes)

  // No `--rm`: a crashed container's logs MUST survive past exit. Lifecycle
  // cleanup archives them under host-stage <agent>/.typeclaw/logs/ before
  // removing the container, so restart preserves diagnostics without leaving
  // a name-blocking corpse in Docker.
  //
  // `--shm-size=2g` is mandatory for the bundled Chrome (agent-browser) to
  // survive heavy pages. Docker's default /dev/shm is 64MB; Chrome uses
  // shared memory for the renderer process and silently crashes mid-load
  // on any site with a large DOM or non-trivial WebGL. The crash surfaces
  // as a blank page or "target closed" with no clear cause — easy to
  // misattribute to bot detection. 2g matches the Playwright/Puppeteer
  // canonical recommendation and is a memory cap, not an allocation (only
  // used pages count against the host).
  // `--init` puts Docker's bundled `docker-init` (tini) at PID 1 and demotes
  // the entrypoint shim to PID 2. It is load-bearing, not hygiene: without it
  // the container leaks a kernel user namespace on every aborted or timed-out
  // model bash call, until every `bwrap` in the container — and in every other
  // typeclaw container on the same host — dies with
  // `unshare user ns: No space left on device`.
  //
  // The chain: each model bash call runs the sandbox under `bash -c`, and the
  // sandbox mints a fresh user namespace per call on BOTH strategies — under
  // the default `proc-bind`/`tmpfs` it is `bwrap --unshare-all`, while
  // `sandbox.realProc` splits the pid namespace out into `unshare --pid --fork
  // --mount --mount-proc` and has bwrap take the user namespace via an
  // explicit `--unshare-user` (see buildArgv in src/sandbox/build.ts). On
  // timeout or abort the upstream bash tool SIGKILLs the process GROUP, then
  // reaps its own direct `bash` child by waiting on the handle it holds. The
  // sandbox descendant it holds no handle for is re-parented to PID 1 instead.
  // Since the shim `exec`s into bun, PID 1 was the Bun runtime — and a JS
  // runtime never `wait()`s on orphans it did not spawn, so that descendant
  // stays a zombie for the life of the container. A zombie drops its
  // `nsproxy` at `do_exit()` (so
  // mount/net namespaces are freed early) but keeps its `struct cred` until
  // it is reaped, and `cred->user_ns` pins the user namespace; its surviving
  // `struct pid` pins the pid namespace, which pins that same user namespace
  // again. The `UCOUNT_USER_NAMESPACES` charge is only returned by
  // `free_user_ns()`, so it is never returned at all.
  //
  // That charge is accounted against the ANCESTOR (host) user namespace, so
  // the exhausted resource is the host kernel's `user.max_user_namespaces`,
  // shared across every container on the box. Raising the host sysctl only
  // buys time; reaping is the fix. tini reaps re-parented orphans, which
  // releases the creds and returns the ucount.
  //
  // Chosen over baking `tini` into the image because the per-agent Dockerfile
  // pins a PUBLISHED `typeclaw-base:X.Y.Z` (see refreshDockerfile): a new
  // baseline apt package would not exist in already-released base tags. This
  // flag needs no image change and takes effect on the next container create.
  // `--init` is create-time state, so a container launched before this flag
  // existed keeps leaking: `start()` deliberately no-ops on a live container.
  // Operators must `typeclaw restart` (removes and recreates), not
  // `docker restart` (reuses the old HostConfig).
  //
  // These two security options are a load-bearing pair for `bwrap(1)`
  // (installed in baseline; see BASELINE_APT_PACKAGES in
  // src/init/dockerfile.ts). Docker's default seccomp profile rejects the
  // namespace syscalls, while moby's docker-default AppArmor profile has an
  // explicit `deny mount,` rule that rejects bwrap's opening
  // mount(NULL, "/", MS_SLAVE|MS_REC). Selecting `apparmor=unconfined` removes
  // that mount denial; it selects a profile, it does NOT grant a capability.
  // On stock Ubuntu 23.10+ the host's `unprivileged_userns` catch-all then
  // denies bwrap's /proc/<pid>/uid_map write when
  // kernel.apparmor_restrict_unprivileged_userns=1. The complete path there is
  // the shipped host-loaded `typeclaw-bwrap` profile plus
  // sandbox.apparmorProfile="typeclaw-bwrap"; doctor reports the exact install
  // and restart commands.
  //
  // CAP_SYS_ADMIN is not an alternative: the entrypoint drops to the host's
  // non-root UID with an empty capability set, so Docker's --cap-add grant is
  // void in the production process. These outer defaults are appropriate
  // because the container is a single-tenant trust boundary — the user trusts
  // everything inside it equally, and the .env and agent folder are already
  // mounted in. Seccomp/AppArmor's multi-tenant protections are therefore not
  // load-bearing for this threat model; the per-tool bwrap sandbox is the real
  // boundary against prompt-injected commands. See docs/internals/sandbox.mdx.
  const runArgs = [
    'run',
    '-d',
    '--init',
    '--name',
    containerName,
    '--shm-size=2g',
    // `--memory-swap` equal to `--memory` disables swap for the container, and
    // that equality is the load-bearing half. Without a cgroup limit at all,
    // growth is charged to the host VM, and the guest kernel answers memory
    // pressure by writing to swap: every vCPU ends up in direct reclaim
    // (shrink_folio_list -> swap_writeout) while the OOM killer frees nothing
    // reclaimable, and the VM livelocks instead of killing one process. With
    // the limit the charge fails at the cgroup boundary and a single agent is
    // killed. Letting the container swap would restore the original livelock
    // inside the cgroup, which is why these are set as a pair.
    //
    // A cgroup limit also makes /dev/shm pages count against the container
    // rather than the host, which matters because shm is not reclaimable by
    // killing a process — see the --shm-size note above.
    `--memory=${memoryLimitArg}`,
    `--memory-swap=${memoryLimitArg}`,
    '--security-opt',
    'seccomp=unconfined',
    '--security-opt',
    `apparmor=${cfg.sandbox.apparmorProfile}`,
    '-p',
    `${publishHost}:${hostPort}:${CONTAINER_PORT}`,
  ]

  // Network egress filter: when `typeclaw.json#network.blockInternal` is true,
  // grant the container CAP_NET_ADMIN at boot so the entrypoint shim can
  // install iptables OUTPUT rules. The shim drops the capability from the
  // bounding set via setpriv before exec'ing the agent — see the shim source
  // in src/init/dockerfile.ts for the full handoff. The `-e` flag is what
  // tells the shim to take the on-path; absent or set to anything other than
  // "1", the shim is a no-op. `autoAllowResolvers` / `allow` envs are only
  // emitted on the on-path because the shim's off-path doesn't read them;
  // `TYPECLAW_NETWORK_ALLOW` is comma-joined to match the shim's `IFS=','`
  // loop, and CIDR validation already happened at config parse time.
  if (cfg.network.blockInternal) {
    runArgs.push('--cap-add=NET_ADMIN', '-e', 'TYPECLAW_NETWORK_BLOCK_INTERNAL=1')
    runArgs.push('-e', `TYPECLAW_NETWORK_AUTO_ALLOW_RESOLVERS=${cfg.network.autoAllowResolvers ? '1' : '0'}`)
    if (cfg.network.allow.length > 0) {
      runArgs.push('-e', `TYPECLAW_NETWORK_ALLOW=${cfg.network.allow.join(',')}`)
    }
  }

  // sandbox.realProc (default FALSE) opts into the per-tool bwrap sandbox's
  // 'real-proc' strategy (src/sandbox/build.ts), which prefixes the sandbox with
  // `unshare --pid --fork --mount --mount-proc`. Mounting a fresh procfs for the
  // new PID namespace needs real CAP_SYS_ADMIN, so the Docker grant remains
  // gated on the flag and is OFF by default. The entrypoint's production
  // non-root UID clears that cap before the agent starts today, and the runtime
  // capability probe consequently falls back to proc-bind. External-package
  // execution (`bunx agent-*`)
  // no longer needs it — the default 'proc-bind' strategy gives the runner real
  // /proc without any outer capability (see docs/internals/sandbox.mdx). Setting
  // realProc:true requests the stricter PID-isolation posture. The
  // container-side strategy resolution probes whether the mount actually works
  // (canMountRealProc) and falls back to proc-bind when the cap is absent or the
  // runtime rejects the mount (e.g. OrbStack). Placed before the image tag (like
  // --cap-add=NET_ADMIN) so docker applies it at run time.
  if (cfg.sandbox.realProc) {
    runArgs.push('--cap-add=SYS_ADMIN')
  }

  // sandbox.symlinks: the entrypoint shim creates `from -> /agent/<to>` at the
  // real container HOME for runtime-owned processes. Model-driven bash creates
  // its corresponding link at the bwrap HOME via src/sandbox/build.ts. Passed
  // as base64-encoded JSON because `from`/`to`
  // are arbitrary operator strings — base64 sidesteps every shell-metachar and
  // env-quoting hazard; the shim decodes + JSON-parses it with bun. Omitted when
  // empty so the common case adds no env clutter and the shim's loop never runs.
  if (cfg.sandbox.symlinks.length > 0) {
    const encoded = Buffer.from(JSON.stringify(cfg.sandbox.symlinks), 'utf8').toString('base64')
    runArgs.push('-e', `TYPECLAW_SANDBOX_SYMLINKS=${encoded}`)
  }

  if (hostdControl) {
    runArgs.push('--add-host', HOST_GATEWAY_ALIAS)
  }

  for (const [key, value] of Object.entries(composeLabels(cwd, containerName))) {
    runArgs.push('--label', `${key}=${value}`)
  }
  if (tuiToken !== null) {
    runArgs.push('--label', `${TUI_TOKEN_LABEL}=${tuiToken}`, '-e', `TYPECLAW_TUI_TOKEN=${tuiToken}`)
  }

  if (existsSync(join(cwd, ENV_FILE))) {
    runArgs.push('--env-file', join(cwd, ENV_FILE))
  }
  // typeclaw.json#git.user is exported as-is, so a repo-level override such as
  // config.worktree cannot pair its name with the configured email.
  const configuredGitIdentity = gitIdentity === undefined ? cfg.git.user : undefined
  const resolvedGitIdentity =
    configuredGitIdentity ?? (gitIdentity === undefined ? await resolveGitIdentity(cwd) : gitIdentity)
  if (
    resolvedGitIdentity !== null &&
    (configuredGitIdentity !== undefined || !(await isFallbackGitIdentity(cwd, resolvedGitIdentity)))
  ) {
    // A name the operator declared in .env wins, so it is not exported over it.
    const declared = readEnvFile(cwd)
    for (const [name, field] of [
      ['GIT_AUTHOR_NAME', 'name'],
      ['GIT_AUTHOR_EMAIL', 'email'],
      ['GIT_COMMITTER_NAME', 'name'],
      ['GIT_COMMITTER_EMAIL', 'email'],
    ] as const) {
      if (!declared.get(name)) runArgs.push('-e', `${name}=${resolvedGitIdentity[field]}`)
    }
  }
  const agentMessengerPolicy = resolveAgentMessengerConfigPolicy(cwd)
  if (agentMessengerPolicy.override === null) {
    runArgs.push('-e', `AGENT_MESSENGER_CONFIG_DIR=${agentMessengerPolicy.containerDir}`)
  }

  // Propagate the host timezone so cron schedules in typeclaw.json (and
  // cron.json jobs without an explicit `timezone`) fire at wall-clock times
  // the user expects. oven/bun:1-slim ships tzdata, so just setting TZ is
  // enough — no Dockerfile change required.
  const hostTz = resolveHostTimezone()
  if (hostTz) {
    runArgs.push('-e', `TZ=${hostTz}`)
  }

  // Run the container entrypoint as root for iptables/bootstrap work, then
  // re-exec the TypeClaw runtime under the invoking POSIX host identity. Docker
  // Desktop/OrbStack propagate numeric ownership through the /agent bind mount,
  // so this prevents container-created files from becoming root-owned on host.
  if (platform !== 'win32' && hostIdentity !== null) {
    runArgs.push('-e', `TYPECLAW_HOST_UID=${hostIdentity.uid}`, '-e', `TYPECLAW_HOST_GID=${hostIdentity.gid}`)
  }

  // The agent's `restart` tool needs to identify itself to hostd. Inside the
  // container, cwd is `/agent` and basename(cwd) loses the host folder name,
  // so we cannot derive containerName from cwd at runtime. Inject it as an
  // env var — same way TZ is plumbed.
  runArgs.push('-e', `TYPECLAW_CONTAINER_NAME=${containerName}`)

  if (hostdControl) {
    runArgs.push('-e', `TYPECLAW_HOSTD_URL=${hostdControl.url}`)
    runArgs.push('-e', `TYPECLAW_HOSTD_TOKEN=${hostdControl.token}`)
    runArgs.push('-e', `TYPECLAW_HOSTD_BROKER_TOKEN=${hostdControl.brokerToken}`)
  }

  runArgs.push(...dockerBindMount({ src: cwd, dst: '/agent' }))

  // Session scratch lives on a per-agent named volume, not the container's
  // writable layer. Model bash fills it with checkouts and installs (tens of GB
  // on a busy agent), and `docker rm` deleting a layer that size stalls every
  // other container operation on the engine for minutes, so a restart of one
  // agent froze the whole fleet. `docker rm` leaves a volume alone; the
  // runtime's own sweeper reclaims stale scratch in the background instead.
  runArgs.push('--mount', `type=volume,src=${sessionScratchVolumeName(cwd, containerName)},dst=${SESSION_TMP_ROOT}`)

  if (shouldMirrorDevSource(devSourcePath, cwd, platform)) {
    runArgs.push(...dockerBindMount({ src: devSourcePath, dst: devSourcePath, readonly: true }))
  } else if (shouldMountWindowsDevSource(devSourcePath, cwd, platform)) {
    runArgs.push(...dockerBindMount({ src: devSourcePath, dst: DEV_SOURCE_CONTAINER_PATH, readonly: true }))
  }

  const mountWarnings: string[] = []
  for (const mount of mounts) {
    const hostPath = expandMountPath(mount.path, cwd)
    const conflict = describeMountTargetConflict(cwd, mount.name, hostPath)
    if (conflict !== null) {
      mountWarnings.push(conflict)
      continue
    }
    const target = `${MOUNT_TARGET_PREFIX}/${mount.name}`
    runArgs.push(...dockerBindMount({ src: hostPath, dst: target, readonly: mount.readOnly }))
  }

  if (cfg.hostFonts) {
    for (const fontMount of resolveHostFontMounts({ platform, home: hostHome })) {
      runArgs.push(...dockerBindMount(fontMount))
    }
  }

  // Shared model cache mount for embeddings. Vector memory is always on, and
  // the embedder runs with local_files_only inside the container.
  runArgs.push(...dockerBindMount({ src: join(homeRoot(), 'models'), dst: '/opt/models', readonly: true }))
  runArgs.push('-e', 'TYPECLAW_MODEL_CACHE=/opt/models')

  runArgs.push(imageTag)

  return {
    containerName,
    imageTag,
    buildContext: cwd,
    dockerfile: join(cwd, DOCKERFILE),
    runArgs,
    needsBuild: forceBuild || !imageExists,
    hostPort,
    tuiToken,
    memoryLimitBytes: memoryLimit.bytes,
    mountWarnings,
  }
}

// Docker leaves the bind target it created under the agent folder after the
// container is gone, so a mount whose source switched between file and directory
// collides with that leftover and fails the whole `docker run` ("not a
// directory"). Skip just that mount so the agent still boots; deleting the
// target is left to the operator because it lives in their agent folder.
function describeMountTargetConflict(cwd: string, name: string, hostPath: string): string | null {
  const target = join(cwd, 'mounts', name)
  let targetIsDirectory: boolean
  let sourceIsDirectory: boolean
  try {
    targetIsDirectory = statSync(target).isDirectory()
    sourceIsDirectory = statSync(hostPath).isDirectory()
  } catch {
    return null
  }
  if (targetIsDirectory === sourceIsDirectory) return null
  const kind = (isDirectory: boolean): string => (isDirectory ? 'a directory' : 'a file')
  return (
    `mount "${name}" skipped: ${hostPath} is ${kind(sourceIsDirectory)} but its target ${target} is ` +
    `${kind(targetIsDirectory)}, so Docker cannot bind it. Remove ${target} and restart to restore the mount.`
  )
}

// Surfaces the arithmetic when every agent's cap together exceeds what Docker
// actually has. Never blocks: a fleet that has run fine at a nominal
// oversubscription must not be bricked by an upgrade, and a refused start is a
// worse failure than a crowded host.
async function warnOnMemoryOversubscription(options: {
  exec: DockerExec
  containerName: string
  memoryLimitBytes: number
  totalMemoryBytes: number | undefined
  onWarning: ((warning: string) => void) | undefined
  streamOutput: boolean
}): Promise<void> {
  const { exec, containerName, memoryLimitBytes, totalMemoryBytes, onWarning, streamOutput } = options
  const running = await readRunningAgentMemoryClaims(exec)
  const warning = decideMemoryOversubscription({
    running,
    incoming: { containerName, bytes: memoryLimitBytes },
    totalMemoryBytes,
  })
  if (warning === null) return

  const text = formatOversubscriptionWarning(warning).join('\n')
  if (onWarning !== undefined) onWarning(text)
  else if (streamOutput) process.stderr.write(`${text}\n`)
}

async function resolvePublishHost(exec: DockerExec): Promise<string> {
  const result = await exec(['version', '--format', '{{.Server.Platform.Name}}'])
  if (result.exitCode === 0 && result.stdout.toLowerCase().includes('docker desktop')) return '0.0.0.0'
  return '127.0.0.1'
}

// The `changed` return drives auto-rebuild in start() so users don't need to
// pass `--build` after a CLI upgrade or after editing `typeclaw.json#docker.*`.
// Comparing rendered contents (rather than tracking a separate state file) is
// the cheapest correct signal: the build context for `docker build` is the
// Dockerfile itself, so equal contents definitionally produce an equivalent
// image.
export async function refreshDockerfile(
  cwd: string,
  opts: { buildKit?: boolean } = {},
): Promise<{ changed: boolean; warnings: string[]; content: string }> {
  const { content, warnings } = await renderAgentDockerfile(cwd, opts)
  const path = join(cwd, DOCKERFILE)
  const prev = await readFile(path, 'utf8').catch(() => null)
  if (prev === content) return { changed: false, warnings, content }
  await writeFile(path, content)
  return { changed: true, warnings, content }
}

// `typeclawVersion` overrides the installed version for the base-image pin, so
// a restart can render the Dockerfile of the version it is about to install.
export async function renderAgentDockerfile(
  cwd: string,
  opts: { buildKit?: boolean; typeclawVersion?: string } = {},
): Promise<{ content: string; warnings: string[]; readsBuildContext: boolean }> {
  const cfg = await loadTypeclawConfig(cwd)
  // A local-spec (`file:`/`link:`) dev install must inline the heavy stack: its
  // unreleased version has no published `typeclaw-base` tag, and
  // resolveBaseImageVersion prefers node_modules/typeclaw/package.json#version —
  // which `ensureDeps` has already materialized by the time start() calls this —
  // so without the gate a release-shaped dev version pins a nonexistent
  // `FROM ghcr.io/...:<version>`. `null` selects the inline `oven/bun:1-slim`
  // path. Mirrors the same gate in writeDockerAssets (src/init/index.ts).
  const devMode = await hasLocallyLinkedTypeclawDep(cwd)
  const content = buildDockerfile(cfg.docker.file, {
    browser: cfg.browser,
    baseImageVersion: devMode ? null : (opts.typeclawVersion ?? resolveBaseImageVersion(cwd)),
    cjkFontsAuto: hostLocaleIsCjk(),
    buildKit: opts.buildKit,
    typevault: cfg.typevault.enabled,
  })
  // Reuse the renderer's classifier so reported warnings match exactly what was
  // stripped/kept in the Dockerfile above (single source of truth).
  const { kept, warnings } = classifyDockerfileAppend(cfg.docker.file.append)
  // RUN --mount=type=bind defaults its source to the build context; any RUN
  // --mount is treated as reading it.
  return { content, warnings, readsBuildContext: kept.some((line) => /^\s*(COPY|ADD)\s|--mount/i.test(line)) }
}

// Builds the agent image with a managed-buildx -> current-buildx -> legacy
// fallback. A managed builder failure first releases all isolated state and
// retries the unchanged BuildKit Dockerfile on Docker's current builder. Only
// when that also fails do we strip BuildKit syntax and try `docker build`.
//
// Layered on top is a credential-helper recovery: typeclaw only pulls PUBLIC
// images (the BuildKit syntax frontend + the typeclaw-base FROM), but a broken
// `credsStore`/`credHelpers` in ~/.docker/config.json makes docker abort the
// pull trying to exec a helper binary that isn't on PATH (the canonical Windows
// Docker Desktop failure). When a build fails with exactly that signature we
// retry the SAME build under a sanitized DOCKER_CONFIG that strips only the
// broken helper hooks — anonymous pulls then succeed and the user's real config
// is left untouched. This is checked BEFORE the buildx->legacy strip so a
// cred-helper failure doesn't get misdiagnosed as a buildx problem.
export async function runImageBuild(args: {
  exec: DockerExec
  cwd: string
  cacheScope: string
  imageTag: string
  buildContext: string
  // Omitted: Docker reads `<buildContext>/Dockerfile`.
  dockerfilePath?: string
  // Rewrites the Dockerfile the build reads without BuildKit-only syntax for
  // the legacy `docker build` fallback.
  writeLegacyDockerfile: () => Promise<unknown>
  hasBuildx: boolean
  acquireBuildCache: typeof acquireManagedBuildCache | null
  buildCacheStateDir?: string
  streamOutput: boolean
  onWarning: (warning: string) => void
}): Promise<{ ok: true } | { ok: false; exitCode: number; credentialHelperRetried: boolean }> {
  const {
    exec,
    cwd,
    cacheScope,
    imageTag,
    buildContext,
    dockerfilePath,
    writeLegacyDockerfile,
    hasBuildx,
    acquireBuildCache,
    buildCacheStateDir,
    streamOutput,
    onWarning,
  } = args
  let lease: ManagedBuildCacheLease | undefined
  const dockerfileArgs = dockerfilePath !== undefined ? ['-f', dockerfilePath] : []
  const buildArgv = (frontend: 'buildx' | 'legacy'): string[] =>
    frontend === 'buildx'
      ? [
          'buildx',
          'build',
          ...(lease !== undefined ? ['--builder', lease.builder.builderName, ...lease.cacheArgs] : []),
          '--load',
          '-t',
          imageTag,
          ...dockerfileArgs,
          buildContext,
        ]
      : ['build', '-t', imageTag, ...dockerfileArgs, buildContext]

  let sanitizedConfig: SanitizedDockerConfig | null = null
  const attempt = async (
    frontend: 'buildx' | 'legacy',
    config: SanitizedDockerConfig | null,
  ): Promise<DockerExecResult> =>
    exec(buildArgv(frontend), {
      cwd,
      ...(streamOutput ? { inheritStdio: true, captureStderr: true } : {}),
      ...(streamOutput ? {} : { captureStdout: false, maxCapturedStderrBytes: 32 * 1024 }),
      env: { ...(frontend === 'buildx' ? lease?.builder.env : {}), ...config?.env },
    })
  const attemptWithCredentialRecovery = async (
    frontend: 'buildx' | 'legacy',
    config: SanitizedDockerConfig | null,
  ): Promise<{ result: DockerExecResult; config: SanitizedDockerConfig | null }> => {
    let result = await attempt(frontend, config)
    if (result.exitCode !== 0 && config === null && isMissingDockerCredentialHelper(result.stderr)) {
      config = await createSanitizedDockerConfig()
      if (config !== null) result = await attempt(frontend, config)
    }
    return { result, config }
  }

  try {
    let frontend: 'buildx' | 'legacy' = hasBuildx ? 'buildx' : 'legacy'
    let result: DockerExecResult
    if (frontend === 'buildx' && acquireBuildCache !== null) {
      const acquired = await acquireBuildCache({
        exec,
        cacheScope,
        ...(buildCacheStateDir !== undefined ? { stateDir: buildCacheStateDir } : {}),
      })
      if (acquired.ok) {
        lease = acquired.lease
        for (const warning of acquired.warnings) onWarning(warning)
      } else onWarning(`managed build cache unavailable; using Docker's current builder: ${acquired.reason}`)
    }
    if (frontend === 'buildx' && lease !== undefined) {
      const managedLease = lease
      let managedSuccess = false
      try {
        ;({ result, config: sanitizedConfig } = await attemptWithCredentialRecovery(frontend, sanitizedConfig))
        managedSuccess = result.exitCode === 0
      } finally {
        const finished = await managedLease.finish(managedSuccess)
        for (const warning of finished.warnings) onWarning(warning)
        lease = undefined
      }
      if (result.exitCode !== 0) {
        onWarning("managed buildx build failed; retrying with Docker's current builder")
        ;({ result, config: sanitizedConfig } = await attemptWithCredentialRecovery(frontend, sanitizedConfig))
      }
    } else {
      ;({ result, config: sanitizedConfig } = await attemptWithCredentialRecovery(frontend, sanitizedConfig))
    }
    if (result.exitCode === 0) return { ok: true }

    if (frontend === 'buildx') {
      // Both managed and current buildx failed. Strip BuildKit-only syntax only
      // now, preserving the current builder as the first compatibility fallback.
      await writeLegacyDockerfile()
      frontend = 'legacy'
      ;({ result, config: sanitizedConfig } = await attemptWithCredentialRecovery(frontend, sanitizedConfig))
      if (result.exitCode === 0) return { ok: true }
    }

    if (sanitizedConfig !== null && streamOutput) {
      const guidance =
        'typeclaw: docker build still failed after retrying public image pulls without the configured ' +
        'credential helper. Your ~/.docker/config.json credsStore/credHelpers may be broken.'
      process.stderr.write(`${guidance}\n`)
    }
    return { ok: false, exitCode: result.exitCode, credentialHelperRetried: sanitizedConfig !== null }
  } finally {
    await sanitizedConfig?.cleanup()
  }
}

type SanitizedDockerConfig = { env: { DOCKER_CONFIG: string }; cleanup: () => Promise<void> }

// Materializes a temp DOCKER_CONFIG dir that is a full DEEP COPY of the user's
// ~/.docker tree with only the broken credential-helper hooks stripped from the
// copied config.json. Returns null when there's nothing to strip (no creds
// hooks present), so the caller skips a pointless retry. Cleanup removes the dir
// on every build outcome.
//
// DOCKER_CONFIG is not just credentials: `contexts/` maps the current docker
// context (e.g. Docker Desktop's `desktop-linux`) to the daemon endpoint, and
// `buildx/` holds builder instance state. A relocated config missing those
// makes `docker buildx build` (and `docker build`, which Docker Desktop forwards
// to `buildx build --builder <currentContext>`) fail with `no builder
// "desktop-linux" found` — the exact second failure this replaces. The earlier
// approach symlinked those subdirs, but Windows `fs.symlink` throws EPERM
// without Developer Mode/admin, so the catch silently produced a config dir with
// the context/builder state ABSENT. A recursive copy is portable and preserves
// the full topology; only config.json is overwritten with the sanitized form.
async function createSanitizedDockerConfig(): Promise<SanitizedDockerConfig | null> {
  const srcDir = dockerConfigDir()
  const raw = await readFile(join(srcDir, 'config.json'), 'utf8').catch(() => null)
  const sanitized = sanitizeDockerConfigJson(raw)
  if (sanitized === null) return null

  const dir = await mkdtemp(join(tmpdir(), 'typeclaw-dockercfg-'))
  const cleanup = (): Promise<void> => rm(dir, { recursive: true, force: true })
  try {
    if (existsSync(srcDir)) await cp(srcDir, dir, { recursive: true, dereference: false })
    await writeFile(join(dir, 'config.json'), sanitized)
  } catch {
    await cleanup()
    return null
  }
  return { env: { DOCKER_CONFIG: dir }, cleanup }
}

export async function refreshGitignore(cwd: string): Promise<void> {
  const cfg = await loadTypeclawConfig(cwd)
  await writeFile(join(cwd, GITIGNORE_FILE), buildGitignore(cfg.git.ignore))
}

// Re-exported from src/git/system-commit.ts so existing call sites
// (refreshGitignore wiring, doctor/commit.ts comment references, test
// imports) keep working under the original name. New code should import
// directly from @/git/system-commit instead. The sync sibling lives
// alongside in that module and is used by persistMigratedConfig to pair
// the migration write with a commit on every read path, not only here.
export const commitSystemFile = commitSystemFileShared

// Container names come from the folder basename, so two agent folders with the
// same name share one. The volume outlives the container, so it is keyed by the
// canonical agent path too: a different folder never inherits another agent's
// scratch, while restarts of the same folder keep reusing its volume.
function sessionScratchVolumeName(cwd: string, containerName: string): string {
  const agentId = createHash('sha256')
    .update(realpathSync(resolve(cwd)))
    .digest('hex')
    .slice(0, 12)
  return `typeclaw-${containerName}-${agentId}-session-tmp`
}

export async function inspectImageEntrypointShim(exec: DockerExec, tag: string): Promise<string | null> {
  const result = await exec([
    'image',
    'inspect',
    '--format',
    `{{index .Config.Labels "${ENTRYPOINT_SHIM_LABEL}"}}`,
    tag,
  ])
  if (result.exitCode !== 0) return null
  return result.stdout.trim() || null
}

export async function inspectImageId(exec: DockerExec, tag: string): Promise<string | null> {
  const result = await exec(['image', 'inspect', '--format', '{{.Id}}', tag])
  if (result.exitCode !== 0) return null
  return result.stdout.trim() || null
}

async function protectImageForRebuild(
  exec: DockerExec,
  imageTag: string,
  previousImageId: string | null,
): Promise<{ tag: string | null; warning: string | null }> {
  if (previousImageId === null) return { tag: null, warning: null }

  const protectionTag = `${imageTag}:rebuild-${randomBytes(8).toString('hex')}`
  try {
    const result = await exec(['image', 'tag', previousImageId, protectionTag])
    if (result.exitCode === 0) return { tag: protectionTag, warning: null }
    const detail = sanitizeDockerStderr(result.stderr) || `docker image tag exited with code ${result.exitCode}`
    return {
      tag: null,
      warning: `Could not protect existing Docker image ${previousImageId} for cleanup: ${detail}`,
    }
  } catch (error) {
    return {
      tag: null,
      warning: `Could not protect existing Docker image ${previousImageId} for cleanup: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function releaseImageProtection(exec: DockerExec, protectionTag: string): Promise<string | null> {
  try {
    const result = await exec(['image', 'rm', '--no-prune', protectionTag])
    if (result.exitCode === 0) return null
    const detail = sanitizeDockerStderr(result.stderr) || `docker image rm exited with code ${result.exitCode}`
    return `Could not remove temporary Docker image protection tag ${protectionTag}: ${detail}`
  } catch (error) {
    return `Could not remove temporary Docker image protection tag ${protectionTag}: ${error instanceof Error ? error.message : String(error)}`
  }
}

type InspectedState =
  | { kind: 'missing' }
  | { kind: 'present'; running: boolean; containerId: string }
  | { kind: 'malformed'; reason: string }
  | { kind: 'indeterminate'; reason: string }

export async function inspectContainer(exec: DockerExec, name: string): Promise<InspectedState> {
  let result: DockerExecResult
  try {
    result = await exec(['inspect', '--format', '{{.Id}}|{{.State.Running}}', name])
  } catch (error) {
    return { kind: 'indeterminate', reason: error instanceof Error ? error.message : String(error) }
  }
  if (result.exitCode !== 0) {
    if (isGenuineMissingContainer(result.stderr)) return { kind: 'missing' }
    return {
      kind: 'indeterminate',
      reason: result.stderr.trim() || `docker inspect exited with code ${result.exitCode}`,
    }
  }
  const parsed = parseContainerInspectOutput(result.stdout)
  if (!parsed.ok) return { kind: 'malformed', reason: parsed.reason }
  return { kind: 'present', running: parsed.running, containerId: parsed.containerId }
}

// Retries `docker run` on name-conflict responses by first removing
// the non-running same-name corpse that's blocking the name. Sleep-only
// retries (PR #121's earlier approach) cannot recover when the corpse is
// stable — see isContainerNameConflict's comment for why corpses survive
// the preflight (port-bind-after-create leaves a created-but-not-running
// container record behind, and start()'s own port-TOCTOU retry triggers
// this path against that corpse).
//
// cleanupRunCorpse refuses to touch a running container and uses non-force rm. A concurrent
// legitimate start of the same name (or a foreign-but-named container the
// user wants alive) is surfaced as a hard failure rather than silently
// killed. 'stuck' likewise surfaces — a wedged daemon that won't drain a
// removal needs the user to inspect the container or restart Docker instead of
// bypassing archive-before-remove safety or looping forever.
//
// A bounded backoff (100/200/400/800/1200ms) follows each cleanup before the
// next `docker run`. waitForRemoval polls `docker inspect`, which can
// report the container gone BEFORE Docker's internal name-reservation
// table has fully released the name. Without the backoff, the retries can
// all fire inside the same daemon drain window and exhaust uselessly. The
// cumulative ~2.7s is small next to the docker run RTT itself and dwarfed by
// the user-visible cost of a failed start.
//
// Only the name-conflict path engages this destructive retry. Any other
// non-zero exit (port-allocated, image-not-found, permission-denied) is
// returned unchanged so the existing port-conflict TOCTOU retry and
// surfacing keep working without being shadowed.
async function execRunWithConflictRetry(
  exec: DockerExec,
  runArgs: string[],
  cwd: string,
  containerName: string,
  beforeRemove: (containerId: string) => Promise<{ ok: true } | { ok: false; reason: string }>,
): Promise<DockerExecResult> {
  let last = await exec(runArgs, { cwd })
  for (const backoffMs of CONFLICT_RETRY_BACKOFFS_MS) {
    if (last.exitCode === 0) return last
    if (!isContainerNameConflict(last.stderr)) return last
    const outcome = await cleanupRunCorpse(exec, containerName, beforeRemove)
    if (typeof outcome === 'object') {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Container logs could not be archived: ${outcome.archiveFailed}. Preserving the failed-run container.`,
      }
    }
    if (outcome === 'running' || outcome === 'stuck') return last
    await new Promise((resolve) => setTimeout(resolve, backoffMs))
    last = await exec(runArgs, { cwd })
  }
  return last
}

const CONFLICT_RETRY_BACKOFFS_MS = [100, 200, 400, 800, 1200] as const

// Idempotent path for `start()`: the named container is already up. Reflect
// the live container's identity (id) and host port in the result so callers
// (CLI, compose) can render an accurate "already running on port X" message
// and stay symmetric with the fresh-launch result shape. We do NOT touch
// hostd here — the existing container was registered (or not) at its original
// launch; re-registering would generate a new restart token that the running
// agent process does not have.
async function reportAlreadyRunning(exec: DockerExec, cwd: string, containerName: string): Promise<StartResult> {
  const containerId = await queryContainerId(exec, containerName)
  const hostPort = await queryPublishedHostPort(exec, containerName)
  if (hostPort === null) {
    return {
      ok: false,
      reason: `Container ${containerName} is running but its published host port could not be resolved.`,
    }
  }
  const tuiToken = await resolveTuiToken({ cwd, exec })
  const plan = await planStart({ cwd, hostPort, imageExists: true, forceBuild: false, tuiToken })
  const { warnings: dockerfileWarnings } = classifyDockerfileAppend((await loadTypeclawConfig(cwd)).docker.file.append)
  return {
    ok: true,
    plan,
    containerId,
    built: false,
    hostPort,
    tuiToken,
    hostd: { state: 'disabled' },
    alreadyRunning: true,
    autoUpgrade: { kind: 'skipped-already-running' },
    skippedPlugins: [],
    dockerfileWarnings,
  }
}

async function queryContainerId(exec: DockerExec, name: string): Promise<string> {
  const result = await exec(['inspect', '--format', '{{.Id}}', name])
  if (result.exitCode !== 0) return ''
  return result.stdout.trim()
}

// Mirrors `resolveHostPort` from ./port (which we cannot reuse directly because
// it goes through `defaultDockerExec` and would defeat the test seam).
async function queryPublishedHostPort(exec: DockerExec, name: string): Promise<number | null> {
  const result = await exec(['port', name, `${CONTAINER_PORT}/tcp`])
  if (result.exitCode !== 0) return null
  const lines = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return null
  const ipv4 = lines.find((line) => /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(line))
  const candidate = ipv4 ?? lines[0]!
  const lastColon = candidate.lastIndexOf(':')
  if (lastColon < 0) return null
  const port = Number(candidate.slice(lastColon + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return port
}

// Mirror the canonical labels `docker compose up` sets so Docker Desktop groups
// all typeclaw agents under a single "typeclaw" project, and `docker compose ls`
// recognizes the project. Each agent shows up as a service named after its folder.
function composeLabels(cwd: string, service: string): Record<string, string> {
  return {
    'com.docker.compose.project': COMPOSE_PROJECT,
    'com.docker.compose.service': service,
    'com.docker.compose.project.working_dir': cwd,
    'com.docker.compose.container-number': '1',
    'com.docker.compose.oneoff': 'False',
    'com.docker.compose.config-hash': 'manual',
  }
}

async function detectDevSource(cwd: string): Promise<string | null> {
  try {
    const raw = await readFile(join(cwd, PACKAGE_FILE), 'utf8')
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, string> }
    const spec = pkg.dependencies?.typeclaw
    if (typeof spec !== 'string') return null
    // Windows dev-mode declares `link:typeclaw` (a `bun link` registration);
    // the checkout path isn't in the spec, so resolve it from bun's global
    // link target. POSIX dev-mode declares `file:<rel>` and encodes the path.
    if (spec.startsWith('link:')) return resolveBunLinkedPackage(TYPECLAW_PACKAGE)
    if (!spec.startsWith('file:')) return null
    const target = spec.slice('file:'.length)
    return isAbsolute(target) ? resolve(target) : resolve(cwd, target)
  } catch {
    return null
  }
}

// True when `child` is `parent` itself or nested beneath it. Lexical, not
// realpath-aware — callers pass already-resolved absolute paths. Preferred over
// `child.startsWith(parent)`, which mis-fires on sibling-prefix collisions
// (`C:\foo` vs `C:\foobar`), trailing-separator skew, and would treat
// `/srv/agentX` as inside `/srv/agent`. A dev source already inside the agent
// folder is reachable through the `/agent` bind mount, so neither dev-source
// branch should add a second mount for it.
export function isPathInsideOrEqual(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

// POSIX dev mode: node_modules/typeclaw is a symlink to an absolute host path
// outside /agent. The mirror mount bind-mounts that path at the SAME path inside
// the (Linux) container so the symlink resolves. That only works when the host
// path is itself a valid Linux container path — true on POSIX, false on native
// Windows where devSourcePath is `C:\...` (not an absolute Linux path, so it
// cannot be a same-path container mount `dst`). Native Windows takes the
// `shouldMountWindowsDevSource` branch instead (mount the checkout directly over
// the in-container node_modules path). End users install typeclaw from npm (a
// registry spec, not file:), so they never hit either dev path.
export function shouldMirrorDevSource(
  devSourcePath: string | null,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): devSourcePath is string {
  return devSourcePath !== null && !isPathInsideOrEqual(devSourcePath, cwd) && !isWindows(platform)
}

// Native-Windows dev mode (#899): the host's `C:\...` checkout cannot be
// same-path mirror-mounted into a Linux container. Instead, bind-mount the
// checkout directly over the standard resolution path `/agent/node_modules/
// typeclaw` inside the container, so Node/Bun resolve typeclaw from source
// regardless of how the host materialized node_modules/typeclaw (a junction,
// per prepareWindowsDevJunction). Like the POSIX branch, skip when the dev
// source lives inside the agent folder: a `file:./vendor/typeclaw` checkout is
// already exposed via the `/agent` mount, so a second mount is wrong. A
// bun-linked (`link:`) checkout legitimately lives outside cwd and still mounts.
export function shouldMountWindowsDevSource(
  devSourcePath: string | null,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): devSourcePath is string {
  return devSourcePath !== null && !isPathInsideOrEqual(devSourcePath, cwd) && isWindows(platform)
}

// True when the agent's package.json declares typeclaw via `file:` or
// `link:` — i.e. a developer is iterating on the typeclaw source via a
// locally-linked checkout. `typeclaw start --build` uses this gate to keep
// its full `bun install --force` reinstall for local dependencies:
// registry-spec users (`^X.Y.Z`, `~X.Y.Z`, exact pins) pay nothing because
// their install path is already cache-correct.
async function hasLocallyLinkedTypeclawDep(cwd: string): Promise<boolean> {
  const spec = await readTypeclawDepSpec(cwd)
  return spec !== null && (spec.startsWith('file:') || spec.startsWith('link:'))
}

// Returns the checkout's current fingerprint when the agent's `file:` copy of
// typeclaw no longer matches it, else null. An install that resolves to the
// checkout itself is live and never stale. A symlink alone does not prove that:
// bun's isolated linker symlinks into its own store, which is still a copy.
async function staleLocalTypeclawCopyFingerprint(cwd: string): Promise<string | null> {
  if (!(await readTypeclawDepSpec(cwd))?.startsWith('file:')) return null
  const source = await detectDevSource(cwd)
  if (source === null) return null
  try {
    if (realpathSync(join(cwd, 'node_modules', TYPECLAW_PACKAGE)) === realpathSync(source)) return null
  } catch {
    // Not installed yet, or the checkout is missing: fall through to the fingerprint.
  }
  const fingerprint = await localSourceFingerprint(source)
  if (fingerprint === null || fingerprint === (await readLocalSourceStamp(cwd))) return null
  return fingerprint
}

async function readTypeclawDepSpec(cwd: string): Promise<string | null> {
  try {
    const raw = await readFile(join(cwd, PACKAGE_FILE), 'utf8')
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, string> }
    const spec = pkg.dependencies?.typeclaw
    return typeof spec === 'string' ? spec : null
  } catch {
    return null
  }
}

// A missing typeclaw.json is tolerated (e.g. test fixtures, freshly-cloned
// folder mid-init). Anything else — malformed JSON, schema-invalid config,
// invalid mount entry — must surface so the user sees they configured a mount
// that won't be applied.
async function loadTypeclawConfig(cwd: string): Promise<Config> {
  // Goes through the shared loadConfigSync so the legacy-shape migration
  // (and its paired git commit via persistMigratedConfig) follows every
  // start() read path — refreshGitignore, the docker run argv builder, and
  // the daemon-register payload all eventually land here. The function is
  // declared async only to preserve the existing await sites; the work is
  // synchronous under the hood.
  return loadConfigSync(cwd)
}

async function registerWithDaemon({
  cwd,
  containerName,
  cliEntry,
  hostPort,
  reuseCurrentHostDaemon,
  currentHostDaemon,
}: {
  cwd: string
  containerName: string
  cliEntry: string
  hostPort: number
  reuseCurrentHostDaemon: boolean
  currentHostDaemon: CurrentHostDaemon | undefined
}): Promise<PreparedHostDaemonStatus> {
  const token = randomBytes(32).toString('base64url')
  const brokerToken = randomBytes(32).toString('base64url')
  const cfg = await loadTypeclawConfig(cwd)
  const payload: HostDaemonRegisterPayload = {
    containerName,
    cwd,
    restartToken: token,
    wsHostPort: hostPort,
    portForward: cfg.portForward,
    brokerToken,
  }

  if (currentHostDaemon) {
    // A thrown/rejected registrar must degrade to a still-booting container,
    // not abort start() — the daemon-owned restart already stopped the old
    // container, so ok:false here would leave the agent dead.
    let reply: { ok: true } | { ok: false; reason: string }
    try {
      reply = await currentHostDaemon.register(payload)
    } catch (error) {
      return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
    if (!reply.ok) return { state: 'unavailable', reason: reply.reason }
    return {
      state: 'registered',
      control: { url: `http://${CONTAINER_HOSTD_HOST}:${currentHostDaemon.httpPort}`, token, brokerToken },
      deregister: (registeredContainerName) => currentHostDaemon.deregister(registeredContainerName),
    }
  }

  const prepared = reuseCurrentHostDaemon ? await useCurrentHostDaemon() : await ensureDaemonWithBridgeRetry(cliEntry)
  if (!prepared.ok) return { state: 'unavailable', reason: prepared.reason }
  const reply = await sendToDaemon({ kind: 'register', ...payload })
  if (!reply.ok) return { state: 'unavailable', reason: reply.reason }
  return {
    state: 'registered',
    control: { url: `http://${CONTAINER_HOSTD_HOST}:${prepared.httpPort}`, token, brokerToken },
    deregister: async (registeredContainerName) => {
      await sendToDaemon({ kind: 'deregister', containerName: registeredContainerName })
    },
  }
}

// ensureDaemon spawns the daemon detached and polls for readiness, but a cold
// daemon can take longer than that internal window to bind its socket. Rather
// than treat the first not-ready-yet as a hard failure (which would drop the
// hostd env vars and crash hostd-backed channel adapters on boot), re-probe a
// few times: the still-booting daemon becomes reachable and ensureDaemon
// fast-paths through its top-of-function isDaemonReachable() check WITHOUT
// re-spawning. Bridges the first-boot spawn race; a genuinely dead daemon still
// surfaces as unavailable after the budget.
const HOSTD_BRIDGE_RETRIES = 3
const HOSTD_BRIDGE_RETRY_DELAY_MS = 2_000

async function ensureDaemonWithBridgeRetry(cliEntry: string): Promise<EnsureDaemonResult> {
  let last = await ensureDaemon({ cliEntry })
  for (let attempt = 0; !last.ok && attempt < HOSTD_BRIDGE_RETRIES; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, HOSTD_BRIDGE_RETRY_DELAY_MS))
    last = await ensureDaemon({ cliEntry })
  }
  return last
}

async function useCurrentHostDaemon(): Promise<{ ok: true; httpPort: number } | { ok: false; reason: string }> {
  const reply = await sendToDaemon({ kind: 'http-info' })
  if (!reply.ok) return { ok: false, reason: reply.reason }
  const result = reply.result as HttpInfoResult | undefined
  if (typeof result?.port !== 'number' || result.port <= 0 || result.port > 65_535) {
    return { ok: false, reason: 'daemon did not report an HTTP control port' }
  }
  return { ok: true, httpPort: result.port }
}

type PreparedHostDaemonStatus =
  | { state: 'registered'; control: HostDaemonControl; deregister: (containerName: string) => Promise<void> }
  | { state: 'unavailable'; reason: string }
  | { state: 'disabled' }

function stripHostDaemonControl(status: PreparedHostDaemonStatus): HostDaemonStatus {
  if (status.state === 'registered') return { state: 'registered' }
  return status
}

async function cleanupHostDaemonRegistration(containerName: string, status: PreparedHostDaemonStatus): Promise<void> {
  if (status.state !== 'registered') return
  await status.deregister(containerName).catch(() => {})
}

// process.env.TZ is honored first because users who explicitly set it (e.g.
// `TZ=UTC typeclaw start` for testing) expect that to win over their system
// default. Falls back to Intl, which works reliably on macOS where TZ is
// usually unset. Returns null if neither yields an IANA zone name.
function resolveHostTimezone(): string | null {
  const explicit = process.env.TZ
  if (explicit && explicit.length > 0) return explicit
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone
    return detected && detected.length > 0 ? detected : null
  } catch {
    return null
  }
}
