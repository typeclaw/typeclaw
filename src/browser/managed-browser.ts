import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createAndOpenAnchoredDirectory } from '@/agent/tool-file-safety'
import { getProcBindSafetyVerdict, resolveProcSelfExe } from '@/sandbox/availability'
import { buildSandboxedCommand } from '@/sandbox/build'
import { BROWSER_PROFILE_RELATIVE_DIR } from '@/sandbox/canonical-secrets'
import { rejectHardlinkAliases } from '@/sandbox/hidden-paths'
import type { SandboxMount, SandboxProcStrategy } from '@/sandbox/policy'
import { shellQuote } from '@/sandbox/quote'

import { createBrowserSessions, type TargetObserver } from './agent-tabs'
import { createChromeProcess } from './chrome-process'
import { startSocksEgress } from './egress'
import { BSK_BIN, CHROME_LAUNCHER, type BrowserConfig, extensionDir } from './registry'
import { cdpWebSocketUrl, startCdpRelay, startTokenStreamRelay } from './relay'
import { devtoolsSocket, egressSocket, type SandboxEntryConfig } from './sandbox-entry'

// Runtime-private (container /tmp is not the model's /tmp: sandboxed bash binds
// a per-session directory over it), so the sockets stay out of bash. The profile
// lives in the agent folder so logins survive restarts; it is masked from every
// model tool as a runtime-owned secret dir.
const RUN_DIR_PREFIX = '/tmp/typeclaw-browser-'
const TAB_REAP_INTERVAL_MS = 60_000

export type ManagedBrowserLogger = { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void }

export type ManagedBrowser = {
  cdpUrl: string
  filesDir: string
  // Loopback address of the token-gated BrowserSkill daemon relay.
  bskRelay: string | undefined
  token: string
  // Same access as `cdpUrl`, but the tabs opened through it close when
  // `endSession` is called for that session.
  sessionCdpUrl: (sessionId: string) => string
  // See CdpRelay.holdTab: a passkey ceremony holds its tab so no driver's detach clears its authenticator.
  holdTab: (targetId: string) => () => void
  // See CdpRelay.driverUsesWebAuthn: the passkey tool leaves an environment a driver uses in place.
  driverUsesWebAuthn: (targetId: string) => boolean
  // The runtime's own CDP tools take turns: a fill's detach must not clear a passkey ceremony's authenticator.
  takeTurn: Turns
  endSession: (sessionId: string) => Promise<void>
  stop: () => Promise<void>
}

export type Turns = <T>(work: () => Promise<T>) => Promise<T>

// Runs each piece of work only after the previous one settled, whether it succeeded or not.
export function createTurns(): Turns {
  let last: Promise<unknown> = Promise.resolve()
  return (work) => {
    const run = last.then(work, work)
    last = run.catch(() => undefined)
    return run
  }
}

// Workspace-relative so roles that can see workspace/ (the same tier that holds
// `browser.shared` by default) can exchange uploads and downloads with Chrome.
export function browserFilesRoot(agentDir: string): string {
  return join(agentDir, 'workspace', '.typeclaw-browser')
}

