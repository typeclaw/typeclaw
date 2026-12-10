import type { AmbientItem, MemoryIngestPayload } from './ingest'
import type { FragmentProvenance } from './stream-events'

export type AmbientBatch = Omit<MemoryIngestPayload, 'agentDir'>

type Schedule = (run: () => void, ms: number) => () => void

const defaultSchedule: Schedule = (run, ms) => {
  const timer = setTimeout(run, ms)
  return () => clearTimeout(timer)
}

// Collects ambient items per source and hands each source's batch to `flush`
// once it is large enough or old enough. Batching keeps distiller calls rare
// in busy channels; flushes run one at a time so concurrent batches never race
// on today's daily stream.
export function createAmbientQueue(options: {
  readonly flush: (batch: AmbientBatch) => Promise<void>
  readonly onError: (err: unknown) => void
  readonly maxItems: number
  readonly maxDelayMs: number
  // Released batches waiting behind a slow flush. Beyond this, new batches are
  // dropped and reported, so a stalled distiller cannot grow memory without end.
  readonly maxQueued: number
  readonly schedule?: Schedule
}) {
  const schedule = options.schedule ?? defaultSchedule
  const pending = new Map<string, { where?: FragmentProvenance; items: AmbientItem[]; cancel: () => void }>()
  let chain: Promise<void> = Promise.resolve()
  let disposed = false
  let queued = 0

  const release = (source: string): void => {
    if (disposed) return
    const entry = pending.get(source)
    if (entry === undefined) return
    pending.delete(source)
    entry.cancel()
    const batch: AmbientBatch = { source, items: entry.items, ...(entry.where ? { where: entry.where } : {}) }
    if (queued >= options.maxQueued) {
      options.onError(new Error(`ambient backlog full; dropped ${batch.items.length} items from ${source}`))
      return
    }
    queued++
    chain = chain
      .then(() => {
        queued--
        if (!disposed) return options.flush(batch)
      })
      .catch(options.onError)
  }

  return {
    add(source: string, where: FragmentProvenance | undefined, items: readonly AmbientItem[]): void {
      if (disposed || items.length === 0) return
      let entry = pending.get(source)
      if (entry === undefined) {
        entry = { items: [], cancel: schedule(() => release(source), options.maxDelayMs) }
        pending.set(source, entry)
      }
      if (where !== undefined) entry.where = where
      entry.items.push(...items)
      if (entry.items.length >= options.maxItems) release(source)
    },
    idle: (): Promise<void> => chain,
    // Pending and queued batches are dropped at stop: memory capture is
    // opportunistic, and no ingestion may start after the plugin is torn down.
    dispose(): void {
      disposed = true
      for (const entry of pending.values()) entry.cancel()
      pending.clear()
    },
  }
}
