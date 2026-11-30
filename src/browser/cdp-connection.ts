// One CDP WebSocket to the shared browser: commands with a reply timeout, and
// events delivered to listeners registered before the command that triggers them.

const COMMAND_TIMEOUT_MS = 10_000

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
type EventListener = { method: string; sessionId: string | undefined; onEvent: (params: unknown) => void }

export class CdpConnection {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Set<EventListener>()
  closed = false

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => this.onMessage(String(event.data)))
    socket.addEventListener('close', () => {
      this.closed = true
      for (const p of this.pending.values()) {
        clearTimeout(p.timer)
        p.reject(new Error('browser connection closed'))
      }
      this.pending.clear()
    })
  }

  static open(url: string): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      socket.addEventListener('open', () => resolve(new CdpConnection(socket)), { once: true })
      socket.addEventListener('error', () => reject(new Error('could not connect to the shared browser')), {
        once: true,
      })
    })
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, COMMAND_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
    })
  }

  // Registered before the triggering command so a fast event can't slip past.
  waitForEvent(
    method: string,
    sessionId: string,
    predicate: (params: unknown) => boolean,
    timeoutMs: number,
  ): Promise<unknown> {
    // Resolves with the matching event's params, or undefined once the timeout passes.
    return new Promise((resolve) => {
      const listener: EventListener = {
        method,
        sessionId,
        onEvent: (params) => {
          if (!predicate(params)) return
          finish(params ?? {})
        },
      }
      const timer = setTimeout(() => finish(undefined), timeoutMs)
      const finish = (value: unknown): void => {
        clearTimeout(timer)
        this.listeners.delete(listener)
        resolve(value)
      }
      this.listeners.add(listener)
    })
  }

  // A standing subscription; `sessionId` undefined matches browser-level events. Returns the unsubscribe.
  subscribe(method: string, sessionId: string | undefined, onEvent: (params: unknown) => void): () => void {
    const listener: EventListener = { method, sessionId, onEvent }
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  close(): void {
    this.socket.close()
  }

  private onMessage(raw: string): void {
    const message = JSON.parse(raw) as {
      id?: number
      result?: unknown
      error?: { message: string }
      method?: string
      params?: unknown
      sessionId?: string
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error !== undefined) pending.reject(new Error(message.error.message))
      else pending.resolve(message.result)
      return
    }
    for (const listener of this.listeners) {
      if (listener.method === message.method && listener.sessionId === message.sessionId)
        listener.onEvent(message.params)
    }
  }
}

// The runtime's own connection to a browser and its sessions on that browser's tabs, shared by the secret filler and
// the passkey tool and kept for as long as Chrome keeps them. Chrome clears a tab's whole virtual-authenticator
// environment, a driver's authenticators included, whenever any DevTools session on the tab detaches, so the runtime
// never detaches: not on a refusal, not after a fill, and not after a ceremony.
export type RuntimeTabs = { cdp: CdpConnection; sessions: Map<string, Promise<string>> }

const runtimeBrowsers = new Map<string, Promise<RuntimeTabs>>()

export async function runtimeTabs(cdpUrl: string): Promise<RuntimeTabs> {
  const known = await runtimeBrowsers.get(cdpUrl)?.catch(() => undefined)
  if (known !== undefined && !known.cdp.closed) return known
  const opening = CdpConnection.open(cdpUrl).then((cdp) => {
    const tabs: RuntimeTabs = { cdp, sessions: new Map() }
    cdp.subscribe('Target.detachedFromTarget', undefined, (params) => {
      const { targetId } = params as { targetId?: string }
      if (targetId !== undefined) tabs.sessions.delete(targetId)
    })
    return tabs
  })
  runtimeBrowsers.set(cdpUrl, opening)
  opening.catch(() => runtimeBrowsers.delete(cdpUrl))
  return opening
}

export function tabSession(tabs: RuntimeTabs, targetId: string): Promise<string> {
  const known = tabs.sessions.get(targetId)
  if (known !== undefined) return known
  const attaching = tabs.cdp
    .send('Target.attachToTarget', { targetId, flatten: true })
    .then((result) => (result as { sessionId: string }).sessionId)
  tabs.sessions.set(targetId, attaching)
  attaching.catch(() => tabs.sessions.delete(targetId))
  return attaching
}
