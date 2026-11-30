import type { Stream } from '@/stream'

import { createCloudflareNamedProvider } from './providers/cloudflare-named'
import { createCloudflareQuickProvider, type CloudflareQuickRoute } from './providers/cloudflare-quick'
import { createExternalProvider } from './providers/external'
import type { TunnelConfig, TunnelProviderHandle, TunnelState, TunnelUrlChangedPayload } from './types'

export type TunnelManagerLogger = {
  info: (m: string) => void
  warn: (m: string) => void
  error: (m: string) => void
}

export type TunnelManagerOptions = {
  tunnels: TunnelConfig[]
  stream: Stream
  resolveChannelUpstreamPort?: (channelName: string) => number | null
  // Ingress path regex a cloudflare-quick tunnel's service owns, or undefined
  // when it serves the whole hostname. Quick tunnels with a path share one
  // cloudflared process; path-less ones keep their own.
  resolveRoutePath?: (config: TunnelConfig) => string | undefined
  // Whether a tunnel waits for its first `use()` instead of starting at boot.
  // Only for tunnels whose consumer is runtime code that calls `use()`: a
  // tunnel serving outside traffic (webhooks, an operator's app) must exist
  // before anyone asks. A shared quick tunnel starts at boot if any route on it
  // does.
  resolveStartOnDemand?: (config: TunnelConfig) => boolean
  // How long `use()` waits for a starting tunnel's URL. Defaults to 20s.
  useTimeoutMs?: number
  cloudflareQuickBinary?: string
  cloudflareNamedBinary?: string
  // Reads an env var by name. Defaults to `process.env[name]` in production.
  // Parameterized so tests can drive the named-provider token path without
  // poking global env and so the manager stays a pure function of its inputs.
  resolveEnv?: (name: string) => string | undefined
  logger?: TunnelManagerLogger
}

export type TunnelManager = {
  start: () => Promise<void>
  stop: () => Promise<void>
  snapshot: () => TunnelState[]
  // Starts the tunnel if it is not running and, while it is starting, waits up
  // to `useTimeoutMs` for it to settle (URL, failure, or retry backoff) or for
  // `signal` to abort. Resolves to its state either way, or null for an unknown
  // name. Once `stop()` begins it no longer starts anything.
  use: (tunnelName: string, signal?: AbortSignal) => Promise<TunnelState | null>
  urlFor: (tunnelName: string) => string | null
  tail: (tunnelName: string) => string[]
  subscribeToLogs: (tunnelName: string, cb: (line: string) => void) => () => void
}

const DEFAULT_USE_TIMEOUT_MS = 20_000

const consoleLogger: TunnelManagerLogger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
}

