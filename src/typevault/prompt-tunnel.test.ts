import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TunnelConfig } from '@/tunnels'
import type { TunnelState } from '@/tunnels/types'

import { typevaultMarkerText } from './envelope-store'
import { promptTunnelName, promptTunnelStatus, runtimeTunnels } from './prompt-tunnel'

let live: string
let skipped: string
beforeAll(() => {
  live = mkdtempSync(join(tmpdir(), 'vault-tunnel-'))
  skipped = mkdtempSync(join(tmpdir(), 'vault-unmigrated-'))
  writeFileSync(join(live, 'secrets.json'), typevaultMarkerText())
  writeFileSync(join(skipped, 'secrets.json'), '{"version":2}')
})
afterAll(() => {
  for (const dir of [live, skipped]) rmSync(dir, { recursive: true, force: true })
})

const PROMPT_PORT = 9100

const webhook: TunnelConfig = {
  name: 'github-webhook',
  provider: 'cloudflare-quick',
  for: { kind: 'channel', name: 'github' },
}

describe('typevault prompt tunnel', () => {
  test('skips an allocated port reserved for the agent server to bind later', async () => {
    const serverPort = 50000
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [] }
    const held = new Set<number>()
    const routes = await runtimeTunnels(config, live, serverPort, async () => {
      const port = serverPort + held.size
      held.add(port)
      return {
        port,
        stop: () => {
          held.delete(port)
        },
      }
    })
    expect(routes.tunnels[0]?.upstreamPort).toBe(serverPort + 1)
    expect(held.has(serverPort)).toBe(false)
    routes.stop()
    expect(held.size).toBe(0)
  })
  test('only a migrated vault gets a quick tunnel, targeting the relay rather than the prompt port', async () => {
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [webhook] }

    expect((await runtimeTunnels(config, skipped)).tunnels).toEqual([webhook])
    const routes = await runtimeTunnels(config, live)
    try {
      expect(routes.tunnels).toEqual([
        webhook,
        { name: 'typevault', provider: 'cloudflare-quick', for: { kind: 'manual' }, upstreamPort: expect.any(Number) },
      ])
      expect(routes.tunnels[1]?.upstreamPort).not.toBe(PROMPT_PORT)
      expect(routes.tunnels.map(routes.routePath)).toEqual([undefined, '^/r/'])
    } finally {
      routes.stop()
    }
  })

  test("the operator's own tunnel to the prompt port is used instead of adding one", async () => {
    const own: TunnelConfig = {
      name: 'vault',
      provider: 'external',
      for: { kind: 'manual' },
      upstreamPort: PROMPT_PORT,
      externalUrl: 'https://vault.example.com',
    }
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [own] }

    expect(promptTunnelName(config, live)).toBe(own.name)
    for (const dir of [live, skipped]) {
      const routes = await runtimeTunnels(config, dir)
      expect(routes.tunnels).toEqual([own])
      expect(routes.routePath(own)).toBeUndefined()
    }
  })

  test('a named Cloudflare tunnel called typevault serves the page, without an upstreamPort', async () => {
    const named: TunnelConfig = {
      name: 'typevault',
      provider: 'cloudflare-named',
      for: { kind: 'manual' },
      hostname: 'https://vault.example.com',
      tokenEnv: 'CLOUDFLARE_TUNNEL_TOKEN',
    }
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [named] }

    expect(promptTunnelName(config, live)).toBe(named.name)
    for (const dir of [live, skipped]) {
      const routes = await runtimeTunnels(config, dir)
      expect(routes.tunnels).toEqual([named])
      expect(routes.routePath(named)).toBeUndefined()
    }
  })

  test("a tunnel on some other port is not taken for the secret page's", () => {
    const other: TunnelConfig = {
      name: 'vault',
      provider: 'cloudflare-quick',
      for: { kind: 'manual' },
      upstreamPort: PROMPT_PORT + 1,
    }
    const config = { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [other] }

    expect(promptTunnelName(config, live)).toBe('typevault')
  })

  test('a disabled vault adds no tunnel', async () => {
    const config = { typevault: { enabled: false, promptPort: PROMPT_PORT }, tunnels: [webhook] }

    expect(promptTunnelName(config, live)).toBeUndefined()
    expect((await runtimeTunnels(config, live)).tunnels).toEqual([webhook])
  })

  test('the implicit tunnel never takes a name an unrelated tunnel already uses', async () => {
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

    const routes = await runtimeTunnels(
      { typevault: { enabled: true, promptPort: PROMPT_PORT }, tunnels: [app, docs] },
      live,
    )
    routes.stop()
    const { tunnels } = routes

    expect(tunnels.map((entry) => entry.name)).toEqual(['typevault', 'typevault-2', 'typevault-3'])
    expect(tunnels.slice(0, 2)).toEqual([app, docs])
  })
})

describe('typevault prompt tunnel status', () => {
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

    expect(promptTunnelStatus('typevault', () => state({ status: 'healthy', url }))).toEqual({ status: 'ready', url })
  })

  test('is starting while cloudflared has not reported yet', () => {
    expect(promptTunnelStatus('typevault', () => state({ status: 'starting' }))).toEqual({ status: 'tunnel-starting' })
    expect(promptTunnelStatus('typevault', () => null)).toEqual({ status: 'tunnel-starting' })
  })

  test('is down with the tunnel detail once it failed or waits to retry', () => {
    for (const status of ['unhealthy', 'permanently-failed'] as const) {
      expect(promptTunnelStatus('typevault', () => state({ status, detail: 'cloudflared exited 1' }))).toEqual({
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

    expect(promptTunnelStatus('typevault', () => failed)).toEqual({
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

    expect(promptTunnelStatus('typevault', () => waiting)).toEqual({ status: 'ready', url })
  })

  test('is missing when the vault is disabled', () => {
    const disabled = { typevault: { enabled: false, promptPort: PROMPT_PORT }, tunnels: [] }

    expect(promptTunnelStatus(promptTunnelName(disabled, live), () => null)).toEqual({ status: 'tunnel-missing' })
  })
})
