import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Unsubscribe } from '@/stream'

import { createLogRing, type LogLineSubscriber, type LogRing } from '../log-ring'
import { extractQuickTunnelUrl } from '../quick-url-parser'
import type { TunnelConfig, TunnelProviderHandle, TunnelProviderLogger, TunnelState, TunnelStatus } from '../types'
import { isUpstreamReachable, type UpstreamProbe } from '../upstream-probe'
import { isBinaryNotFound, MISSING_BINARY_DETAIL } from './cloudflared-binary'

const DEFAULT_BINARY = 'cloudflared'
const DEFAULT_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000, 10_000, 30_000]
const DEFAULT_MAX_FAILURES_WITHOUT_URL = 10
// trycloudflare.com answers tunnel creation with HTTP 429 (Cloudflare error
// 1015) once a host has created too many quick tunnels. The block lifts on its
// own, and every retry inside it counts against the same host, so back off for
// minutes, with jitter so agents restarted together do not retry in lockstep,
// and never give up for good.
const DEFAULT_RATE_LIMIT_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000]
// Older cloudflared prints the 429 status line and the 1015 body; newer
// releases print only "quick tunnel provisioning failed with status 429".
const RATE_LIMITED_PATTERN = /429 Too Many Requests|error code: 1015|quick tunnel provisioning failed with status 429\b/
const DEFAULT_STOP_GRACE_MS = 5_000
const DEFAULT_UPSTREAM_RECHECK_MS = 2_000
const DEFAULT_STDERR_DRAIN_MS = 1_000

// One tunnel served by a quick tunnel process. `path` is a cloudflared ingress
// path regex; a lone route may omit it to receive the whole hostname.
export type CloudflareQuickRoute = {
  config: TunnelConfig
  upstreamPort: number
  path?: string
}

export type CloudflareQuickProviderOptions = {
  routes: CloudflareQuickRoute[]
  onUrlChange: (url: string) => void
  binary?: string
  // Parent directory for a shared tunnel's ingress config. Defaults to tmpdir().
  configRoot?: string
  restartBackoffMs?: number[]
  maxConsecutiveFailuresWithoutUrl?: number
  rateLimitBackoffMs?: number[]
  // Returns [0, 1); adds up to 50% to each rate-limit delay.
  jitter?: () => number
  stopGraceMs?: number
  probeUpstream?: UpstreamProbe
  upstreamRecheckMs?: number
  stderrDrainMs?: number
  logger?: TunnelProviderLogger
}

// What one cloudflared launch printed. Each launch gets its own record so a
// stopped launch's late stderr cannot describe its replacement's exit.
type LaunchOutput = { lastLine: string; rateLimited: boolean }

type RouteHealth = { status: TunnelStatus; detail: string }

const consoleLogger: TunnelProviderLogger = {
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
}

