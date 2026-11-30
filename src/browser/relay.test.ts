import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cdpWebSocketUrl, type CdpRelay, startCdpRelay, startTokenStreamRelay } from './relay'

const TOKEN = 'a'.repeat(64)
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

// Stands in for Chrome's DevTools endpoint behind the sandbox socket: answers
// discovery with its private address and echoes browser-target WebSocket frames.
async function startFakeDevtools(): Promise<string> {
  const socket = join(tmpdir(), `typeclaw-relay-${randomUUID()}.sock`)
  const server = Bun.serve({
    unix: socket,
    fetch(request, srv) {
      const url = new URL(request.url)
      if (url.pathname === '/json/version') {
        return Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/live-id' })
      }
      if (url.pathname === '/devtools/browser/live-id' && srv.upgrade(request, { data: undefined })) return undefined
      return new Response('not found', { status: 404 })
    },
    websocket: {
      message: (ws, message) => {
        ws.send(`echo:${String(message)}`)
      },
    },
  })
  cleanups.push(async () => {
    await server.stop(true)
    await rm(socket, { force: true })
  })
  return socket
}

async function startRelay(): Promise<CdpRelay> {
  const relay = await startCdpRelay({ token: TOKEN, upstreamSocket: await startFakeDevtools() })
  cleanups.push(() => relay.close())
  return relay
}

function openSocket(url: string): Promise<{ ws: WebSocket; opened: boolean }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url)
    ws.onopen = () => resolve({ ws, opened: true })
    ws.onerror = () => resolve({ ws, opened: false })
  })
}

describe('CDP relay', () => {
  test('rejects discovery without the token and with a wrong one', async () => {
    const relay = await startRelay()

    expect((await fetch(`http://127.0.0.1:${relay.port}/json/version`)).status).toBe(401)
    expect((await fetch(`http://127.0.0.1:${relay.port}/json/version?token=${'b'.repeat(64)}`)).status).toBe(401)
  })

  test('answers authorized discovery with relay-addressed, token-carrying URLs', async () => {
    const relay = await startRelay()

    const viaQuery = await fetch(`http://127.0.0.1:${relay.port}/json/version?token=${TOKEN}`)
    const viaHeader = await fetch(`http://127.0.0.1:${relay.port}/json/version`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    })

    const expected = `ws://127.0.0.1:${relay.port}/devtools/browser/live-id?token=${TOKEN}`
    expect(((await viaQuery.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl).toBe(expected)
    expect(((await viaHeader.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl).toBe(expected)
  })

  test('routes the stable browser URL to the live browser target', async () => {
    const relay = await startRelay()
    const { ws, opened } = await openSocket(cdpWebSocketUrl(relay.port, TOKEN))
    expect(opened).toBe(true)

    const reply = new Promise<string>((resolve) => {
      ws.onmessage = (event) => resolve(String(event.data))
    })
    ws.send('ping')

    expect(await reply).toBe('echo:ping')
    ws.close()
  })

  test('refuses a WebSocket upgrade without the token', async () => {
    const relay = await startRelay()

    const { opened } = await openSocket(`ws://127.0.0.1:${relay.port}/devtools/browser/typeclaw`)

    expect(opened).toBe(false)
  })
})

function rawExchange(port: number, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(payload))
    let received = ''
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString()
    })
    socket.on('close', () => resolve(received))
    socket.on('error', () => resolve(received))
  })
}

describe('CDP relay request parsing', () => {
  test('rejects an unparseable request target without a token and keeps serving', async () => {
    const relay = await startRelay()

    const reply = await rawExchange(relay.port, 'GET http://[ HTTP/1.1\r\n\r\n')

    expect(reply).toStartWith('HTTP/1.1 401')
    expect((await fetch(`http://127.0.0.1:${relay.port}/json/version?token=${TOKEN}`)).status).toBe(200)
  })
})

