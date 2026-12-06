import type { TunnelConfig } from '@/tunnels'
import type { TunnelState } from '@/tunnels/types'

import { isTypevaultLive } from './envelope-store'
import { startPromptRelay } from './prompt-relay'

const PROMPT_TUNNEL_NAME = 'typevault'

// TypeVault serves each one-time page, and takes its upload, at `/r/<token>`.
const PROMPT_PAGE_ROUTE = '^/r/'

type PromptTunnelConfig = {
  typevault: { enabled: boolean; promptPort: number }
  tunnels: readonly TunnelConfig[]
  channels?: { github?: { webhookPort: number } }
}

// The one-time secret page must be reachable from the user's phone. An
// operator's own manual tunnel wins: one to the prompt port, or one named
// `typevault` with no port (a cloudflare-named tunnel, whose upstream is set in
// Cloudflare). Otherwise a migrated, enabled vault gets a free Cloudflare quick tunnel,
// so `vault_request` works with no setup. The page carries only ciphertext
// (the browser encrypts to the tier).
export function promptTunnelName(config: PromptTunnelConfig, agentDir: string): string | undefined {
  const configured = config.tunnels.find(
    (entry) =>
      entry.for.kind === 'manual' &&
      (entry.upstreamPort === config.typevault.promptPort ||
        (entry.name === PROMPT_TUNNEL_NAME && entry.upstreamPort === undefined)),
  )
  if (configured !== undefined) return configured.name
  if (!isTypevaultLive(config.typevault.enabled, agentDir)) return undefined
  // The tunnel manager keys tunnels by name, so a reused name would replace
  // an operator's tunnel instead of adding this one.
  const taken = new Set(config.tunnels.map((entry) => entry.name))
  let name = PROMPT_TUNNEL_NAME
  for (let suffix = 2; taken.has(name); suffix++) name = `${PROMPT_TUNNEL_NAME}-${suffix}`
  return name
}

export type PromptTunnelStatus =
  | { status: 'ready'; url: string }
  | { status: 'tunnel-missing' }
  | { status: 'tunnel-starting' }
  | { status: 'tunnel-down'; name: string; detail: string }

export function promptTunnelStatus(
  name: string | undefined,
  stateOf: (tunnelName: string) => TunnelState | null,
): PromptTunnelStatus {
  if (name === undefined) return { status: 'tunnel-missing' }
  const state = stateOf(name)
  if (state === null) return { status: 'tunnel-starting' }
  // A tunnel that failed or is waiting to retry (a Cloudflare rate limit can
  // last minutes) will not work in a moment; say why instead of inviting the
  // agent to poll. A failed named tunnel still carries its configured hostname,
  // so failure wins over a URL. A live quick tunnel stays usable while its
  // upstream is unreachable: the page server binds on the first request.
  if (state.status === 'permanently-failed') return down(name, state.detail)
  if (state.url !== null) return { status: 'ready', url: state.url }
  if (state.status === 'unhealthy') return down(name, state.detail)
  return { status: 'tunnel-starting' }
}

function down(name: string, detail: string): PromptTunnelStatus {
  return { status: 'tunnel-down', name, detail }
}

export async function runtimeTunnels(
  config: PromptTunnelConfig,
  agentDir: string,
  serverPort = 0,
  startRelay = startPromptRelay,
) {
  const name = promptTunnelName(config, agentDir)
  const tunnels = [...config.tunnels]
  if (name === undefined || tunnels.some((entry) => entry.name === name)) {
    return { tunnels, routePath: () => undefined, stop() {} }
  }
  const reservedPorts = new Set([
    serverPort,
    config.typevault.promptPort,
    config.channels?.github?.webhookPort,
    ...tunnels.map((tunnel) => tunnel.upstreamPort),
  ])
  // Keep rejected allocations bound until the kernel gives us a free port
  // that none of the runtime's later listeners needs.
  const rejected = []
  let relay
  try {
    relay = await startRelay(agentDir, config.typevault.promptPort)
    while (reservedPorts.has(relay.port)) {
      rejected.push(relay)
      relay = await startRelay(agentDir, config.typevault.promptPort)
    }
  } finally {
    for (const held of rejected) held.stop()
  }
  tunnels.push({ name, provider: 'cloudflare-quick', for: { kind: 'manual' }, upstreamPort: relay.port })
  return {
    tunnels,
    routePath: (tunnel: TunnelConfig) => (tunnel.name === name ? PROMPT_PAGE_ROUTE : undefined),
    stop: relay.stop,
  }
}