export async function startManagedBrowser(options: {
  agentDir: string
  browser: BrowserConfig
  logger: ManagedBrowserLogger
}): Promise<ManagedBrowser> {
  const { agentDir, browser, logger } = options
  const filesDir = join(browserFilesRoot(agentDir), 'files')
  await using setup = new AsyncDisposableStack()
  const runDir = await mkdtemp(RUN_DIR_PREFIX)
  setup.defer(() => rm(runDir, { recursive: true, force: true }))
  // Runtime-private: the daemon socket has no auth of its own, so bash reaches
  // it only through the token relay below, never by pointing BSK_HOME here.
  const bskHome = browser.extensions.includes('browserskill') ? join(runDir, 'bsk') : undefined
  await mkdir(join(runDir, 'home'))
  if (bskHome !== undefined) await mkdir(bskHome, { recursive: true, mode: 0o700 })
  // Workspace is model-writable, so a component could be a planted symlink to
  // the agent root. Open each component no-follow and bind the held descriptor,
  // so Chrome gets exactly the directory validated here for the whole boot.
  const exchange = await createAndOpenAnchoredDirectory(filesDir)
  setup.defer(() => exchange.close())
  const profileDir = join(agentDir, BROWSER_PROFILE_RELATIVE_DIR)
  const profile = await createAndOpenAnchoredDirectory(profileDir)
  setup.defer(() => profile.close())
  // Bash skips the bounded per-call alias scan for the profile (see
  // isCanonicalSecretDir), so refuse a pre-existing alias here, before Chrome writes.
  await rejectHardlinkAliases(profileDir)

  const egress = await startSocksEgress(egressSocket(runDir))
  setup.defer(() => egress.close())
  const entry: SandboxEntryConfig = {
    chrome: CHROME_LAUNCHER,
    runDir,
    profileDir,
    downloadsDir: filesDir,
    extensionDirs: browser.extensions.map((id) => extensionDir(id)),
    headless: process.env['DISPLAY'] === undefined,
    ...(bskHome === undefined ? {} : { bsk: { home: bskHome } }),
  }
  const launch = await buildLaunch(entry, filesDir, profileDir)
  const token = randomBytes(32).toString('hex')
  const upstreamSocket = devtoolsSocket(runDir)
  const sessions = createBrowserSessions(upstreamSocket)
  let observer: TargetObserver | undefined
  let bskLifetime: AbortSignal | undefined
  const chrome = createChromeProcess({
    spawn: () =>
      Bun.spawn(launch.argv, { env: launch.env, stdio: ['ignore', 'ignore', 'pipe', exchange.fd, profile.fd] }),
    socket: upstreamSocket,
    logger,
    onReady: (signal) => {
      // The observer itself connects through the relay. Start it only after
      // actual use so its own connection cannot wake an idle Chrome.
      observer ??= sessions.observe(cdpUrl)
      logger.info(`managed browser ready (engines: ${browser.engines.join(', ') || 'none'})`)
      if (bskHome !== undefined) {
        bskLifetime = signal
        void reportBrowserSkill(bskHome, logger, signal)
      }
    },
  })
  const relay = await startCdpRelay({
    token,
    upstreamSocket,
    sessions: sessions.relay,
    ensureReady: chrome.ensureReady,
  })
  setup.defer(() => relay.close())
  const cdpUrl = cdpWebSocketUrl(relay.port, token)
  const reaper = setInterval(() => {
    sessions.reap().then(
      ({ closed, failed }) => {
        if (closed > 0) logger.info(`closed ${closed} idle browser tab(s) no script was using`)
        if (failed > 0) logger.warn(`could not close ${failed} browser tab(s); retrying on the next sweep`)
      },
      (error: unknown) => logger.warn(`browser tab cleanup failed: ${String(error)}`),
    )
  }, TAB_REAP_INTERVAL_MS)
  reaper.unref()
  setup.defer(() => clearInterval(reaper))
  const bskRelay =
    bskHome === undefined
      ? undefined
      : await startTokenStreamRelay({
          token,
          upstreamSocket: join(bskHome, 'run', 'daemon.sock'),
          describe: () => Bun.file(join(bskHome, 'daemon.json')).text(),
          ensureReady: async () => {
            await chrome.ensureReady()
            await waitForBrowserSkillDaemon(bskHome, bskLifetime)
          },
        })
  if (bskRelay !== undefined) setup.defer(() => bskRelay.close())
  const resources = setup.move()
  let stopping: Promise<void> | undefined

  return {
    cdpUrl,
    filesDir,
    bskRelay: bskRelay === undefined ? undefined : `127.0.0.1:${bskRelay.port}`,
    token,
    sessionCdpUrl: (sessionId) => cdpWebSocketUrl(relay.port, sessions.tokenFor(sessionId)),
    holdTab: (targetId) => relay.holdTab(targetId),
    driverUsesWebAuthn: (targetId) => relay.driverUsesWebAuthn(targetId),
    takeTurn: createTurns(),
    endSession: async (sessionId) => {
      relay.disconnect(sessionId)
      const closed = await sessions.end(sessionId)
      if (closed > 0) logger.info(`closed ${closed} browser tab(s) left open by session ${sessionId}`)
    },
    stop: () =>
      (stopping ??= (async () => {
        observer?.stop()
        try {
          await chrome.stop()
        } finally {
          await resources.disposeAsync()
        }
      })()),
  }
}

