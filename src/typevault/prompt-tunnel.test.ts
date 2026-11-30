import { describe, expect, test } from 'bun:test'

import type { TunnelConfig } from '@/tunnels'
import type { TunnelState } from '@/tunnels/types'

import { promptTunnelRoutePath, promptTunnelStatus, runtimeTunnels, typevaultPromptTunnel } from './prompt-tunnel'

const PROMPT_PORT = 9100

const webhook: TunnelConfig = {
  name: 'github-webhook',
  provider: 'cloudflare-quick',
  for: { kind: 'channel', name: 'github' },
}

describe('typevault prompt tunnel', () => {
  test('an enabled vault with no tunnel of its own gets a quick tunnel to the prompt port', () => {
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [webhook] }

    expect(runtimeTunnels(config)).toEqual([
      webhook,
      { name: 'typevault', provider: 'cloudflare-quick', for: { kind: 'manual' }, upstreamPort: PROMPT_PORT },
    ])
  })

  test("the operator's own tunnel to the prompt port is used instead of adding one", () => {
    const own: TunnelConfig = {
      name: 'vault',
      provider: 'external',
      for: { kind: 'manual' },
      upstreamPort: PROMPT_PORT,
      externalUrl: 'https://vault.example.com',
    }
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [own] }

    expect(typevaultPromptTunnel(config)).toBe(own)
    expect(runtimeTunnels(config)).toEqual([own])
  })

  test('a named Cloudflare tunnel called typevault serves the page, without an upstreamPort', () => {
    const named: TunnelConfig = {
      name: 'typevault',
      provider: 'cloudflare-named',
      for: { kind: 'manual' },
      hostname: 'https://vault.example.com',
      tokenEnv: 'CLOUDFLARE_TUNNEL_TOKEN',
    }
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [named] }

    expect(typevaultPromptTunnel(config)).toBe(named)
    expect(runtimeTunnels(config)).toEqual([named])
  })

  test("a tunnel on some other port is not taken for the secret page's", () => {
    const other: TunnelConfig = {
      name: 'vault',
      provider: 'cloudflare-quick',
      for: { kind: 'manual' },
      upstreamPort: PROMPT_PORT + 1,
    }
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [other] }

    expect(typevaultPromptTunnel(config)?.upstreamPort).toBe(PROMPT_PORT)
  })

  test('a disabled vault adds no tunnel', () => {
    const config = { typevault: { enabled: false, promptPort: PROMPT_PORT }, tunnels: [webhook] }

    expect(typevaultPromptTunnel(config)).toBeUndefined()
    expect(runtimeTunnels(config)).toEqual([webhook])
  })

  test('the implicit tunnel never takes a name an unrelated tunnel already uses', () => {
    const app: TunnelConfig = {
      name: 'typevault',
      provider: 'cloudflare-quick',
      for: { kind: 'manual' },
      upstreamPort: 3000,
    }
    const docs: TunnelConfig = {
      name: 'typevault-2',
      provider: 'cloudflare-quick',
      for: { kind: 'manual' },
      upstreamPort: 4000,
    }

    const tunnels = runtimeTunnels({ typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [app, docs] })

    expect(tunnels.map((entry) => entry.name)).toEqual(['typevault', 'typevault-2', 'typevault-3'])
    expect(tunnels.slice(0, 2)).toEqual([app, docs])
  })
})

describe('typevault prompt tunnel status', () => {
  const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [] }
  const state = (overrides: Partial<TunnelState>): TunnelState => ({
    name: 'typevault',
    provider: 'cloudflare-quick',
    for: { kind: 'manual' },
    url: null,
    status: 'starting',
    lastUrlAt: null,
    detail: '',
    ...overrides,
  })

  test('is ready once the tunnel has a URL', () => {
    const url = 'https://quick.trycloudflare.com'

    expect(promptTunnelStatus(config, () => state({ status: 'healthy', url }))).toEqual({ status: 'ready', url })
  })

  test('is starting while cloudflared has not reported yet', () => {
    expect(promptTunnelStatus(config, () => state({ status: 'starting' }))).toEqual({ status: 'tunnel-starting' })
    expect(promptTunnelStatus(config, () => null)).toEqual({ status: 'tunnel-starting' })
  })

  test('is down with the tunnel detail once it failed or waits to retry', () => {
    for (const status of ['unhealthy', 'permanently-failed'] as const) {
      expect(promptTunnelStatus(config, () => state({ status, detail: 'cloudflared exited 1' }))).toEqual({
        status: 'tunnel-down',
        name: 'typevault',
        detail: 'cloudflared exited 1',
      })
    }
  })

  test('is down for a permanently failed named tunnel even though its hostname is set', () => {
    const failed = state({
      provider: 'cloudflare-named',
      url: 'https://vault.example.com',
      status: 'permanently-failed',
      detail: 'env var CLOUDFLARE_TUNNEL_TOKEN is unset or empty; set it in .env and restart',
    })

    expect(promptTunnelStatus(config, () => failed)).toEqual({
      status: 'tunnel-down',
      name: 'typevault',
      detail: 'env var CLOUDFLARE_TUNNEL_TOKEN is unset or empty; set it in .env and restart',
    })
  })

  test('stays ready while a live quick tunnel waits for the vault page server to bind', () => {
    const url = 'https://quick.trycloudflare.com'
    const waiting = state({
      url,
      status: 'unhealthy',
      detail: 'quick tunnel URL emitted but upstream 127.0.0.1:8976 is not reachable (requests will 502)',
    })

    expect(promptTunnelStatus(config, () => waiting)).toEqual({ status: 'ready', url })
  })

  test('is missing when the vault is disabled', () => {
    const disabled = { typevault: { enabled: false, promptPort: PROMPT_PORT }, tunnels: [] }

    expect(promptTunnelStatus(disabled, () => null)).toEqual({ status: 'tunnel-missing' })
  })
})

describe('promptTunnelRoutePath', () => {
  const manualApp: TunnelConfig = {
    name: 'docs',
    provider: 'cloudflare-quick',
    for: { kind: 'manual' },
    upstreamPort: PROMPT_PORT,
  }

  test('a disabled vault leaves a manual app on the prompt port with its whole host', () => {
    // given
    const config = { typevault: { enabled: false, promptPort: PROMPT_PORT }, tunnels: [webhook, manualApp] }

    // when
    const paths = runtimeTunnels(config).map((tunnel) => promptTunnelRoutePath(config, tunnel))

    // then
    expect(paths).toEqual([undefined, undefined])
  })

  test("an enabled vault leaves an operator's manual app on the prompt port with its whole host", () => {
    // given
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [webhook, manualApp] }

    // when
    const paths = runtimeTunnels(config).map((tunnel) => promptTunnelRoutePath(config, tunnel))

    // then
    expect(paths).toEqual([undefined, undefined])
  })

  test('an enabled vault narrows only its own secret-page tunnel to the page route', () => {
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [webhook] }

    expect(runtimeTunnels(config).map((tunnel) => promptTunnelRoutePath(config, tunnel))).toEqual([undefined, '^/r/'])
  })
})
