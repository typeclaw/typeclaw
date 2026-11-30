import type { TunnelConfig } from '@/tunnels'
import type { TunnelState } from '@/tunnels/types'

const PROMPT_TUNNEL_NAME = 'typevault'

// TypeVault serves each one-time page, and takes its upload, at `/r/<token>`.
const PROMPT_PAGE_ROUTE = '^/r/'

type PromptTunnelConfig = { typevault: { enabled: boolean; promptPort: number }; tunnels: readonly TunnelConfig[] }

// The one-time secret page must be reachable from the user's phone. An
// operator's own manual tunnel wins: one to the prompt port, or one named
// `typevault` with no port (a cloudflare-named tunnel, whose upstream is set in
// Cloudflare). Otherwise an enabled vault gets a free Cloudflare quick tunnel,
// so `vault_request` works with no setup. The page carries only ciphertext
// (the browser encrypts to the tier).
export function typevaultPromptTunnel(config: PromptTunnelConfig): TunnelConfig | undefined {
  const configured = config.tunnels.find(
    (entry) =>
      entry.for.kind === 'manual' &&
      (entry.upstreamPort === config.typevault.promptPort ||
        (entry.name === PROMPT_TUNNEL_NAME && entry.upstreamPort === undefined)),
  )
  if (configured !== undefined) return configured
  if (!config.typevault.enabled) return undefined
  // The tunnel manager keys tunnels by name, so a reused name would replace
  // an operator's tunnel instead of adding this one.
  const taken = new Set(config.tunnels.map((entry) => entry.name))
  let name = PROMPT_TUNNEL_NAME
  for (let suffix = 2; taken.has(name); suffix++) name = `${PROMPT_TUNNEL_NAME}-${suffix}`
  return { name, provider: 'cloudflare-quick', for: { kind: 'manual' }, upstreamPort: config.typevault.promptPort }
}

export type PromptTunnelStatus =
  | { status: 'ready'; url: string }
  | { status: 'tunnel-missing' }
  | { status: 'tunnel-starting' }
  | { status: 'tunnel-down'; name: string; detail: string }

export function promptTunnelStatus(
  config: PromptTunnelConfig,
  stateOf: (tunnelName: string) => TunnelState | null,
): PromptTunnelStatus {
  const tunnel = typevaultPromptTunnel(config)
  if (tunnel === undefined) return { status: 'tunnel-missing' }
  const state = stateOf(tunnel.name)
  if (state === null) return { status: 'tunnel-starting' }
  // A tunnel that failed or is waiting to retry (a Cloudflare rate limit can
  // last minutes) will not work in a moment; say why instead of inviting the
  // agent to poll. A failed named tunnel still carries its configured hostname,
  // so failure wins over a URL. A live quick tunnel stays usable while its
  // upstream is unreachable: the page server binds on the first request.
  if (state.status === 'permanently-failed') return down(tunnel.name, state.detail)
  if (state.url !== null) return { status: 'ready', url: state.url }
  if (state.status === 'unhealthy') return down(tunnel.name, state.detail)
  return { status: 'tunnel-starting' }
}

function down(name: string, detail: string): PromptTunnelStatus {
  return { status: 'tunnel-down', name, detail }
}

// The ingress path for `tunnel` on a shared quick tunnel. Only the secret-page
// tunnel an enabled vault generates for itself is narrowed to the page route.
// An operator's own tunnel to the prompt port may front an app that serves
// other paths there, so it keeps its whole host.
export function promptTunnelRoutePath(config: PromptTunnelConfig, tunnel: TunnelConfig): string | undefined {
  if (!config.typevault.enabled) return undefined
  const prompt = typevaultPromptTunnel(config)
  if (prompt === undefined || config.tunnels.some((entry) => entry.name === prompt.name)) return undefined
  return prompt.name === tunnel.name ? PROMPT_PAGE_ROUTE : undefined
}

export function runtimeTunnels(config: PromptTunnelConfig): TunnelConfig[] {
  const prompt = typevaultPromptTunnel(config)
  return prompt === undefined || config.tunnels.includes(prompt) ? [...config.tunnels] : [...config.tunnels, prompt]
}
