import type { Unsubscribe } from '@/stream'

import { createLogRing, type LogLineSubscriber, type LogRing } from '../log-ring'
import { extractQuickTunnelUrl } from '../quick-url-parser'
import type { TunnelConfig, TunnelProviderHandle, TunnelProviderLogger, TunnelState } from '../types'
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

export type CloudflareQuickProviderOptions = {
  config: TunnelConfig
  upstreamPort: number
  onUrlChange: (url: string) => void
  binary?: string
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

const consoleLogger: TunnelProviderLogger = {
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
}

export type CloudflareQuickProviderHandle = TunnelProviderHandle & {
  tail: () => string[]
  subscribeToLogs: (cb: LogLineSubscriber) => Unsubscribe
}

export function createCloudflareQuickProvider(options: CloudflareQuickProviderOptions): CloudflareQuickProviderHandle {
  const { config, upstreamPort, onUrlChange } = options
  if (config.provider !== 'cloudflare-quick') {
    throw new Error(`createCloudflareQuickProvider: provider must be 'cloudflare-quick', got '${config.provider}'`)
  }
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    throw new Error(`tunnel '${config.name}' (cloudflare-quick): upstreamPort must be a valid TCP port`)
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
  const logs = createLogRing()
  const state: TunnelState = {
    name: config.name,
    provider: 'cloudflare-quick',
    for: config.for,
    url: null,
    status: 'stopped',
    lastUrlAt: null,
    detail: '',
  }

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
    if (broadcastedUrl !== url) {
      broadcastedUrl = url
      onUrlChange(url)
    }
    await reprobeUpstream(generation)
  }

  async function reprobeUpstream(generation: number): Promise<void> {
    if (generation !== launchGeneration || !started || stopping || state.url === null) return
    const reachable = await probeUpstream(upstreamPort)
    if (generation !== launchGeneration || !started || stopping || state.url === null) return
    if (reachable) {
      state.status = 'healthy'
      state.detail = 'quick tunnel URL emitted; upstream reachable'
      clearRecheckTimer()
      return
    }
    state.status = 'unhealthy'
    state.detail = `quick tunnel URL emitted but upstream 127.0.0.1:${upstreamPort} is not reachable (requests will 502)`
    clearRecheckTimer()
    recheckTimer = setTimeout(() => {
      recheckTimer = null
      void reprobeUpstream(generation)
    }, upstreamRecheckMs)
  }

  async function launch(): Promise<void> {
    if (!started || stopping) return

    const generation = ++launchGeneration
    attemptEmittedUrl = false
    state.status = 'starting'
    state.detail = 'starting cloudflared'
    let spawned: Bun.Subprocess<'ignore', 'ignore', 'pipe'>
    try {
      spawned = Bun.spawn(
        [binary, 'tunnel', '--url', `http://127.0.0.1:${upstreamPort}`, '--no-autoupdate', '--metrics', '127.0.0.1:0'],
        { stdout: 'ignore', stderr: 'pipe' },
      )
    } catch (err) {
      if (isBinaryNotFound(err)) {
        state.status = 'permanently-failed'
        state.detail = MISSING_BINARY_DETAIL
        logger.error(`[tunnels] ${config.name}: ${MISSING_BINARY_DETAIL}`)
        return
      }
      throw err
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
      // A quick tunnel's URL dies with its process; the next launch gets a new one.
      state.url = null
      state.status = 'unhealthy'
      state.detail = `cloudflared exited ${code}`
      await Promise.race([stderrDone, sleep(stderrDrainMs)])
      if (!started || stopping || launchGeneration !== exitGeneration) return
      handleExit(code, output)
    })
  }

  function handleExit(code: number, output: LaunchOutput): void {
    if (output.rateLimited && !attemptEmittedUrl) {
      consecutiveRateLimits += 1
      const base = rateLimitBackoffMs[Math.min(consecutiveRateLimits - 1, rateLimitBackoffMs.length - 1)] ?? 600_000
      const delay = Math.round(base * (1 + jitter() / 2))
      state.status = 'unhealthy'
      state.detail = `Cloudflare is rate-limiting quick tunnel creation from this host (HTTP 429); retrying in ${Math.ceil(delay / 1000)}s`
      logger.warn(`[tunnels] ${config.name}: ${state.detail}`)
      scheduleLaunch(delay)
      return
    }
    if (!attemptEmittedUrl) restartFailuresWithoutUrl += 1
    if (restartFailuresWithoutUrl >= maxConsecutiveFailuresWithoutUrl) {
      state.status = 'permanently-failed'
      state.detail = `cloudflared exited ${code}; retry cap reached before URL emission`
      logger.error(`[tunnels] ${config.name}: ${state.detail}${lastOutput(output.lastLine)}`)
      return
    }

    state.status = 'unhealthy'
    state.detail = `cloudflared exited ${code}; restarting`
    const delay = restartBackoffMs[Math.min(restartFailuresWithoutUrl - 1, restartBackoffMs.length - 1)] ?? 30_000
    logger.warn(
      `[tunnels] ${config.name}: cloudflared exited ${code}; restarting in ${delay}ms${lastOutput(output.lastLine)}`,
    )
    scheduleLaunch(delay)
  }

  function scheduleLaunch(delay: number): void {
    retryTimer = setTimeout(() => {
      retryTimer = null
      void launch()
    }, delay)
  }

  return {
    async start(): Promise<void> {
      if (started) return
      started = true
      stopping = false
      restartFailuresWithoutUrl = 0
      consecutiveRateLimits = 0
      await launch()
    },
    async stop(): Promise<void> {
      if (!started && proc === null) return
      started = false
      stopping = true
      broadcastedUrl = null
      launchGeneration += 1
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

      stopping = false
      state.status = 'stopped'
      state.detail = ''
    },
    snapshot(): TunnelState {
      return { ...state }
    },
    tail(): string[] {
      return logs.snapshot()
    },
    subscribeToLogs(cb: LogLineSubscriber): Unsubscribe {
      return logs.subscribe(cb)
    },
  }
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