// Runs one cloudflared quick tunnel for every route and returns one handle per
// route, in order. Every quick tunnel costs a creation call to trycloudflare,
// which rate-limits creations per IP, so routes share a single process and its
// URL. All handles drive that one process: starting or stopping any of them
// starts or stops the tunnel for every route.
export function createCloudflareQuickProvider(options: CloudflareQuickProviderOptions): TunnelProviderHandle[] {
  const { routes, onUrlChange } = options
  for (const { config, upstreamPort } of routes) {
    if (config.provider !== 'cloudflare-quick') {
      throw new Error(`createCloudflareQuickProvider: provider must be 'cloudflare-quick', got '${config.provider}'`)
    }
    if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
      throw new Error(`tunnel '${config.name}' (cloudflare-quick): upstreamPort must be a valid TCP port`)
    }
  }
  if (routes.length > 1 && routes.some((route) => route.path === undefined)) {
    throw new Error('createCloudflareQuickProvider: every route in a shared quick tunnel needs a path')
  }

  const binary = options.binary ?? DEFAULT_BINARY
  const restartBackoffMs = options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS
  const maxConsecutiveFailuresWithoutUrl = options.maxConsecutiveFailuresWithoutUrl ?? DEFAULT_MAX_FAILURES_WITHOUT_URL
  const rateLimitBackoffMs = options.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS
  const jitter = options.jitter ?? Math.random
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
  const probeUpstream = options.probeUpstream ?? isUpstreamReachable
  const upstreamRecheckMs = options.upstreamRecheckMs ?? DEFAULT_UPSTREAM_RECHECK_MS
  const stderrDrainMs = options.stderrDrainMs ?? DEFAULT_STDERR_DRAIN_MS
  const logger = options.logger ?? consoleLogger
  const label = routes.map((route) => route.config.name).join(', ')
  const logs = createLogRing()
  // Process-wide state. Once the URL is out, each route's own upstream probe
  // decides its status, so a down upstream marks only the tunnels it serves.
  const state: { url: string | null; status: TunnelStatus; lastUrlAt: number | null; detail: string } = {
    url: null,
    status: 'stopped',
    lastUrlAt: null,
    detail: '',
  }
  const routeHealth = new Map<string, RouteHealth>()
  const stateListeners = new Set<() => void>()
  const notifyState = (): void => {
    for (const listener of [...stateListeners]) listener()
  }
  let configDir: string | null = null

  let started = false
  let stopping = false
  let proc: ReturnType<typeof Bun.spawn> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let recheckTimer: ReturnType<typeof setTimeout> | null = null
  let restartFailuresWithoutUrl = 0
  let attemptEmittedUrl = false
  let consecutiveRateLimits = 0
  let broadcastedUrl: string | null = null
  // Identifies the current live cloudflared attempt. Bumped on every launch, on
  // process exit, and on stop. A probe captures the generation it was started
  // under; if the process exits (into restart backoff) or the tunnel is stopped
  // while a probe is in flight, the resolved probe sees a stale generation and
  // bails — so it can never mark a dead process's tunnel healthy.
  let launchGeneration = 0

  function clearRecheckTimer(): void {
    if (recheckTimer !== null) {
      clearTimeout(recheckTimer)
      recheckTimer = null
    }
  }

  // cloudflared emits the URL once, but the upstream service may still be
  // booting. We broadcast the URL immediately (channel adapters need it) yet
  // gate `healthy` on a real upstream probe, re-checking on an interval so the
  // status flips to healthy the moment the service comes up — and surfaces a
  // 502-explaining detail until then.
  async function onQuickUrl(url: string, generation: number): Promise<void> {
    if (generation !== launchGeneration) return
    attemptEmittedUrl = true
    restartFailuresWithoutUrl = 0
    consecutiveRateLimits = 0
    state.url = url
    state.lastUrlAt = Date.now()
    notifyState()
    if (broadcastedUrl !== url) {
      broadcastedUrl = url
      onUrlChange(url)
    }
    await reprobeUpstream(generation)
  }

  async function reprobeUpstream(generation: number): Promise<void> {
    if (generation !== launchGeneration || !started || stopping || state.url === null) return
    const reachable = await Promise.all(routes.map((route) => probeUpstream(route.upstreamPort)))
    if (generation !== launchGeneration || !started || stopping || state.url === null) return
    clearRecheckTimer()
    routes.forEach((route, index) => {
      routeHealth.set(
        route.config.name,
        reachable[index]
          ? { status: 'healthy', detail: 'quick tunnel URL emitted; upstream reachable' }
          : {
              status: 'unhealthy',
              detail: `quick tunnel URL emitted but upstream 127.0.0.1:${route.upstreamPort} is not reachable (requests will 502)`,
            },
      )
    })
    if (reachable.every(Boolean)) return
    recheckTimer = setTimeout(() => {
      recheckTimer = null
      void reprobeUpstream(generation)
    }, upstreamRecheckMs)
  }

  async function launch(): Promise<void> {
    if (!started || stopping) return

    const generation = ++launchGeneration
    attemptEmittedUrl = false
    routeHealth.clear()
    state.status = 'starting'
    state.detail = 'starting cloudflared'
    let origin: string[]
    try {
      origin = originArgs()
    } catch (err) {
      state.status = 'permanently-failed'
      state.detail = `could not write the cloudflared ingress config: ${err instanceof Error ? err.message : String(err)}`
      logger.error(`[tunnels] ${label}: ${state.detail}`)
      notifyState()
      return
    }
    let spawned: Bun.Subprocess<'ignore', 'ignore', 'pipe'>
    try {
      spawned = Bun.spawn([binary, 'tunnel', ...origin, '--no-autoupdate', '--metrics', '127.0.0.1:0'], {
        stdout: 'ignore',
        stderr: 'pipe',
      })
    } catch (err) {
      // Nothing runs or retries after a failed spawn, so record why it failed.
      state.status = 'permanently-failed'
      state.detail = isBinaryNotFound(err)
        ? MISSING_BINARY_DETAIL
        : `could not start cloudflared: ${err instanceof Error ? err.message : String(err)}`
      logger.error(`[tunnels] ${label}: ${state.detail}`)
      notifyState()
      return
    }
    proc = spawned

    const output: LaunchOutput = { lastLine: '', rateLimited: false }
    const stderrDone = pumpStderr(spawned.stderr, logs, (line) => {
      if (line.trim() !== '') output.lastLine = line.trim()
      if (RATE_LIMITED_PATTERN.test(line)) output.rateLimited = true
      const url = extractQuickTunnelUrl(line)
      if (url === null) return
      void onQuickUrl(url, generation)
    }).catch(() => {})

    void spawned.exited.then(async (code) => {
      if (proc !== spawned) return
      proc = null
      if (!started || stopping) return
      // Retire the dead process at once so its probes cannot mark it healthy,
      // then give stderr a bounded window to deliver the cause: the exit can
      // resolve before the last lines are pumped, and a helper process can hold
      // the pipe open long after cloudflared is gone.
      const exitGeneration = ++launchGeneration
      clearRecheckTimer()
      routeHealth.clear()
      // A quick tunnel's URL dies with its process; the next launch gets a new one.
      state.url = null
      state.status = 'unhealthy'
      state.detail = `cloudflared exited ${code}`
      await Promise.race([stderrDone, sleep(stderrDrainMs)])
      if (!started || stopping || launchGeneration !== exitGeneration) return
      handleExit(code, output)
      notifyState()
    })
  }

  // A lone route takes plain `--url`. Several routes need ingress rules, which
  // cloudflared reads from a config file; quick mode still needs `--url` set,
  // but configured ingress takes precedence over it.
  function originArgs(): string[] {
    const [first] = routes
    if (first === undefined) throw new Error('createCloudflareQuickProvider: at least one route is required')
    const fallbackUrl = `http://127.0.0.1:${first.upstreamPort}`
    if (routes.length === 1) return ['--url', fallbackUrl]
    if (configDir === null) {
      const dir = mkdtempSync(join(options.configRoot ?? tmpdir(), 'typeclaw-cloudflared-'))
      try {
        writeFileSync(join(dir, 'config.yml'), renderIngressConfig(routes), 'utf8')
      } catch (err) {
        rmSync(dir, { recursive: true, force: true })
        throw err
      }
      configDir = dir
    }
    return ['--config', join(configDir, 'config.yml'), '--url', fallbackUrl]
  }

  function handleExit(code: number, output: LaunchOutput): void {
    if (output.rateLimited && !attemptEmittedUrl) {
      consecutiveRateLimits += 1
      const base = rateLimitBackoffMs[Math.min(consecutiveRateLimits - 1, rateLimitBackoffMs.length - 1)] ?? 600_000
      const delay = Math.round(base * (1 + jitter() / 2))
      state.status = 'unhealthy'
      state.detail = `Cloudflare is rate-limiting quick tunnel creation from this host (HTTP 429); retrying in ${Math.ceil(delay / 1000)}s`
      logger.warn(`[tunnels] ${label}: ${state.detail}`)
      scheduleLaunch(delay)
      return
    }
    if (!attemptEmittedUrl) restartFailuresWithoutUrl += 1
    if (restartFailuresWithoutUrl >= maxConsecutiveFailuresWithoutUrl) {
      state.status = 'permanently-failed'
      state.detail = `cloudflared exited ${code}; retry cap reached before URL emission`
      logger.error(`[tunnels] ${label}: ${state.detail}${lastOutput(output.lastLine)}`)
      return
    }

    state.status = 'unhealthy'
    state.detail = `cloudflared exited ${code}; restarting`
    const delay = restartBackoffMs[Math.min(restartFailuresWithoutUrl - 1, restartBackoffMs.length - 1)] ?? 30_000
    logger.warn(
      `[tunnels] ${label}: cloudflared exited ${code}; restarting in ${delay}ms${lastOutput(output.lastLine)}`,
    )
    scheduleLaunch(delay)
  }

  function scheduleLaunch(delay: number): void {
    retryTimer = setTimeout(() => {
      retryTimer = null
      void launch()
    }, delay)
  }

  async function start(): Promise<void> {
    if (started) return
    started = true
    stopping = false
    restartFailuresWithoutUrl = 0
    consecutiveRateLimits = 0
    await launch()
  }

  async function stop(): Promise<void> {
    if (!started && proc === null) return
    started = false
    stopping = true
    broadcastedUrl = null
    launchGeneration += 1
    routeHealth.clear()
    clearRecheckTimer()
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }

    const running = proc
    proc = null
    if (running !== null) {
      running.kill('SIGTERM')
      await Promise.race([
        running.exited,
        sleep(stopGraceMs).then(() => {
          running.kill('SIGKILL')
          return running.exited
        }),
      ])
    }
    if (configDir !== null) {
      rmSync(configDir, { recursive: true, force: true })
      configDir = null
    }

    stopping = false
    state.status = 'stopped'
    state.detail = ''
    notifyState()
  }

  return routes.map(({ config }) => ({
    start,
    stop,
    snapshot(): TunnelState {
      const health = routeHealth.get(config.name)
      return {
        name: config.name,
        provider: 'cloudflare-quick',
        for: config.for,
        url: state.url,
        status: health?.status ?? state.status,
        lastUrlAt: state.lastUrlAt,
        detail: health?.detail ?? state.detail,
      }
    },
    tail(): string[] {
      return logs.snapshot()
    },
    subscribeToState(cb: () => void): Unsubscribe {
      stateListeners.add(cb)
      return () => stateListeners.delete(cb)
    },
    subscribeToLogs(cb: LogLineSubscriber): Unsubscribe {
      return logs.subscribe(cb)
    },
  }))
}

// JSON is valid YAML, so the ingress config needs no YAML quoting rules.
// Paths no route claims get 404.
function renderIngressConfig(routes: CloudflareQuickRoute[]): string {
  const ingress = [
    ...routes.map((route) => ({ path: route.path, service: `http://127.0.0.1:${route.upstreamPort}` })),
    { service: 'http_status:404' },
  ]
  return `${JSON.stringify({ ingress }, null, 2)}\n`
}

async function pumpStderr(
  stream: ReadableStream<Uint8Array> | null,
  logs: LogRing,
  onLine: (line: string) => void,
): Promise<void> {
  if (stream === null) return
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffered += decoder.decode(value, { stream: true })
      let newlineIndex = buffered.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = buffered.slice(0, newlineIndex).replace(/\r$/, '')
        logs.append(line)
        onLine(line)
        buffered = buffered.slice(newlineIndex + 1)
        newlineIndex = buffered.indexOf('\n')
      }
    }
    buffered += decoder.decode()
    if (buffered !== '') {
      const line = buffered.replace(/\r$/, '')
      logs.append(line)
      onLine(line)
    }
  } finally {
    reader.releaseLock()
  }
}

function lastOutput(line: string): string {
  return line === '' ? '' : `; last output: ${line}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
