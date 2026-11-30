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
  urlFor: (tunnelName: string) => string | null
  tail: (tunnelName: string) => string[]
  subscribeToLogs: (tunnelName: string, cb: (line: string) => void) => () => void
}

const consoleLogger: TunnelManagerLogger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
}

export function createTunnelManager(options: TunnelManagerOptions): TunnelManager {
  const logger = options.logger ?? consoleLogger
  const handles = new Map<string, TunnelProviderHandle>()
  const resolveEnv = options.resolveEnv ?? ((name: string) => process.env[name])

  const quickRoutes: CloudflareQuickRoute[] = []
  for (const config of options.tunnels) {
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
    group.forEach((route, index) => {
      const handle = groupHandles[index]
      if (handle !== undefined) handles.set(route.config.name, handle)
    })
  }

  return {
    async start(): Promise<void> {
      await Promise.all(
        Array.from(handles.values()).map(async (h) => {
          try {
            await h.start()
          } catch (err) {
            logger.error(
              `[tunnels] ${h.snapshot().name}: start failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }),
      )
    },
    async stop(): Promise<void> {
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
      return Array.from(handles.values()).map((h) => h.snapshot())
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