async function buildLaunch(
  entry: SandboxEntryConfig,
  filesDir: string,
  profileDir: string,
): Promise<{ argv: string[]; env: Record<string, string> }> {
  const { runDir } = entry
  const entryFile = await realpath(join(import.meta.dir, 'sandbox-entry.ts'))
  const mounts: SandboxMount[] = [
    { type: 'bind', source: runDir, dest: runDir },
    // fd 3 is the anchored exchange directory passed in the spawn's stdio.
    { type: 'bind-fd', fd: 3, dest: filesDir },
    { type: 'bind-fd', fd: 4, dest: profileDir },
    { type: 'ro-bind', source: dirname(entryFile), dest: dirname(entryFile) },
  ]
  if (existsSync('/tmp/.X11-unix')) mounts.push({ type: 'ro-bind', source: '/tmp/.X11-unix', dest: '/tmp/.X11-unix' })
  const proc: SandboxProcStrategy = (await getProcBindSafetyVerdict()) === 'safe' ? 'proc-bind' : 'tmpfs'
  const display = process.env['DISPLAY']
  const { argv, spawnEnv } = buildSandboxedCommand(
    `exec bun ${shellQuote(entryFile)} ${shellQuote(JSON.stringify(entry))}`,
    {
      network: 'none',
      proc,
      procSelfExe: resolveProcSelfExe(),
      mounts,
      cwd: runDir,
      env: { set: { HOME: join(runDir, 'home'), ...(display === undefined ? {} : { DISPLAY: display }) } },
    },
  )
  return { argv, env: spawnEnv }
}

async function waitForBrowserSkillDaemon(home: string, lifetime: AbortSignal | undefined): Promise<void> {
  const timeout = AbortSignal.timeout(5_000)
  const signal = lifetime === undefined ? timeout : AbortSignal.any([lifetime, timeout])
  const metadata = Bun.file(join(home, 'daemon.json'))
  while (!signal.aborted) {
    if (await metadata.exists()) {
      const socket = connect(join(home, 'run', 'daemon.sock'))
      try {
        await once(socket, 'connect', { signal })
        return
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ECONNREFUSED'].includes(String(error.code)))) {
          throw error
        }
      } finally {
        socket.destroy()
      }
    }
    await delay(100, undefined, { signal })
  }
  signal.throwIfAborted()
}

// Operator-log only: a disconnected extension degrades one tool, so it never
// becomes a channel message.
async function reportBrowserSkill(bskHome: string, logger: ManagedBrowserLogger, signal: AbortSignal): Promise<void> {
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      signal.throwIfAborted()
      const status = Bun.spawn([BSK_BIN, 'status', '--json'], {
        env: { PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin', BSK_HOME: bskHome, BSK_AUTO_START: '0' },
        stdout: 'pipe',
        stderr: 'ignore',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
      })
      const out = await new Response(status.stdout).text()
      await status.exited
      try {
        const parsed = JSON.parse(out) as { browsers?: unknown[] }
        if ((parsed.browsers?.length ?? 0) > 0) {
          logger.info('BrowserSkill extension connected')
          return
        }
      } catch {
        // daemon not answering yet; retry below
      }
      await delay(1_000, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) logger.warn(`BrowserSkill status check failed: ${String(error)}`)
    return
  }
  logger.warn('BrowserSkill extension did not connect to its daemon; bsk commands will fail until it does')
}