describe('BrowserSkill token stream relay', () => {
  async function startEchoDaemon(): Promise<string> {
    const socket = join(tmpdir(), `typeclaw-bsk-${randomUUID()}.sock`)
    const server = createServer((client) => client.on('data', (chunk) => client.write(`echo:${chunk.toString()}`)))
    await new Promise<void>((resolve) => server.listen(socket, resolve))
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(socket, { force: true })
    })
    return socket
  }

  function exchangeUntilReply(port: number, payload: string): Promise<string> {
    return new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1', () => socket.write(payload))
      socket.on('data', (chunk: Buffer) => {
        resolve(chunk.toString())
        socket.destroy()
      })
      socket.on('close', () => resolve(''))
      socket.on('error', () => resolve(''))
    })
  }

  test('forwards to the daemon socket only after the token line', async () => {
    const relay = await startTokenStreamRelay({ token: TOKEN, upstreamSocket: await startEchoDaemon() })
    cleanups.push(() => relay.close())

    expect(await exchangeUntilReply(relay.port, `${TOKEN}\nping`)).toBe('echo:ping')
    expect(await exchangeUntilReply(relay.port, `${'b'.repeat(64)}\nping`)).toBe('')
    expect(await exchangeUntilReply(relay.port, 'ping\n')).toBe('')
  })
})

