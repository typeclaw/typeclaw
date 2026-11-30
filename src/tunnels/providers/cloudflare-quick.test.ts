import { describe, expect, it, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isWindows } from '@/shared'
import { waitFor } from '@/test-helpers/wait-for'

import type { TunnelProviderHandle } from '../types'
import { createCloudflareQuickProvider, type CloudflareQuickProviderOptions } from './cloudflare-quick'

const onWindows = isWindows()

const config = {
  name: 'github-webhook',
  provider: 'cloudflare-quick',
  for: { kind: 'channel', name: 'github' },
} as const

function createSingleRouteProvider(
  options: Omit<CloudflareQuickProviderOptions, 'routes'> & { upstreamPort: number },
): TunnelProviderHandle {
  const { upstreamPort, ...rest } = options
  const [provider] = createCloudflareQuickProvider({ ...rest, routes: [{ config, upstreamPort }] })
  if (provider === undefined) throw new Error('expected one handle per route')
  return provider
}

describe('createCloudflareQuickProvider', () => {
  function createScratchDir(): string {
    return mkdtempSync(join(tmpdir(), 'cloudflare-quick-test-'))
  }

  function installFakeCloudflared(scratchDir: string, script: string): string {
    const path = join(scratchDir, 'fake-cloudflared')
    writeFileSync(path, `#!/bin/sh\n${script}\n`, 'utf8')
    chmodSync(path, 0o755)
    return path
  }

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('spawns cloudflared, captures stderr, and emits the quick tunnel URL', async () => {
    const scratchDir = createScratchDir()
    const argvFile = join(scratchDir, 'argv.txt')
    const binary = installFakeCloudflared(
      scratchDir,
      `
printf '%s\n' "$@" > "${argvFile}"
echo "2026-01-01T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com..." >&2
echo "2026-01-01T00:00:00Z INF | https://fake.trycloudflare.com |" >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    const urls: string[] = []
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: (url) => urls.push(url),
      probeUpstream: async () => true,
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => urls.length === 1, { description: 'quick tunnel URL' })

      expect(urls).toEqual(['https://fake.trycloudflare.com'])
      await waitFor(() => provider.snapshot().status === 'healthy', { description: 'healthy after probe' })
      expect(provider.snapshot()).toMatchObject({ status: 'healthy', url: 'https://fake.trycloudflare.com' })
      expect(provider.tail()).toContain('2026-01-01T00:00:00Z INF | https://fake.trycloudflare.com |')
      expect((await readFile(argvFile, 'utf8')).split('\n').filter(Boolean)).toEqual([
        'tunnel',
        '--url',
        'http://127.0.0.1:8975',
        '--no-autoupdate',
        '--metrics',
        '127.0.0.1:0',
      ])

      await provider.stop()
      expect(provider.snapshot().status).toBe('stopped')
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('subscribers receive future stderr lines without replay', async () => {
    const scratchDir = createScratchDir()
    // Gate `after` on subscription, not a wall-clock sleep: under load a fixed
    // delay can elapse before the subscriber registers, leaving `after` with
    // zero subscribers so the late one never sees it (the 30s-timeout flake).
    const gateFile = join(scratchDir, 'emit-after')
    const binary = installFakeCloudflared(
      scratchDir,
      `
echo before >&2
while [ ! -f '${gateFile}' ]; do sleep 0.01; done
echo after >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: () => {},
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => provider.tail().includes('before'), { description: 'first log line' })
      const received: string[] = []
      provider.subscribeToLogs((line) => received.push(line))
      writeFileSync(gateFile, '')
      await waitFor(() => received.includes('after'), { description: 'future log line' })

      expect(received).toEqual(['after'])
      await provider.stop()
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  it('flips to permanently-failed with restart guidance when the cloudflared binary is missing', async () => {
    const scratchDir = createScratchDir()
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary: join(scratchDir, 'cloudflared-does-not-exist'),
      onUrlChange: () => {},
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      const snap = provider.snapshot()
      expect(snap.status).toBe('permanently-failed')
      expect(snap.detail).toContain('docker.file.cloudflared')
      expect(snap.detail).toContain('typeclaw restart')
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('restarts a crashed process with backoff until a URL is emitted', async () => {
    const scratchDir = createScratchDir()
    const countFile = join(scratchDir, 'count.txt')
    const binary = installFakeCloudflared(
      scratchDir,
      `
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${countFile}"
if [ "$count" -eq 1 ]; then
  echo first crash >&2
  exit 2
fi
echo "https://after-restart.trycloudflare.com" >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    const urls: string[] = []
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: (url) => urls.push(url),
      probeUpstream: async () => true,
      restartBackoffMs: [5],
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => urls.length === 1, { description: 'URL after restart' })

      expect(await readFile(countFile, 'utf8')).toBe('2')
      await waitFor(() => provider.snapshot().status === 'healthy', { description: 'healthy after restart probe' })
      await provider.stop()
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('restarts after an exit even while a leftover process holds stderr open', async () => {
    const scratchDir = createScratchDir()
    const countFile = join(scratchDir, 'count.txt')
    const releaseFile = join(scratchDir, 'release')
    const releasedFile = join(scratchDir, 'released')
    const binary = installFakeCloudflared(
      scratchDir,
      `
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${countFile}"
if [ "$count" -eq 1 ]; then
  (i=0; while [ ! -f '${releaseFile}' ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i + 1)); done; touch '${releasedFile}') &
  echo first crash >&2
  exit 2
fi
echo "https://after-held-stderr.trycloudflare.com" >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    const urls: string[] = []
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: (url) => urls.push(url),
      probeUpstream: async () => true,
      restartBackoffMs: [1],
      stderrDrainMs: 10,
      logger: { warn: () => {}, error: () => {} },
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => urls.length === 1, { description: 'URL from the relaunch' })

      expect(urls).toEqual(['https://after-held-stderr.trycloudflare.com'])
      expect(await readFile(countFile, 'utf8')).toBe('2')
    } finally {
      writeFileSync(releaseFile, '')
      await waitFor(() => existsSync(releasedFile), { description: 'stderr holder released' })
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('stops retrying after the failure cap is reached before any URL is emitted', async () => {
    const scratchDir = createScratchDir()
    const countFile = join(scratchDir, 'count.txt')
    const binary = installFakeCloudflared(
      scratchDir,
      `
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${countFile}"
echo crash "$count" >&2
exit 3
`,
    )
    const warnings: string[] = []
    const errors: string[] = []
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: () => {},
      restartBackoffMs: [1],
      maxConsecutiveFailuresWithoutUrl: 2,
      logger: { warn: (m) => warnings.push(m), error: (m) => errors.push(m) },
    })

    try {
      await provider.start()
      await waitFor(() => provider.snapshot().status === 'permanently-failed', { description: 'permanent failure' })

      expect(await readFile(countFile, 'utf8')).toBe('2')
      expect(warnings).toEqual([
        '[tunnels] github-webhook: cloudflared exited 3; restarting in 1ms; last output: crash 1',
      ])
      expect(errors).toEqual([
        '[tunnels] github-webhook: cloudflared exited 3; retry cap reached before URL emission; last output: crash 2',
      ])
      await provider.stop()
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  const rateLimitedOutput = `
echo "2026-01-01T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com..." >&2
echo "2026-01-01T00:00:00Z ERR Error unmarshaling QuickTunnel response: error code: 1015" >&2
echo ' error="invalid character e looking for beginning of value" status_code="429 Too Many Requests"' >&2
echo "failed to unmarshal quick Tunnel: invalid character e looking for beginning of value" >&2
exit 1`
  const newerRateLimitedOutput = `
echo "2026-01-01T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com..." >&2
echo "failed to request quick Tunnel: quick tunnel provisioning failed with status 429" >&2
exit 1`

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('keeps retrying past the failure cap while Cloudflare rate-limits creation', async () => {
    const scratchDir = createScratchDir()
    const countFile = join(scratchDir, 'count.txt')
    const binary = installFakeCloudflared(
      scratchDir,
      `
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${countFile}"
if [ "$count" -le 2 ]; then${rateLimitedOutput}
fi
echo "https://after-rate-limit.trycloudflare.com" >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    const warnings: string[] = []
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: () => {},
      probeUpstream: async () => true,
      restartBackoffMs: [1],
      rateLimitBackoffMs: [1],
      jitter: () => 0,
      maxConsecutiveFailuresWithoutUrl: 1,
      logger: { warn: (m) => warnings.push(m), error: () => {} },
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => provider.snapshot().status === 'healthy', { description: 'healthy after the rate limit' })

      expect(await readFile(countFile, 'utf8')).toBe('3')
      expect(warnings).toEqual([
        '[tunnels] github-webhook: Cloudflare is rate-limiting quick tunnel creation from this host (HTTP 429); retrying in 1s',
        '[tunnels] github-webhook: Cloudflare is rate-limiting quick tunnel creation from this host (HTTP 429); retrying in 1s',
      ])
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows).each([
    ['older', rateLimitedOutput],
    ['newer', newerRateLimitedOutput],
  ])('reports a rate limit from %s cloudflared as the cause while it waits to retry', async (_, output) => {
    const scratchDir = createScratchDir()
    const binary = installFakeCloudflared(scratchDir, output)
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: () => {},
      rateLimitBackoffMs: [120_000],
      jitter: () => 0.5,
      logger: { warn: () => {}, error: () => {} },
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => provider.snapshot().detail.includes('HTTP 429'), { description: 'rate-limited backoff' })

      expect(provider.snapshot()).toMatchObject({
        status: 'unhealthy',
        detail: 'Cloudflare is rate-limiting quick tunnel creation from this host (HTTP 429); retrying in 150s',
      })
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)("a stopped launch's late 429 does not classify its replacement's failure", async () => {
    const scratchDir = createScratchDir()
    const countFile = join(scratchDir, 'count.txt')
    const secondStarted = join(scratchDir, 'second-started')
    const lateWritten = join(scratchDir, 'late-written')
    // The first launch answers SIGTERM by exiting at once while a helper keeps
    // its stderr open and prints a 429 only after the second launch started.
    // The second launch fails with an ordinary error once that line is out.
    const binary = installFakeCloudflared(
      scratchDir,
      `
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${countFile}"
if [ "$count" -eq 1 ]; then
  trap '(i=0; while [ ! -f "${secondStarted}" ] && [ $i -lt 3000 ]; do sleep 0.01; i=$((i + 1)); done; echo " status_code=\\"429 Too Many Requests\\"" >&2; touch "${lateWritten}") & exit 0' TERM
  echo first running >&2
  while :; do sleep 0.05; done
fi
touch "${secondStarted}"
while [ ! -f "${lateWritten}" ]; do sleep 0.01; done
echo plain crash >&2
exit 1
`,
    )
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: () => {},
      restartBackoffMs: [1],
      rateLimitBackoffMs: [120_000],
      maxConsecutiveFailuresWithoutUrl: 1,
      logger: { warn: () => {}, error: () => {} },
      stopGraceMs: 1_000,
    })

    try {
      await provider.start()
      await waitFor(() => provider.tail().includes('first running'), { description: 'first launch running' })
      await provider.stop()
      await provider.start()
      await waitFor(() => provider.snapshot().status === 'permanently-failed', {
        description: 'ordinary failure of the second launch',
      })

      expect(provider.tail()).toContain(' status_code="429 Too Many Requests"')
      expect(provider.snapshot().detail).toBe('cloudflared exited 1; retry cap reached before URL emission')
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('SIGKILLs processes that ignore SIGTERM during stop', async () => {
    const scratchDir = createScratchDir()
    const binary = installFakeCloudflared(
      scratchDir,
      `
echo "https://stubborn.trycloudflare.com" >&2
trap '' TERM
sleep 30
`,
    )
    const provider = createSingleRouteProvider({
      upstreamPort: 8975,
      binary,
      onUrlChange: () => {},
      probeUpstream: async () => true,
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => provider.snapshot().status === 'healthy', { description: 'healthy tunnel' })

      await provider.stop()

      expect(provider.snapshot().status).toBe('stopped')
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('broadcasts the URL but stays unhealthy when the upstream is unreachable', async () => {
    const scratchDir = createScratchDir()
    const binary = installFakeCloudflared(
      scratchDir,
      `
echo "https://no-upstream.trycloudflare.com" >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    const urls: string[] = []
    const provider = createSingleRouteProvider({
      upstreamPort: 4851,
      binary,
      onUrlChange: (url) => urls.push(url),
      probeUpstream: async () => false,
      upstreamRecheckMs: 5,
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => provider.snapshot().status === 'unhealthy', { description: 'unhealthy on dead upstream' })

      expect(urls).toEqual(['https://no-upstream.trycloudflare.com'])
      const snap = provider.snapshot()
      expect(snap.url).toBe('https://no-upstream.trycloudflare.com')
      expect(snap.detail).toContain('4851')
      expect(snap.detail).toContain('502')
      await provider.stop()
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('flips to healthy on recheck once the upstream comes up', async () => {
    const scratchDir = createScratchDir()
    const binary = installFakeCloudflared(
      scratchDir,
      `
echo "https://slow-upstream.trycloudflare.com" >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    let upstreamReady = false
    const provider = createSingleRouteProvider({
      upstreamPort: 4851,
      binary,
      onUrlChange: () => {},
      probeUpstream: async () => upstreamReady,
      upstreamRecheckMs: 5,
      stopGraceMs: 10,
    })

    try {
      await provider.start()
      await waitFor(() => provider.snapshot().status === 'unhealthy', { description: 'unhealthy before upstream' })

      upstreamReady = true
      await waitFor(() => provider.snapshot().status === 'healthy', { description: 'healthy after upstream comes up' })
      await provider.stop()
    } finally {
      await provider.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)(
    'does not mark healthy when a probe resolves after cloudflared has already exited',
    async () => {
      const scratchDir = createScratchDir()
      const binary = installFakeCloudflared(
        scratchDir,
        `
echo "https://exited.trycloudflare.com" >&2
exit 1
`,
      )
      let releaseProbe!: () => void
      const probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve
      })
      let probeStarted = false
      const provider = createSingleRouteProvider({
        upstreamPort: 4851,
        binary,
        onUrlChange: () => {},
        // Probe blocks until released; by then the process has exited and the
        // tunnel is in restart backoff. A reachable result must NOT win.
        probeUpstream: async () => {
          probeStarted = true
          await probeGate
          return true
        },
        restartBackoffMs: [30_000],
        upstreamRecheckMs: 5,
        stopGraceMs: 10,
      })

      try {
        await provider.start()
        await waitFor(() => probeStarted, { description: 'probe started' })
        await waitFor(() => provider.snapshot().detail.includes('restarting'), {
          description: 'restart backoff entered',
        })

        releaseProbe()
        await Bun.sleep(20)

        const snap = provider.snapshot()
        expect(snap.status).not.toBe('healthy')
        expect(snap.detail).toContain('restarting')
        expect(snap.url).toBeNull()
        await provider.stop()
      } finally {
        releaseProbe()
        await provider.stop()
        rmSync(scratchDir, { recursive: true, force: true })
      }
    },
  )

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)('serves several routes from one cloudflared process through path ingress', async () => {
    // given
    const scratchDir = createScratchDir()
    const argvFile = join(scratchDir, 'argv.txt')
    const ingressFile = join(scratchDir, 'ingress.json')
    const countFile = join(scratchDir, 'count.txt')
    const binary = installFakeCloudflared(
      scratchDir,
      `
printf '%s\n' "$@" > "${argvFile}"
cp "$3" "${ingressFile}.tmp" && mv "${ingressFile}.tmp" "${ingressFile}"
echo x >> "${countFile}"
echo "https://shared.trycloudflare.com" >&2
trap 'exit 0' TERM
sleep 30
`,
    )
    const urls: string[] = []
    const handles = createCloudflareQuickProvider({
      routes: [
        { config, upstreamPort: 8975, path: '^/typeclaw/v1/github/' },
        {
          config: { name: 'typevault', provider: 'cloudflare-quick', for: { kind: 'manual' } },
          upstreamPort: 8976,
          path: '^/r/',
        },
      ],
      binary,
      onUrlChange: (url) => urls.push(url),
      probeUpstream: async (port) => port !== 8976,
      upstreamRecheckMs: 60_000,
      stopGraceMs: 10,
    })
    const [github, vault] = handles

    try {
      // when
      await Promise.all(handles.map((handle) => handle.start()))
      await waitFor(() => github?.snapshot().status === 'healthy', { description: 'github route healthy' })

      // then
      expect(await readFile(countFile, 'utf8')).toBe('x\n')
      expect(urls).toEqual(['https://shared.trycloudflare.com'])
      const argv = (await readFile(argvFile, 'utf8')).split('\n').filter(Boolean)
      expect(argv[0]).toBe('tunnel')
      expect(argv[1]).toBe('--config')
      expect(argv.slice(3)).toEqual(['--url', 'http://127.0.0.1:8975', '--no-autoupdate', '--metrics', '127.0.0.1:0'])
      expect(JSON.parse(await readFile(ingressFile, 'utf8'))).toEqual({
        ingress: [
          { path: '^/typeclaw/v1/github/', service: 'http://127.0.0.1:8975' },
          { path: '^/r/', service: 'http://127.0.0.1:8976' },
          { service: 'http_status:404' },
        ],
      })
      expect(vault?.snapshot()).toMatchObject({
        name: 'typevault',
        url: 'https://shared.trycloudflare.com',
        status: 'unhealthy',
      })
      expect(vault?.snapshot().detail).toContain('8976')
      expect(github?.snapshot()).toMatchObject({ url: 'https://shared.trycloudflare.com', status: 'healthy' })

      await vault?.stop()
      expect(handles.map((handle) => handle.snapshot().status)).toEqual(['stopped', 'stopped'])
      expect(existsSync(argv[2] ?? '')).toBe(false)
    } finally {
      await github?.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  it('fails the shared tunnel, without launching, when its ingress config cannot be written', async () => {
    // given
    const scratchDir = createScratchDir()
    const handles = createCloudflareQuickProvider({
      routes: [
        { config, upstreamPort: 8975, path: '^/typeclaw/v1/github/' },
        {
          config: { name: 'typevault', provider: 'cloudflare-quick', for: { kind: 'manual' } },
          upstreamPort: 8976,
          path: '^/r/',
        },
      ],
      binary: join(scratchDir, 'cloudflared-never-launched'),
      configRoot: join(scratchDir, 'missing-dir'),
      onUrlChange: () => {},
      stopGraceMs: 10,
    })

    try {
      // when
      await handles[0]?.start()

      // then
      for (const handle of handles) {
        const snap = handle.snapshot()
        expect(snap.status).toBe('permanently-failed')
        expect(snap.detail).toContain('could not write the cloudflared ingress config')
        expect(snap.detail).not.toContain('docker.file.cloudflared')
      }
    } finally {
      await handles[0]?.stop()
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  // Spawns cloudflared; absent on the Windows runner. #899
  test.skipIf(onWindows)(
    'a shared process recovers from a rate limit and publishes the URL for every route',
    async () => {
      // given
      const scratchDir = createScratchDir()
      const countFile = join(scratchDir, 'count.txt')
      const binary = installFakeCloudflared(
        scratchDir,
        `
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${countFile}"
if [ "$count" -le 2 ]; then${rateLimitedOutput}
fi
echo "https://shared-after-rate-limit.trycloudflare.com" >&2
trap 'exit 0' TERM
sleep 30
`,
      )
      const urls: string[] = []
      const warnings: string[] = []
      const handles = createCloudflareQuickProvider({
        routes: [
          { config, upstreamPort: 8975, path: '^/typeclaw/v1/github/' },
          {
            config: { name: 'typevault', provider: 'cloudflare-quick', for: { kind: 'manual' } },
            upstreamPort: 8976,
            path: '^/r/',
          },
        ],
        binary,
        onUrlChange: (url) => urls.push(url),
        probeUpstream: async () => true,
        restartBackoffMs: [1],
        rateLimitBackoffMs: [1],
        jitter: () => 0,
        maxConsecutiveFailuresWithoutUrl: 1,
        logger: { warn: (m) => warnings.push(m), error: () => {} },
        stopGraceMs: 10,
      })
      const [github, vault] = handles

      try {
        // when
        await github?.start()
        await waitFor(() => github?.snapshot().status === 'healthy' && vault?.snapshot().status === 'healthy', {
          description: 'both routes healthy after the rate limit',
        })

        // then
        expect(await readFile(countFile, 'utf8')).toBe('3')
        expect(urls).toEqual(['https://shared-after-rate-limit.trycloudflare.com'])
        expect(handles.map((handle) => handle.snapshot().url)).toEqual([
          'https://shared-after-rate-limit.trycloudflare.com',
          'https://shared-after-rate-limit.trycloudflare.com',
        ])
        expect(warnings).toHaveLength(2)
        expect(warnings[0]).toStartWith('[tunnels] github-webhook, typevault: Cloudflare is rate-limiting')
      } finally {
        await github?.stop()
        rmSync(scratchDir, { recursive: true, force: true })
      }
    },
  )
})
