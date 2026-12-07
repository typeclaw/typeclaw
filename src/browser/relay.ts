import { timingSafeEqual } from 'node:crypto'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { Writable } from 'node:stream'

import { createCloseFrameFilter, createTextMessageTap } from './ws-tap'

// The managed Chrome runs in a network-isolated sandbox, so its DevTools port
// is unreachable from model bash. This relay is the only path in: a loopback
// TCP listener that admits a connection only when its first HTTP request
// carries the session token, then forwards it to Chrome's DevTools socket.
// The token reaches bash only for roles holding `browser.shared`, so a
// lower-privilege session cannot drive pages another role is logged into.

const MAX_HEAD_BYTES = 64 * 1024
// Leave time for session admission and CDP setup before agent-browser's
// 30-second command deadline. Expiring a request does not cancel Chrome.
const CDP_STARTUP_WAIT_MS = 20_000
const BROWSER_PATH = /^\/devtools\/browser\/[^/?#]*/
// A page connection is attached to its tab by the upgrade itself, with no attach command for the taps to see.
const PAGE_PATH = /^\/devtools\/page\/([^/?#]+)/
// CDP commands and the replies and events that create or open tabs are small;
// anything larger (screenshots, DOM snapshots) is never inspected.
const MAX_TAPPED_MESSAGE_BYTES = 64 * 1024
// How long a closed session connection keeps reading Chrome's side for the
// replies to tab creations it already sent.
const PENDING_CREATE_GRACE_MS = 10_000

export type CdpRelayOptions = {
  token: string
  // Unix socket bridged to Chrome's private DevTools port.
  upstreamSocket: string
  host?: string
  port?: number
  sessions?: CdpRelaySessions
  ensureReady?: () => Promise<void>
}

// Per-session tokens grant the same access as `token`, and additionally let
// the relay attribute the tabs a connection opens to the session that made it.
export type CdpRelaySessions = {
  ownerOf: (token: string) => string | undefined
  onTabCreated: (owner: string, targetId: string) => void
  onTabUsed: (owner: string, targetId: string) => void
  onConnection: (owner: string, open: boolean) => void
  // A pending promise holds the session's new connection until it settles.
  admit: (owner: string) => Promise<unknown> | undefined
}

export type CdpRelay = {
  port: number
  // Until the returned release runs, no session connection that used the tab reaches Chrome: its commands wait,
  // and its close keeps Chrome's side open. Chrome clears a tab's virtual authenticators whenever any DevTools
  // session on it detaches, so the runtime holds the tab while its own authenticator is in use.
  holdTab: (targetId: string) => () => void
  // Whether a live session connection has WebAuthn enabled in a session on the tab, so may own its environment.
  driverUsesWebAuthn: (targetId: string) => boolean
  // Drops a session's open connections so an ended session sends no new commands.
  disconnect: (owner: string) => void
  close: () => Promise<void>
}

export async function startCdpRelay(options: CdpRelayOptions): Promise<CdpRelay> {
  const host = options.host ?? '127.0.0.1'
  const connections = new Map<string, Set<Socket>>()
  const holds = new TabHolds()
  const server = createServer((client) => handleClient(client, options, host, server, connections, holds))
  const close = trackRelaySockets(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('CDP relay did not bind a TCP port')
  return {
    port: address.port,
    holdTab: (targetId) => holds.hold(targetId),
    driverUsesWebAuthn: (targetId) => holds.webAuthnOn(targetId),
    disconnect: (owner) => {
      for (const client of connections.get(owner) ?? []) client.destroy()
    },
    close,
  }
}

export function cdpWebSocketUrl(port: number, token: string): string {
  return `ws://127.0.0.1:${port}/devtools/browser/typeclaw?token=${encodeURIComponent(token)}`
}

function handleClient(
  client: Socket,
  options: CdpRelayOptions,
  host: string,
  server: Server,
  connections: Map<string, Set<Socket>>,
  holds: TabHolds,
): void {
  let buffered = Buffer.alloc(0)
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk])
    const headEnd = buffered.indexOf('\r\n\r\n')
    if (headEnd === -1) {
      if (buffered.length > MAX_HEAD_BYTES) client.destroy()
      return
    }
    client.off('data', onData)
    client.pause()
    const head = buffered.subarray(0, headEnd).toString('latin1')
    const rest = buffered.subarray(headEnd + 4)
    const request = parseHead(head)
    const token = request?.token
    const owner = token === undefined ? undefined : options.sessions?.ownerOf(token)
    if (request === null || token === undefined || (owner === undefined && !tokenMatches(token, options.token))) {
      client.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    const relayPort = (server.address() as { port: number }).port
    if (owner !== undefined) trackConnection(connections, owner, client)
    const forward = async (): Promise<void> => {
      const ready = options.ensureReady?.()
      if (!(await (ready === undefined ? true : readyBeforeDeadline(ready)))) {
        client.end(
          'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
        )
        return
      }
      if (client.destroyed) return
      if (!request.isUpgrade) {
        await answerDiscovery(client, options.upstreamSocket, token, request.path, `${host}:${relayPort}`)
        return
      }
      const taps =
        owner === undefined || options.sessions === undefined
          ? undefined
          : tabTaps(
              owner,
              options.sessions,
              () => holds.recheck(),
              (targetId) => holds.resetWebAuthn(targetId),
            )
      const page = PAGE_PATH.exec(request.path)?.[1]
      if (taps !== undefined && page !== undefined) taps.attached(page)
      if (owner !== undefined && options.sessions !== undefined) {
        const sessions = options.sessions
        sessions.onConnection(owner, true)
        client.once('close', () => sessions.onConnection(owner, false))
      }
      if (owner !== undefined) await options.sessions?.admit(owner)
      if (!client.destroyed) pipeUpgrade(client, options.upstreamSocket, request, rest, taps, holds)
    }
    void forward().catch(() => client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'))
  }
  client.on('data', onData)
  client.on('error', () => client.destroy())
}

async function readyBeforeDeadline(ready: Promise<void>): Promise<boolean> {
  const deadline = Promise.withResolvers<false>()
  const timer = setTimeout(() => deadline.resolve(false), CDP_STARTUP_WAIT_MS)
  try {
    return await Promise.race([ready.then(() => true), deadline.promise])
  } finally {
    clearTimeout(timer)
  }
}

type ParsedHead = {
  method: string
  path: string
  token: string | undefined
  isUpgrade: boolean
  headerLines: string[]
}

function parseHead(head: string): ParsedHead | null {
  const [requestLine, ...headerLines] = head.split('\r\n')
  const match = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(requestLine ?? '')
  if (match === null) return null
  let url: URL
  try {
    url = new URL(match[2]!, 'http://relay.invalid')
  } catch {
    return null
  }
  const queryToken = url.searchParams.get('token') ?? undefined
  url.searchParams.delete('token')
  const authorization = headerLines
    .find((line) => line.toLowerCase().startsWith('authorization:'))
    ?.slice('authorization:'.length)
    .trim()
  const headerToken = authorization?.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : undefined
  const isUpgrade = headerLines.some((line) => /^upgrade:\s*websocket\s*$/i.test(line))
  return {
    method: match[1]!,
    path: `${url.pathname}${url.search}`,
    token: queryToken ?? headerToken,
    isUpgrade,
    // Dropping the compression offer keeps frames readable by the tab taps;
    // the hop is loopback, so compression saved nothing.
    headerLines: headerLines.filter((line) => {
      const lower = line.toLowerCase()
      return !lower.startsWith('authorization:') && !lower.startsWith('sec-websocket-extensions:')
    }),
  }
}

function tokenMatches(candidate: string | undefined, expected: string): boolean {
  if (candidate === undefined) return false
  const a = Buffer.from(candidate)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

// Chrome's browser target id changes on every launch, so clients connect to a
// stable `/devtools/browser/<anything>` path and the relay substitutes the
// live id discovered from Chrome itself.
function pipeUpgrade(
  client: Socket,
  upstreamSocket: string,
  request: ParsedHead,
  rest: Buffer,
  taps: TabTaps | undefined,
  holds: TabHolds,
): void {
  void resolveBrowserPath(upstreamSocket, request.path).then(
    (path) => {
      // The session may have been dropped while the lookup ran.
      if (client.destroyed) return
      const upstream = connect(upstreamSocket)
      upstream.on('connect', () => {
        upstream.write(`${request.method} ${path} HTTP/1.1\r\n${request.headerLines.join('\r\n')}\r\n\r\n`)
        if (rest.length > 0) upstream.write(rest)
        if (taps !== undefined) {
          if (rest.length > 0) taps.fromClient(rest)
          client.on('data', taps.fromClient)
          upstream.on('data', skipResponseHead(taps.fromBrowser))
        }
        // The close handler below owns upstream teardown, so a reply Chrome still
        // owes this connection is not cut off by the client's end. Chrome ends
        // the session on the driver's close frame, so the relay ends the
        // driver's connection itself instead of forwarding it. No close reply
        // is written: it could land inside a Chrome frame still being piped.
        const toUpstream =
          taps === undefined
            ? upstream
            : closeFramesDropped(upstream, () => {
                upstream.unpipe(client)
                client.end()
              })
        client.pipe(toUpstream, { end: false })
        upstream.pipe(client)
        client.resume()
        if (taps !== undefined)
          holds.track({
            client,
            upstream: toUpstream,
            targets: taps.targets,
            webAuthnOn: taps.webAuthnOn,
            resetWebAuthn: taps.resetWebAuthn,
          })
      })
      upstream.on('error', () => client.destroy())
      upstream.on('close', () => {
        client.destroy()
        // Chrome's side is gone only now, a deferred disconnect included: its sessions detached from their tabs.
        if (taps !== undefined) for (const tab of taps.attachedTabs()) holds.resetWebAuthn(tab)
      })
      client.on('close', () => {
        if (taps === undefined) return void upstream.destroy()
        // Chrome creates the tab even though nobody reads the reply, so keep
        // reading until it arrives and the tab is attributed to its session.
        // A held tab keeps this session open too, or its close would detach.
        upstream.unpipe(client)
        upstream.resume()
        let abandoned = false
        let gone = false
        // Judged when it runs, not at the disconnect: a hold can begin while a create reply is still owed.
        const teardown = (): void => {
          if (gone || (!abandoned && taps.pendingCreates() > 0)) return
          if (holds.holdsAny(taps.targets)) return holds.onReleased(taps.targets, teardown)
          gone = true
          clearTimeout(giveUp)
          // Reset before Chrome's side goes, so no ownership outlives the sessions this close detaches.
          for (const tab of taps.attachedTabs()) holds.resetWebAuthn(tab)
          upstream.destroy()
        }
        // The grace only bounds the wait for a create reply; a hold still decides when the session ends.
        const giveUp = setTimeout(() => {
          abandoned = true
          teardown()
        }, PENDING_CREATE_GRACE_MS)
        taps.onSettled(teardown)
        teardown()
      })
    },
    () => client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'),
  )
}

function trackConnection(connections: Map<string, Set<Socket>>, owner: string, client: Socket): void {
  let owned = connections.get(owner)
  if (owned === undefined) connections.set(owner, (owned = new Set()))
  owned.add(client)
  client.once('close', () => {
    owned.delete(client)
    if (owned.size === 0 && connections.get(owner) === owned) connections.delete(owner)
  })
}

type TabTaps = {
  // The tabs this connection attached to, as its commands and Chrome's events show.
  targets: ReadonlySet<string>
  fromClient: (chunk: Buffer) => void
  fromBrowser: (chunk: Buffer) => void
  pendingCreates: () => number
  onSettled: (callback: () => void) => void
  attached: (targetId: string) => void
  // Whether one of this connection's sessions on the tab has WebAuthn enabled.
  webAuthnOn: (targetId: string) => boolean
  resetWebAuthn: (targetId: string) => void
  // The tabs this connection's sessions are attached to upstream, the page of a page connection included.
  attachedTabs: () => ReadonlySet<string>
}

function tabTaps(
  owner: string,
  sessions: CdpRelaySessions,
  onTarget: (targetId: string) => void,
  // A tab's whole WebAuthn environment was reset (a confirmed disable or a detach), whoever's session it was.
  onReset: (targetId: string) => void,
): TabTaps {
  const targets = new Set<string>()
  const used = (targetId: string): void => {
    targets.add(targetId)
    sessions.onTabUsed(owner, targetId)
    onTarget(targetId)
  }
  // Flattened sessions each number their own commands, so a reply is matched by its session and id together.
  const key = (session: unknown, id: number): string => `${typeof session === 'string' ? session : ''}:${id}`
  const pendingCreates = new Set<string>()
  const settledCallbacks: (() => void)[] = []
  // WebAuthn is enabled per DevTools session, and a session belongs to one tab. A page-endpoint connection's own
  // session has no id, and belongs to its page. State changes count once Chrome confirms them.
  const PAGE_SESSION = ''
  let page: string | undefined
  const sessionTabs = new Map<string, string>()
  const pendingAttaches = new Map<string, string>()
  const pendingWebAuthn = new Map<string, { session: string; on: boolean }>()
  const webAuthnSessions = new Set<string>()
  const tabOf = (session: string): string | undefined => (session === PAGE_SESSION ? page : sessionTabs.get(session))
  const fromClient = createTextMessageTap((text) => {
    if (text.includes('"WebAuthn.enable"') || text.includes('"WebAuthn.disable"')) {
      const message = parseCdpMessage(text)
      const on = message?.method === 'WebAuthn.enable'
      if ((on || message?.method === 'WebAuthn.disable') && typeof message?.id === 'number') {
        pendingWebAuthn.set(key(message.sessionId, message.id), {
          session: typeof message.sessionId === 'string' ? message.sessionId : PAGE_SESSION,
          on,
        })
      }
    }
    if (!text.includes('"Target.')) return
    const message = parseCdpMessage(text)
    if (message?.method === 'Target.createTarget' && typeof message.id === 'number') {
      pendingCreates.add(key(message.sessionId, message.id))
    } else if (message?.method === 'Target.attachToTarget' && typeof message.params?.['targetId'] === 'string') {
      used(message.params['targetId'])
      if (typeof message.id === 'number')
        pendingAttaches.set(key(message.sessionId, message.id), message.params['targetId'])
    }
  }, MAX_TAPPED_MESSAGE_BYTES)
  const fromBrowser = createTextMessageTap((text) => {
    // Engines that auto-attach (browser-use) learn of tabs from this event
    // instead of sending Target.attachToTarget themselves.
    if (text.includes('"Target.attachedToTarget"')) {
      const params = parseCdpMessage(text)?.params
      const info = params?.['targetInfo'] as Record<string, unknown> | undefined
      if (typeof info?.['targetId'] === 'string' && typeof params?.['sessionId'] === 'string') {
        sessionTabs.set(params['sessionId'], info['targetId'])
      }
      if (info?.['type'] === 'page' && typeof info['targetId'] === 'string') used(info['targetId'])
      return
    }
    if (text.includes('"Target.detachedFromTarget"')) {
      const session = parseCdpMessage(text)?.params?.['sessionId']
      if (typeof session === 'string') {
        const tab = sessionTabs.get(session)
        sessionTabs.delete(session)
        webAuthnSessions.delete(session)
        // Chrome disables a detaching session's handlers, which clears the tab's environment for every session.
        if (tab !== undefined) onReset(tab)
      }
      return
    }
    if (pendingCreates.size === 0 && pendingAttaches.size === 0 && pendingWebAuthn.size === 0) return
    const message = parseCdpMessage(text)
    if (typeof message?.id !== 'number' || message.method !== undefined) return
    const reply = key(message.sessionId, message.id)
    const attaching = pendingAttaches.get(reply)
    if (attaching !== undefined) {
      pendingAttaches.delete(reply)
      const session = message.result?.['sessionId']
      if (typeof session === 'string') sessionTabs.set(session, attaching)
      return
    }
    const change = pendingWebAuthn.get(reply)
    if (change !== undefined) {
      pendingWebAuthn.delete(reply)
      if (message.error === undefined) {
        if (change.on) webAuthnSessions.add(change.session)
        else {
          // Disabling clears the tab's shared environment, so every session's ownership of it ends.
          const tab = tabOf(change.session)
          if (tab !== undefined) onReset(tab)
        }
      }
      return
    }
    if (!pendingCreates.delete(reply)) return
    const targetId = message.result?.['targetId']
    if (typeof targetId === 'string') sessions.onTabCreated(owner, targetId)
    if (pendingCreates.size === 0) for (const callback of settledCallbacks.splice(0)) callback()
  }, MAX_TAPPED_MESSAGE_BYTES)
  return {
    targets,
    fromClient,
    fromBrowser,
    pendingCreates: () => pendingCreates.size,
    onSettled: (callback) => void settledCallbacks.push(callback),
    attached: (targetId) => {
      page = targetId
      used(targetId)
    },
    webAuthnOn: (targetId) => {
      for (const session of webAuthnSessions) if (tabOf(session) === targetId) return true
      return false
    },
    resetWebAuthn: (targetId) => {
      for (const session of webAuthnSessions) if (tabOf(session) === targetId) webAuthnSessions.delete(session)
    },
    attachedTabs: () => new Set([...sessionTabs.values(), ...(page === undefined ? [] : [page])]),
  }
}

function closeFramesDropped(upstream: Socket, onClose: () => void): Writable {
  const filter = createCloseFrameFilter(onClose)
  return new Writable({
    write(chunk: Buffer, _encoding, done) {
      const kept = filter(chunk)
      // A write failure is the upstream's own error, which its handler already turns into teardown.
      if (kept.length === 0 || upstream.destroyed) return done()
      upstream.write(kept, () => done())
    },
  })
}

type Piped = {
  client: Socket
  upstream: Writable
  targets: ReadonlySet<string>
  webAuthnOn: (targetId: string) => boolean
  resetWebAuthn: (targetId: string) => void
}

class TabHolds {
  readonly #held = new Map<string, number>()
  readonly #tracked = new Set<Piped>()
  readonly #paused = new Set<Piped>()
  #waiting: { targets: ReadonlySet<string>; done: () => void }[] = []

  hold(targetId: string): () => void {
    this.#held.set(targetId, (this.#held.get(targetId) ?? 0) + 1)
    this.recheck()
    let released = false
    return () => {
      if (released) return
      released = true
      const left = (this.#held.get(targetId) ?? 1) - 1
      if (left > 0) this.#held.set(targetId, left)
      else this.#held.delete(targetId)
      this.#settle()
    }
  }

  resetWebAuthn(targetId: string): void {
    for (const piped of this.#tracked) piped.resetWebAuthn(targetId)
  }

  webAuthnOn(targetId: string): boolean {
    for (const piped of this.#tracked) if (piped.webAuthnOn(targetId)) return true
    return false
  }

  holdsAny(targets: ReadonlySet<string>): boolean {
    for (const target of targets) if (this.#held.has(target)) return true
    return false
  }

  track(piped: Piped): void {
    this.#tracked.add(piped)
    piped.client.once('close', () => this.#tracked.delete(piped))
    this.recheck()
  }

  // A connection can attach to a tab after the hold began; its later commands wait too.
  recheck(): void {
    for (const piped of this.#tracked) {
      if (this.#paused.has(piped) || !this.holdsAny(piped.targets)) continue
      this.#paused.add(piped)
      // Paused, the socket also reads no close: a driver that disconnects now detaches once the hold ends.
      piped.client.unpipe(piped.upstream)
      piped.client.pause()
    }
  }

  onReleased(targets: ReadonlySet<string>, done: () => void): void {
    if (this.holdsAny(targets)) this.#waiting.push({ targets, done })
    else done()
  }

  #settle(): void {
    for (const piped of this.#paused) {
      if (this.holdsAny(piped.targets)) continue
      this.#paused.delete(piped)
      if (piped.client.destroyed) continue
      piped.client.pipe(piped.upstream, { end: false })
      piped.client.resume()
    }
    const waiting = this.#waiting
    this.#waiting = []
    for (const wait of waiting) this.onReleased(wait.targets, wait.done)
  }
}

type CdpMessage = {
  id?: unknown
  method?: unknown
  sessionId?: unknown
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: unknown
}

function parseCdpMessage(text: string): CdpMessage | undefined {
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed !== null && typeof parsed === 'object' ? (parsed as CdpMessage) : undefined
  } catch {
    return undefined
  }
}

// Chrome's `101 Switching Protocols` head precedes its first frame.
function skipResponseHead(onFrames: (chunk: Buffer) => void): (chunk: Buffer) => void {
  let head: Buffer | undefined = Buffer.alloc(0)
  return (chunk) => {
    if (head === undefined) return onFrames(chunk)
    head = Buffer.concat([head, chunk])
    const end = head.indexOf('\r\n\r\n')
    if (end === -1) return
    const frames = head.subarray(end + 4)
    head = undefined
    if (frames.length > 0) onFrames(frames)
  }
}

async function resolveBrowserPath(upstreamSocket: string, path: string): Promise<string> {
  if (!BROWSER_PATH.test(path)) return path
  const version = (await fetchUpstreamJson(upstreamSocket, '/json/version')) as { webSocketDebuggerUrl?: string }
  const live = version.webSocketDebuggerUrl === undefined ? undefined : new URL(version.webSocketDebuggerUrl).pathname
  if (live === undefined) throw new Error('Chrome did not report a browser target')
  return path.replace(BROWSER_PATH, live)
}

// `/json/*` answers embed Chrome's private `127.0.0.1:9222`; rewrite them to
// the relay (with the token) so a client that discovers over HTTP reconnects
// through the relay instead of to an address it cannot reach.
async function answerDiscovery(client: Socket, upstreamSocket: string, token: string, path: string, relayHost: string) {
  try {
    const body = await fetchUpstreamText(upstreamSocket, path)
    const rewritten = body.replace(
      /ws:\/\/[^/"]+(\/devtools\/[^"]+)/g,
      (_all, devtoolsPath: string) => `ws://${relayHost}${devtoolsPath}?token=${encodeURIComponent(token)}`,
    )
    const bytes = Buffer.from(rewritten)
    client.write(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=UTF-8\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`,
    )
    client.end(bytes)
  } catch {
    client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  }
}

async function fetchUpstreamJson(upstreamSocket: string, path: string): Promise<unknown> {
  return JSON.parse(await fetchUpstreamText(upstreamSocket, path)) as unknown
}

async function fetchUpstreamText(upstreamSocket: string, path: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1${path}`, { unix: upstreamSocket } as RequestInit)
  if (!response.ok) throw new Error(`DevTools answered ${response.status} for ${path}`)
  return response.text()
}

// Token-gated raw byte relay for the BrowserSkill daemon socket: the client
// sends the token and a newline, then speaks the daemon's own protocol. A
// `<token> describe` line instead returns `describe()` (the daemon's
// daemon.json, which the CLI cross-checks against the IPC daemon's pid).
export async function startTokenStreamRelay(options: {
  token: string
  upstreamSocket: string
  describe?: () => Promise<string>
  ensureReady?: () => Promise<void>
}): Promise<Omit<CdpRelay, 'disconnect' | 'holdTab' | 'driverUsesWebAuthn'>> {
  const server = createServer((client) => {
    let buffered = Buffer.alloc(0)
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk])
      const newline = buffered.indexOf('\n')
      if (newline === -1) {
        if (buffered.length > 1024) client.destroy()
        return
      }
      client.off('data', onData)
      client.pause()
      const [candidate, verb] = buffered.subarray(0, newline).toString('latin1').split(' ')
      if (!tokenMatches(candidate, options.token)) {
        client.destroy()
        return
      }
      const forward = async (): Promise<void> => {
        await options.ensureReady?.()
        if (client.destroyed) return
        if (verb === 'describe' && options.describe !== undefined) {
          client.end(await options.describe())
          return
        }
        const upstream = connect(options.upstreamSocket)
        upstream.on('connect', () => {
          const rest = buffered.subarray(newline + 1)
          if (rest.length > 0) upstream.write(rest)
          client.pipe(upstream)
          upstream.pipe(client)
          client.resume()
        })
        upstream.on('error', () => client.destroy())
        upstream.on('close', () => client.destroy())
        client.on('close', () => upstream.destroy())
      }
      void forward().catch(() => client.destroy())
    }
    client.on('data', onData)
    client.on('error', () => client.destroy())
  })
  const close = trackRelaySockets(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as { port: number }
  return { port: address.port, close }
}

function trackRelaySockets(server: Server): () => Promise<void> {
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  return () =>
    new Promise((resolve) => {
      server.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    })
}