describe('CDP relay tab holds', () => {
  // Fake Chrome that echoes each frame, logs what it received, and reports each WebSocket session ending.
  async function startLoggingDevtools() {
    const socket = join(tmpdir(), `typeclaw-relay-${randomUUID()}.sock`)
    const received: string[] = []
    let ended = Promise.withResolvers<void>()
    // Chrome answers a tab creation only once the test lets it, so a hold can begin while the reply is owed.
    const createReply = Promise.withResolvers<void>()
    const server = Bun.serve({
      unix: socket,
      fetch(request, srv) {
        const url = new URL(request.url)
        if (url.pathname === '/json/version') {
          return Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/live-id' })
        }
        const upgradable = url.pathname === '/devtools/browser/live-id' || url.pathname.startsWith('/devtools/page/')
        if (upgradable && srv.upgrade(request, { data: undefined })) return undefined
        return new Response('not found', { status: 404 })
      },
      websocket: {
        message: (ws, message) => {
          received.push(String(message))
          const command = String(message).includes('"Target.createTarget"') ? JSON.parse(String(message)) : undefined
          if (command !== undefined) {
            void createReply.promise.then(() => ws.send(JSON.stringify({ id: command.id, result: { targetId: 't9' } })))
            return
          }
          ws.send(`echo:${String(message)}`)
        },
        close: () => {
          received.push('<closed>')
          ended.resolve()
          ended = Promise.withResolvers<void>()
        },
      },
    })
    cleanups.push(async () => {
      await server.stop(true)
      await rm(socket, { force: true })
    })
    return { socket, received, ended: () => ended.promise, replyToCreate: () => createReply.resolve() }
  }
  const SESSION_TOKEN = 'b'.repeat(64)
  async function startSessionRelay() {
    const devtools = await startLoggingDevtools()
    // Settles once the relay has read Chrome's answer to a tab creation and attributed the new tab.
    const tabCreated = Promise.withResolvers<void>()
    const relay = await startCdpRelay({
      token: TOKEN,
      upstreamSocket: devtools.socket,
      sessions: {
        ownerOf: (token) => (token === SESSION_TOKEN ? 's1' : undefined),
        onTabCreated: () => tabCreated.resolve(),
        onTabUsed: () => undefined,
        onConnection: () => undefined,
        admit: () => undefined,
      },
    })
    cleanups.push(() => relay.close())
    return { relay, devtools, tabCreated: tabCreated.promise }
  }
  // A driver connection that attached to `targetId`; `roundTrip` resolves when Chrome echoes the frame back.
  async function driverOn(relay: CdpRelay, targetId: string) {
    const { ws } = await openSocket(cdpWebSocketUrl(relay.port, SESSION_TOKEN))
    const waiting = new Map<string, () => void>()
    ws.onmessage = (event) => waiting.get(String(event.data).replace(/^echo:/, ''))?.()
    const roundTrip = (frame: string): Promise<void> => {
      const echoed = new Promise<void>((resolve) => waiting.set(frame, resolve))
      ws.send(frame)
      return echoed
    }
    await roundTrip(JSON.stringify({ id: 1, method: 'Target.attachToTarget', params: { targetId, flatten: true } }))
    return { ws, roundTrip }
  }

  test('keeps a connection that used the held tab from reaching Chrome until the release', async () => {
    // given a driver on the held tab, and another on a different tab
    const { relay, devtools } = await startSessionRelay()
    const driver = await driverOn(relay, 't1')
    const other = await driverOn(relay, 't2')
    const release = relay.holdTab('t1')

    // when the driver sends a detach during the hold, while the other connection keeps working
    const detached = driver.roundTrip('detach')
    await other.roundTrip('ping')

    // then Chrome saw only the other connection's frame during the hold, and the detach after the release
    expect(devtools.received.slice(-1)).toEqual(['ping'])
    release()
    await detached
    expect(devtools.received.slice(-2)).toEqual(['ping', 'detach'])
  })

  test("keeps Chrome's side of a connection that closes during the hold open until the release", async () => {
    // given
    const { relay, devtools } = await startSessionRelay()
    const driver = await driverOn(relay, 't1')
    const other = await driverOn(relay, 't2')
    const release = relay.holdTab('t1')

    // when the driver disconnects during the hold
    const closed = new Promise<void>((resolve) => (driver.ws.onclose = () => resolve()))
    driver.ws.close()
    await closed
    await other.roundTrip('ping')

    // then Chrome's side is still open, and closes once the hold ends
    expect(devtools.received).not.toContain('<closed>')
    const ended = devtools.ended()
    release()
    await ended
    expect(devtools.received.at(-1)).toBe('<closed>')
  })

  test("keeps Chrome's side of a direct page connection that closes during the hold open until the release", async () => {
    // given a driver connected straight to the held tab's page endpoint, which no attach command announces
    const { relay, devtools } = await startSessionRelay()
    const { ws } = await openSocket(`ws://127.0.0.1:${relay.port}/devtools/page/t1?token=${SESSION_TOKEN}`)
    const other = await driverOn(relay, 't2')
    const release = relay.holdTab('t1')

    // when it disconnects during the hold
    const closed = new Promise<void>((resolve) => (ws.onclose = () => resolve()))
    ws.close()
    await closed
    await other.roundTrip('ping')

    // then Chrome's side stays open until the release
    expect(devtools.received).not.toContain('<closed>')
    const ended = devtools.ended()
    release()
    await ended
    expect(devtools.received.at(-1)).toBe('<closed>')
  })

  test('keeps a disconnected driver open for a hold that begins while its tab creation is still answered', async () => {
    // given a driver on t1 that asked for a new tab and disconnected before Chrome answered
    const { relay, devtools, tabCreated } = await startSessionRelay()
    const driver = await driverOn(relay, 't1')
    const other = await driverOn(relay, 't2')
    driver.ws.send(JSON.stringify({ id: 7, method: 'Target.createTarget', params: { url: 'about:blank' } }))
    await other.roundTrip('sent')
    const closed = new Promise<void>((resolve) => (driver.ws.onclose = () => resolve()))
    driver.ws.close()
    await closed

    // when a hold on t1 begins, and only then the create reply arrives
    const release = relay.holdTab('t1')
    devtools.replyToCreate()
    await tabCreated
    await other.roundTrip('after the reply')

    // then Chrome's side stays open until the release
    expect(devtools.received).not.toContain('<closed>')
    const ended = devtools.ended()
    release()
    await ended
    expect(devtools.received.at(-1)).toBe('<closed>')
  })
})
