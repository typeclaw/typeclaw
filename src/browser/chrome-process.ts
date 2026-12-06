import { setTimeout as delay } from 'node:timers/promises'

import type { ManagedBrowserLogger } from './managed-browser'

const READY_TIMEOUT_MS = 60_000
const READY_POLL_MS = 250
const RESTART_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000] as const
const HEALTHY_RESET_MS = 5 * 60_000

type ChromeChild = Bun.Subprocess<'ignore', 'ignore', 'pipe'>

export function createChromeProcess(options: {
  readonly spawn: () => ChromeChild
  readonly socket: string
  readonly onReady: (signal: AbortSignal) => void
  readonly logger: ManagedBrowserLogger
}) {
  const shutdown = new AbortController()
  let ready: Promise<void> | undefined
  let child: ChromeChild | undefined
  let supervisor: Promise<void> | undefined

  const supervise = async (first: PromiseWithResolvers<void>): Promise<void> => {
    let attempt = first
    let backoff = 0
    let hasRun = false
    while (!shutdown.signal.aborted) {
      const startedAt = Date.now()
      const lifetime = new AbortController()
      const signal = AbortSignal.any([lifetime.signal, shutdown.signal])
      try {
        const browser = options.spawn()
        child = browser
        const stderr = new Response(browser.stderr).text().catch(() => '')
        const exited = browser.exited.then(async (code) => {
          const detail = (await stderr).trim().split('\n').slice(-3).join(' | ')
          return `managed browser exited with code ${code}${detail === '' ? '' : `: ${detail}`}`
        })
        await Promise.race([
          waitUntilReady(options.socket, signal),
          exited.then((message) => {
            throw new Error(message)
          }),
        ])
        signal.throwIfAborted()
        options.onReady(signal)
        hasRun = true
        attempt.resolve()
        const message = await exited
        if (shutdown.signal.aborted) return
        if (Date.now() - startedAt > HEALTHY_RESET_MS) backoff = 0
        options.logger.warn(`${message}; restarting in ${restartDelay(backoff) / 1000}s`)
      } catch (error) {
        child?.kill()
        await child?.exited
        if (!shutdown.signal.aborted) {
          options.logger.error(`managed browser failed to start; browser engines are unavailable: ${String(error)}`)
        }
        if (!hasRun) ready = undefined
        attempt.reject(error)
        if (!hasRun) return // Do not retry an initial failure until the next real use.
      } finally {
        child = undefined
        lifetime.abort()
      }
      if (shutdown.signal.aborted) return
      attempt = Promise.withResolvers<void>()
      ready = attempt.promise
      void ready.catch(() => undefined) // An automatic restart may have no callers waiting yet.
      try {
        await delay(restartDelay(backoff++), undefined, { signal: shutdown.signal })
      } catch (error) {
        attempt.reject(error)
        return
      }
    }
  }

  return {
    ensureReady: (): Promise<void> => {
      if (shutdown.signal.aborted) return Promise.reject(shutdown.signal.reason)
      if (ready === undefined) {
        const first = Promise.withResolvers<void>()
        ready = first.promise
        supervisor = supervise(first)
      }
      return ready
    },
    stop: async (): Promise<void> => {
      shutdown.abort()
      child?.kill()
      await supervisor
    },
  }
}

function restartDelay(attempt: number): number {
  return RESTART_BACKOFF_MS[attempt] ?? 60_000
}

async function waitUntilReady(socket: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(READY_TIMEOUT_MS)])
  let lastError: unknown
  while (!probeSignal.aborted) {
    try {
      const response = await fetch('http://127.0.0.1/json/version', { unix: socket, signal: probeSignal })
      if (response.ok) return
      lastError = new Error(`DevTools answered ${response.status}`)
    } catch (error) {
      lastError = error
    }
    if (Date.now() >= deadline) break
    await delay(READY_POLL_MS, undefined, { signal })
  }
  signal.throwIfAborted()
  throw new Error(`DevTools did not answer within ${READY_TIMEOUT_MS / 1000}s (${String(lastError)})`)
}
