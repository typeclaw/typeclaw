import { createHash } from 'node:crypto'

import { raceWithAbortSignal } from '@earendil-works/pi-ai/utils/abort'

import type { WatchRecord } from './store'
import { recordSchema, WatchStore } from './store'
import { conversationKey } from './target'
import type { WatchWakeTarget } from './types'
import type { ProbeResult } from './verdict'

const minute = 60_000,
  hour = 60 * minute,
  day = 24 * hour
export type WatchClock = { now: () => number; after: (ms: number, fn: () => Promise<void>) => () => void }
export const systemClock: WatchClock = {
  now: Date.now,
  after: (ms, fn) => {
    const t = setTimeout(() => {
      void fn().catch((e) => console.warn('[watch]', e))
    }, ms)
    return () => clearTimeout(t)
  },
}
type NewWatch = Pick<
  WatchRecord,
  'description' | 'mode' | 'probe' | 'createdByRole' | 'createdByOrigin' | 'wakeTarget' | 'waitsFor'
> & { deadlineMs?: number }
export class WatchService {
  private running = false
  private cancelTimer?: () => void
  private readonly inflight = new Map<string, { controller: AbortController; task: Promise<void> }>()
  constructor(
    readonly store: WatchStore,
    private readonly run: (w: WatchRecord, s: AbortSignal) => Promise<ProbeResult>,
    private readonly cleanup: (id: string) => Promise<void>,
    private readonly pending: () => void,
    private readonly clock = systemClock,
    // Memory-mode output goes to memory, never to a conversation.
    private readonly onItems: (w: WatchRecord, items: readonly string[]) => void = () => {},
    // Memory watches feed memory only; while memory feeds are off they are
    // left in place but not polled.
    private readonly memoryEnabled: () => boolean = () => true,
  ) {}
  async start(afterRestore?: () => Promise<void>) {
    await this.store.restore()
    await afterRestore?.()
    for (const w of this.store.records) if (isEnded(w)) await this.cleanup(w.id)
    this.running = true
    this.arm()
    this.pending()
  }
  async stop() {
    this.running = false
    this.cancelTimer?.()
    for (const r of this.inflight.values()) r.controller.abort()
    await Promise.allSettled([...this.inflight.values()].map((r) => r.task))
  }
  async create(input: NewWatch): Promise<string>
  async create(input: NewWatch, matchesExisting: (watch: WatchRecord) => boolean): Promise<string | undefined>
  async create(input: NewWatch, matchesExisting?: (watch: WatchRecord) => boolean) {
    const now = this.clock.now(),
      ttl = input.deadlineMs ?? 14 * day
    if (!(ttl > 0 && ttl <= 30 * day)) throw new Error('Watch deadline must be positive and at most 30 days')
    if (input.mode === 'memory' && input.waitsFor !== undefined)
      throw new Error('A memory watch never wakes, so it cannot be linked to a todo with waitsFor.')
    const record = recordSchema.parse({
      ...input,
      id: crypto.randomUUID(),
      createdAt: now,
      deadline: now + ttl,
      nextRunAt: now,
      status: 'active',
      consecutiveWakes: 0,
      consecutiveFailures: 0,
      pending: [],
    })
    let created = false
    await this.store.update((rows) => {
      // Check under the store's write queue so simultaneous bash calls cannot both register.
      if (matchesExisting && rows.some((watch) => !isEnded(watch) && watch.deadline > now && matchesExisting(watch)))
        return
      rows.push(record)
      created = true
    })
    if (!created) return undefined
    this.arm()
    return record.id
  }
  async change(id: string, action: 'rearm' | 'cancel', caller: WatchWakeTarget) {
    await this.store.update((rows) => {
      const w = rows.find((row) => row.id === id)
      if (!w || isEnded(w)) throw new Error('Watch is not live')
      if (action === 'cancel') {
        const notifyTarget =
          w.mode !== 'memory' && w.waitsFor !== undefined && conversationKey(w.wakeTarget) !== conversationKey(caller)
        const summary = `Watch cancelled; no further results will arrive for: ${w.waitsFor}`
        w.status = 'cancelled'
        w.pending = []
        if (notifyTarget) enqueueWake(rows, w, summary, true)
        return
      }
      if (w.status !== 'paused' || w.deadline <= this.clock.now())
        throw new Error('Only an unexpired paused watch can be rearmed')
      w.status = 'active'
      w.consecutiveWakes = 0
      w.nextRunAt = this.clock.now()
    })
    if (action === 'cancel') {
      this.pending()
      const run = this.inflight.get(id)
      run?.controller.abort()
      await run?.task
      await this.cleanup(id)
    }
    this.arm()
  }
  async progress(target: WatchWakeTarget) {
    const key = conversationKey(target)
    const matches = (w: WatchRecord) =>
      w.status === 'active' && w.consecutiveWakes > 0 && conversationKey(w.wakeTarget) === key
    if (this.store.records.some(matches))
      await this.store.update((rows) => {
        for (const w of rows.filter(matches)) w.consecutiveWakes = 0
      })
  }
  // Moves a live watch's deadline without touching its id, cursor or state.
  async extend(id: string, ttl: number) {
    if (!(ttl > 0 && ttl <= 30 * day)) throw new Error('Watch deadline must be positive and at most 30 days')
    await this.store.update((rows) => {
      const w = rows.find((row) => row.id === id)
      if (!w || isEnded(w)) throw new Error('Watch is not live')
      w.deadline = this.clock.now() + ttl
    })
    this.arm()
  }
  // A paused memory watch is still due at its deadline, so it expires and is
  // cleaned up on time; tick never runs a probe once the deadline has passed.
  private due(w: WatchRecord) {
    return w.mode === 'memory' && !this.memoryEnabled() ? w.deadline : dueAt(w)
  }
  private arm(retryMs = 0) {
    this.cancelTimer?.()
    if (!this.running || this.inflight.size >= 2) return
    const due = this.store.records.filter((w) => !isEnded(w) && !this.inflight.has(w.id)).map((w) => this.due(w))
    if (!due.length) return
    this.cancelTimer = this.clock.after(
      Math.min(2_147_483_647, Math.max(retryMs, Math.min(...due) - this.clock.now())),
      async () => {
        const tasks = []
        for (const w of this.store.records
          .filter((w) => !isEnded(w) && !this.inflight.has(w.id) && this.due(w) <= this.clock.now())
          .sort((a, b) => this.due(a) - this.due(b))) {
          if (this.inflight.size >= 2) break
          const controller = new AbortController()
          let retry = 0
          const task = this.tick(w, controller.signal)
            .catch((e) => {
              retry = minute
              console.warn(`[watch] ${w.id}:`, e)
            })
            .finally(() => {
              this.inflight.delete(w.id)
              this.arm(retry)
            })
          this.inflight.set(w.id, { controller, task })
          tasks.push(task)
        }
        this.arm()
        await Promise.all(tasks)
      },
    )
  }
  private async tick(snapshot: WatchRecord, signal: AbortSignal) {
    let result: ProbeResult | undefined, failure: string | undefined
    const startedAt = this.clock.now()
    if (snapshot.deadline > startedAt) {
      // The service owns the slot; a hook or bundled probe need not cooperate
      // with abort. Timeout fails this attempt, not the watch's lifecycle.
      const timeout = new AbortController()
      const attempt = AbortSignal.any([signal, timeout.signal])
      const clearTimeout = this.clock.after(2 * minute, async () =>
        timeout.abort(new Error('Probe timed out after 120 seconds')),
      )
      try {
        result = await raceWithAbortSignal(this.run(snapshot, attempt), attempt)
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e)
      } finally {
        clearTimeout()
      }
    }
    if (signal.aborted) return
    const now = this.clock.now()
    let accepted: readonly string[] | undefined
    await this.store.update((rows) => {
      const w = rows.find((row) => row.id === snapshot.id)
      if (!w || isEnded(w) || signal.aborted) return
      const wake = (summary: string, final = false) => {
        if (w.mode !== 'memory') enqueueWake(rows, w, summary, final)
      }
      if (now >= w.deadline) {
        w.status = 'expired'
        wake('Watch expired.', true)
        return
      }
      // A memory probe reads items since its cursor: a failed run must not move
      // it, and a successful one advances only to when its query began.
      if (w.mode !== 'memory') w.lastRunAt = now
      else if (result) w.lastRunAt = startedAt
      const age = now - w.createdAt
      let interval = age < hour ? minute : age < day ? 5 * minute : age < 7 * day ? 15 * minute : 30 * minute
      if (!result) {
        w.consecutiveFailures++
        interval *= 2 ** Math.min(8, w.consecutiveFailures)
        if (w.consecutiveFailures === 3) {
          console.warn(`[watch] ${w.id}: three consecutive probe failures`)
          wake(`Probe failed three times: ${failure}`)
        }
      } else {
        w.consecutiveFailures = 0
        w.state = result.state
        accepted = result.items
        interval = result.nextMs ?? interval
        const summary = result.summary || result.verdict
        const fingerprint = createHash('sha256')
          .update(result.eventKey === undefined ? summary : `bundled-event:${result.eventKey}`)
          .digest('hex')
        if (result.verdict === 'done') {
          w.status = 'done'
          if (w.waitsFor !== undefined) wake(result.summary || `Watch finished; ${w.waitsFor} may proceed.`, true)
          else if (result.wake === true) wake(summary, true)
        } else if (result.verdict === 'wake' && fingerprint !== w.lastSummaryFingerprint) {
          w.lastSummaryFingerprint = fingerprint
          w.consecutiveWakes++
          if (w.consecutiveWakes >= 5) w.status = 'paused'
          wake(w.status === 'paused' ? `${summary}\nWatch paused; rearm to continue.` : summary)
        } else w.consecutiveWakes = 0
      }
      w.nextRunAt = Math.min(w.deadline, now + Math.max(minute, Math.min(hour, interval)))
    }, signal)
    if (signal.aborted) return
    this.pending()
    if (accepted !== undefined) this.onItems(snapshot, accepted)
    if (this.store.records.some((w) => w.id === snapshot.id && isEnded(w))) await this.cleanup(snapshot.id)
  }
}
function enqueueWake(rows: readonly WatchRecord[], watch: WatchRecord, summary: string, final: boolean) {
  // Assign inside the serialized store write, in enqueue order.
  const sequence = 1 + rows.reduce((max, row) => Math.max(max, row.pending.at(-1)?.sequence ?? 0), 0)
  watch.pending.push({ key: crypto.randomUUID(), summary: summary.slice(0, 16_384), final, sequence })
}
function isEnded(w: WatchRecord) {
  return w.status !== 'active' && w.status !== 'paused'
}
function dueAt(w: WatchRecord) {
  return w.status === 'paused' ? w.deadline : Math.min(w.deadline, w.nextRunAt)
}