export function createTunnelManager(options: TunnelManagerOptions): TunnelManager {
  const logger = options.logger ?? consoleLogger
  const handles = new Map<string, TunnelProviderHandle>()
  const resolveEnv = options.resolveEnv ?? ((name: string) => process.env[name])

  const startsOnDemand = (config: TunnelConfig): boolean => options.resolveStartOnDemand?.(config) ?? false
  const onDemand = new Set<string>()
  const quickRoutes: CloudflareQuickRoute[] = []
  for (const config of options.tunnels) {
    if (config.provider !== 'cloudflare-quick' && startsOnDemand(config)) onDemand.add(config.name)
    const onUrlChange = (url: string): void => publishUrlChange(options.stream, config, url, logger)
    switch (config.provider) {
      case 'external':
        handles.set(config.name, createExternalProvider({ config, onUrlChange }))
        break
      case 'cloudflare-named':
        handles.set(
          config.name,
          createCloudflareNamedProvider({
            config,
            onUrlChange,
            resolveToken: () => (config.tokenEnv !== undefined ? resolveEnv(config.tokenEnv) : undefined),
            binary: options.cloudflareNamedBinary,
            logger,
          }),
        )
        break
      case 'cloudflare-quick':
        quickRoutes.push({
          config,
          upstreamPort: resolveUpstreamPort(config, options.resolveChannelUpstreamPort),
          path: options.resolveRoutePath?.(config),
        })
        break
    }
  }
  for (const group of groupQuickRoutes(quickRoutes)) {
    const groupHandles = createCloudflareQuickProvider({
      routes: group,
      onUrlChange: (url) => {
        for (const route of group) publishUrlChange(options.stream, route.config, url, logger)
      },
      binary: options.cloudflareQuickBinary,
      logger,
    })
    const groupOnDemand = group.every((route) => startsOnDemand(route.config))
    group.forEach((route, index) => {
      const handle = groupHandles[index]
      if (handle !== undefined) handles.set(route.config.name, handle)
      if (groupOnDemand) onDemand.add(route.config.name)
    })
  }
  const useTimeoutMs = options.useTimeoutMs ?? DEFAULT_USE_TIMEOUT_MS
  let stopped = false

  async function startHandle(handle: TunnelProviderHandle): Promise<void> {
    try {
      await handle.start()
    } catch (err) {
      logger.error(
        `[tunnels] ${handle.snapshot().name}: start failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  return {
    async start(): Promise<void> {
      await Promise.all(
        Array.from(handles.entries())
          .filter(([name]) => !onDemand.has(name))
          .map(([, handle]) => startHandle(handle)),
      )
    },
    async use(tunnelName: string, signal?: AbortSignal): Promise<TunnelState | null> {
      const handle = handles.get(tunnelName)
      if (handle === undefined) return null
      // After teardown begins, a late caller must not launch a process that no
      // cleanup pass will stop.
      if (stopped || signal?.aborted) return handle.snapshot()
      await startHandle(handle)
      // Wait only while cloudflared is starting. A URL, a terminal failure, or a
      // retry backoff (a rate limit lasts minutes) is the answer now.
      let unsubscribe: () => void = () => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      try {
        await new Promise<void>((resolve) => {
          const settle = (): void => {
            const state = handle.snapshot()
            if (state.url !== null || state.status !== 'starting') resolve()
          }
          unsubscribe = handle.subscribeToState?.(settle) ?? (() => {})
          timer = setTimeout(resolve, useTimeoutMs)
          onAbort = resolve
          signal?.addEventListener('abort', onAbort, { once: true })
          // The caller may have aborted while the tunnel was starting.
          if (signal?.aborted) resolve()
          settle()
        })
      } finally {
        clearTimeout(timer)
        unsubscribe()
        if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      }
      return handle.snapshot()
    },
    async stop(): Promise<void> {
      stopped = true
      await Promise.all(
        Array.from(handles.values()).map((h) =>
          h.stop().catch((err: unknown) => {
            logger.warn(
              `[tunnels] ${h.snapshot().name}: stop failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }),
        ),
      )
    },
    snapshot(): TunnelState[] {
      return Array.from(handles.entries()).map(([name, handle]) => {
        const state = handle.snapshot()
        return onDemand.has(name) && state.status === 'stopped' ? { ...state, detail: 'starts on first use' } : state
      })
    },
    urlFor(tunnelName: string): string | null {
      return handles.get(tunnelName)?.snapshot().url ?? null
    },
    tail(tunnelName: string): string[] {
      return handles.get(tunnelName)?.tail() ?? []
    },
    subscribeToLogs(tunnelName: string, cb: (line: string) => void): () => void {
      return handles.get(tunnelName)?.subscribeToLogs(cb) ?? (() => {})
    },
  }
}

// Each quick tunnel creation counts against trycloudflare's per-IP rate limit,
// so routed tunnels share a single process. A path-less tunnel serves an
// arbitrary web app; on the shared hostname it would share a browser origin
// with the TypeVault secret page (a root-scoped service worker could control
// it), so each keeps its own process and hostname.
function groupQuickRoutes(routes: CloudflareQuickRoute[]): CloudflareQuickRoute[][] {
  const shared = routes.filter((route) => route.path !== undefined)
  const separate = routes.filter((route) => route.path === undefined).map((route) => [route])
  return shared.length === 0 ? separate : [shared, ...separate]
}

function resolveUpstreamPort(
  config: TunnelConfig,
  resolveChannelUpstreamPort: TunnelManagerOptions['resolveChannelUpstreamPort'],
): number {
  if (config.for.kind === 'manual') {
    if (config.upstreamPort === undefined) {
      throw new Error(`tunnel '${config.name}' (cloudflare-quick): upstreamPort is required for manual tunnels`)
    }
    return config.upstreamPort
  }

  const upstreamPort = resolveChannelUpstreamPort?.(config.for.name) ?? null
  if (upstreamPort === null) {
    throw new Error(
      `tunnel '${config.name}' (cloudflare-quick): no upstream port resolved for channel '${config.for.name}'`,
    )
  }
  return upstreamPort
}

function publishUrlChange(stream: Stream, config: TunnelConfig, url: string, logger: TunnelManagerLogger): void {
  const payload: TunnelUrlChangedPayload = {
    kind: 'tunnel-url-changed',
    tunnelName: config.name,
    url,
    for: config.for,
    rotatedAt: new Date().toISOString(),
  }
  stream.publish({ target: { kind: 'broadcast' }, payload })
  logger.info(`[tunnels] ${config.name}: URL set to ${url}`)
}
