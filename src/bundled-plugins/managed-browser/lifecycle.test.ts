import { describe, expect, spyOn, test } from 'bun:test'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { install } from '@sinonjs/fake-timers'

import { TYPECLAW_INTERNAL_BASH_ENV } from '@/agent/plugin-tools'
import { CdpConnection } from '@/browser/cdp-connection'
import { BSK_BIN } from '@/browser/registry'
import { devtoolsSocket } from '@/browser/sandbox-entry'
import { __resetConfigForTesting, reloadConfig } from '@/config/config'
import { createPermissionService } from '@/permissions'

import plugin, { FILL_SECRET_TOOL, PASSKEY_TOOL } from './index'

// Exercise the real plugin, anchored directories, and relay on Linux. Only
// the sandbox subprocess is replaced, with a real Unix-socket DevTools peer.
async function browserFixture({ failFirst = false, browserSkill = false } = {}) {
  const agentDir = mkdtempSync(join(tmpdir(), 'managed-browser-'))
  const errors: string[] = []
  const logger = { info() {}, warn() {}, error: (message: string) => errors.push(message) }
  const hookContext = { agentDir, pluginName: 'managed-browser', logger }
  const attempts: string[] = []
  const firstProbe = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  let upstream: Bun.Server<undefined> | undefined
  let daemon: Server | undefined
  const children: ReturnType<typeof Bun.spawn>[] = []
  const spawn = Bun.spawn.bind(Bun)
  const subprocess = spyOn(Bun, 'spawn').mockImplementation(function <
    const In extends Bun.SpawnOptions.Writable = 'ignore',
    const Out extends Bun.SpawnOptions.Readable = 'pipe',
    const Err extends Bun.SpawnOptions.Readable = 'inherit',
  >(
    command: string[] | (Bun.SpawnOptions.SpawnOptions<In, Out, Err> & { cmd: string[] }),
    options?: Bun.SpawnOptions.SpawnOptions<In, Out, Err>,
  ) {
    if (!Array.isArray(command)) return spawn(command)
    if (browserSkill && command[0] === BSK_BIN) {
      // Extension registration never completes; stop aborts the diagnostic.
      return spawn([process.execPath, '-e', 'setInterval(() => {}, 60_000)'], options)
    }
    if (!command.some((arg) => arg.includes('sandbox-entry.ts'))) {
      return spawn(command, options)
    }
    const runDir = command[command.indexOf('--chdir') + 1]
    if (typeof runDir !== 'string') throw new Error('missing sandbox run directory')
    attempts.push(runDir)
    if (failFirst && attempts.length === 1) throw new Error('fixture launch failed')
    if (upstream === undefined) {
      if (browserSkill) {
        const home = join(runDir, 'bsk')
        mkdirSync(join(home, 'run'))
        daemon = createServer((socket) => {
          socket.on('error', () => socket.destroy())
          socket.once('data', () => socket.end('{"browsers":[]}\n'))
        })
        daemon.listen(join(home, 'run', 'daemon.sock'), () => {
          writeFileSync(join(home, 'daemon.json'), '{"pid":123}')
        })
      }
      upstream = Bun.serve({
        unix: devtoolsSocket(runDir),
        async fetch(req, server) {
          if (server.upgrade(req)) return
          firstProbe.resolve()
          await ready.promise
          return Response.json({
            Browser: 'Fixture Chrome',
            webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/fixture',
          })
        },
        websocket: {
          message(ws, payload) {
            const { id } = JSON.parse(String(payload))
            ws.send(JSON.stringify({ id, result: { product: 'Fixture Chrome' } }))
          },
        },
      })
    }
    const child = spawn([process.execPath, '-e', 'setInterval(() => {}, 60_000)'], options)
    children.push(child)
    return child
  })
  try {
    writeFileSync(
      join(agentDir, 'typeclaw.json'),
      JSON.stringify({
        typevault: { enabled: true },
        ...(browserSkill ? { browser: { extensions: ['browserskill'] } } : {}),
      }),
    )
    writeFileSync(join(agentDir, 'secrets.json'), JSON.stringify({ version: 'typevault' }))
    reloadConfig(agentDir)
    const started = await plugin.plugin({
      name: 'managed-browser',
      version: undefined,
      agentDir,
      config: undefined,
      logger,
      permissions: createPermissionService(),
      github: {
        resolveTokenForRepo: async () => {
          throw new Error('unexpected GitHub token request')
        },
        hasAppTokenResolver: () => false,
      },
      spawnSubagent: async () => {},
    })
    const overlayFor = async (sessionId: string) => {
      const args: Record<string, unknown> = { command: 'true' }
      await started.hooks?.['tool.before']?.(
        { tool: 'bash', args, callId: 'c', sessionId, origin: { kind: 'tui', sessionId } },
        hookContext,
      )
      const overlay = args[TYPECLAW_INTERNAL_BASH_ENV]
      if (typeof overlay !== 'object' || overlay === null) throw new Error('missing browser overlay')
      return overlay
    }
    const url = async (sessionId: string) => {
      const overlay = await overlayFor(sessionId)
      const cdp = 'AGENT_BROWSER_CDP' in overlay ? overlay.AGENT_BROWSER_CDP : undefined
      if (typeof cdp !== 'string') throw new Error('missing agent-browser CDP URL')
      return new URL(cdp)
    }
    return {
      attempts,
      errors,
      firstProbe: firstProbe.promise,
      ready: ready.resolve,
      tools: started.tools,
      url,
      overlayFor,
      endSession: (sessionId: string) => started.hooks?.['session.end']?.({ sessionId }, hookContext),
      stop: () => started.onDispose?.(),
      async [Symbol.asyncDispose]() {
        ready.resolve()
        await started.onDispose?.()
        upstream?.stop(true)
        daemon?.close()
        await Promise.all(children.map((child) => child.exited))
        subprocess.mockRestore()
        __resetConfigForTesting()
        rmSync(agentDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    ready.resolve()
    upstream?.stop(true)
    daemon?.close()
    for (const child of children) child.kill()
    subprocess.mockRestore()
    __resetConfigForTesting()
    rmSync(agentDir, { recursive: true, force: true })
    throw error
  }
}

async function browserSkillRequest(relay: string, message: string) {
  const url = new URL(`tcp://${relay}`)
  const socket = connect(Number(url.port), url.hostname, () => socket.write(message))
  let response = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => (response += chunk))
  try {
    await once(socket, 'end', { signal: AbortSignal.timeout(2_000) })
    return JSON.parse(response) as unknown
  } finally {
    socket.destroy()
  }
}

function request(cdp: URL) {
  const url = new URL('/json/version', cdp)
  url.protocol = 'http:'
  url.search = cdp.search
  return fetch(url, { signal: AbortSignal.timeout(3000) })
}

describe.skipIf(process.platform !== 'linux')('managed-browser plugin lifecycle', () => {
  test('registers vault tools and gives bash a URL without starting Chrome', async () => {
    await using browser = await browserFixture()
    expect(browser.tools?.[FILL_SECRET_TOOL]).toBeDefined()
    expect(browser.tools?.[PASSKEY_TOOL]).toBeDefined()
    expect(browser.attempts).toHaveLength(0)

    const url = await browser.url('idle')
    await browser.endSession('idle')
    expect((await request(url)).status).toBe(401)
    expect(browser.attempts).toHaveLength(0)
  }, 5000)

  test('waits for Chrome on the first authenticated browser request', async () => {
    await using browser = await browserFixture()
    const url = await browser.url('first')
    browser.ready()
    const cdp = await CdpConnection.open(url.href)
    try {
      expect(await cdp.send('Browser.getVersion')).toEqual({ product: 'Fixture Chrome' })
    } finally {
      cdp.close()
    }
    expect(browser.attempts).toHaveLength(1)
  }, 5000)

  test('concurrent sessions share the same first launch', async () => {
    await using browser = await browserFixture()
    const urls = await Promise.all([browser.url('one'), browser.url('two')])
    const responses = Promise.all(urls.map(request))
    void responses.catch(() => undefined)
    await browser.firstProbe
    browser.ready()
    expect(await Promise.all((await responses).map((response) => response.json()))).toEqual([
      expect.objectContaining({ Browser: 'Fixture Chrome' }),
      expect.objectContaining({ Browser: 'Fixture Chrome' }),
    ])
    expect(browser.attempts).toHaveLength(1)
  }, 5000)

  test('logs a failed launch and retries on the same URL', async () => {
    await using browser = await browserFixture({ failFirst: true })
    const url = await browser.url('retry')
    expect((await request(url)).status).toBe(502)
    expect(browser.errors).toEqual([expect.stringContaining('fixture launch failed')])
    browser.ready()
    expect(await (await request(url)).json()).toMatchObject({ Browser: 'Fixture Chrome' })
    expect(browser.attempts).toHaveLength(2)
  }, 5000)

  test('answers before the 30-second client deadline and keeps starting Chrome for a retry', async () => {
    await using browser = await browserFixture()
    const url = await browser.url('slow')
    const clock = install({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = request(url)
      void pending.catch(() => undefined)
      await browser.firstProbe
      // DevTools remains blocked until the command has received its response.
      await clock.tickAsync(29_000)
      const response = await pending
      expect(response.status).toBe(503)
      expect(response.headers.get('Retry-After')).toBe('1')
    } finally {
      clock.uninstall()
    }
    browser.ready()
    expect(await (await request(url)).json()).toMatchObject({ Browser: 'Fixture Chrome' })
    expect(browser.attempts).toHaveLength(1)
  }, 5000)

  test('forwards BrowserSkill describe and status with no registered extension', async () => {
    await using browser = await browserFixture({ browserSkill: true })
    const overlay = await browser.overlayFor('diagnostic')
    const relay = 'TYPECLAW_BSK_RELAY' in overlay ? overlay.TYPECLAW_BSK_RELAY : undefined
    const token = 'TYPECLAW_BSK_TOKEN' in overlay ? overlay.TYPECLAW_BSK_TOKEN : undefined
    if (typeof relay !== 'string' || typeof token !== 'string') throw new Error('missing BrowserSkill overlay')

    browser.ready()
    expect(await browserSkillRequest(relay, `${token} describe\n`)).toEqual({ pid: 123 })
    expect(await browserSkillRequest(relay, `${token}\nstatus\n`)).toEqual({ browsers: [] })
  }, 5000)

  test('disposal interrupts a launch that is waiting for DevTools', async () => {
    await using browser = await browserFixture()
    const response = request(await browser.url('closing')).then(
      (result) => result.ok,
      () => false,
    )
    await browser.firstProbe
    await browser.stop()
    expect(await response).toBe(false)
    expect(browser.errors).toEqual([])
  }, 5000)
})
