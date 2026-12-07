import { join } from 'node:path'

import type { Aggregation } from './aggregate'
import { aggregate } from './aggregate'
import { scanAssistantRows } from './scan'

export type {
  Aggregation,
  AssistantUsage,
  DailyUsage,
  ModelUsage,
  OriginUsage,
  SessionUsage,
  UsageTotals,
} from './aggregate'
export { addAssistantUsage, emptyTotals, sumTotals } from './aggregate'
export type { AssistantRow, OriginKind } from './scan'
export { ORIGIN_KINDS } from './scan'

export type UsageReport = {
  generatedAt: number
  agentDir: string
  range: { since: number | null; until: number | null }
  // The process timezone used by the date helpers (startOfToday,
  // startOfDaysAgo) and by per-day grouping. Container processes default to
  // UTC; host CLI uses the user's local TZ. Surfaced explicitly so consumers
  // (humans, --json, downstream tooling) can interpret "today" unambiguously.
  timezone: string
  aggregation: Aggregation
  warnings: string[]
}

export type RunUsageOptions = {
  agentDir: string
  since?: number
  until?: number
}

export async function runUsage(opts: RunUsageOptions): Promise<UsageReport> {
  const warnings: string[] = []
  const sessionsDir = join(opts.agentDir, 'sessions')
  const rows = scanAssistantRows({
    sessionsDir,
    ...(opts.since !== undefined ? { since: opts.since } : {}),
    ...(opts.until !== undefined ? { until: opts.until } : {}),
    onWarn: (m) => warnings.push(m),
  })
  const aggregation = await aggregate(rows)
  return {
    generatedAt: Date.now(),
    agentDir: opts.agentDir,
    range: { since: opts.since ?? null, until: opts.until ?? null },
    timezone: processTimezone(),
    aggregation,
    warnings,
  }
}

const HOUR_MS = 60 * 60 * 1000

// Agent-wide token totals for runtime heuristics that ask often (each cron fire
// may). A full timestamp-based scan of the last `windowMs` is bucketed by hour
// and reused for `ttlMs`, so callers with different window starts share one
// scan; callers that arrive while a scan runs wait for it. A caller's start is
// rounded down to its hour, so totals are estimates.
export function createRecentTokenCounter(
  agentDir: string,
  { windowMs, ttlMs, now = Date.now }: { windowMs: number; ttlMs: number; now?: () => number },
): (since: number) => Promise<number> {
  let cached: { at: number; buckets: Promise<Map<number, number>> } | undefined
  return async (since) => {
    const at = now()
    if (cached === undefined || at - cached.at >= ttlMs) {
      const scan = { at, buckets: scanHourBuckets(agentDir, at - windowMs) }
      cached = scan
      // A failed scan is not reused; the next caller starts a fresh one.
      scan.buckets.catch(() => {
        if (cached === scan) cached = undefined
      })
    }
    const fromHour = Math.floor(since / HOUR_MS)
    let total = 0
    for (const [hour, tokens] of await cached.buckets) if (hour >= fromHour) total += tokens
    return total
  }
}

async function scanHourBuckets(agentDir: string, since: number): Promise<Map<number, number>> {
  const buckets = new Map<number, number>()
  for await (const row of scanAssistantRows({ sessionsDir: join(agentDir, 'sessions'), since })) {
    const hour = Math.floor(row.timestamp / HOUR_MS)
    buckets.set(hour, (buckets.get(hour) ?? 0) + row.totalTokens)
  }
  return buckets
}

function processTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return process.env.TZ ?? 'UTC'
  }
}

export function startOfToday(now: Date = new Date()): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function startOfDaysAgo(days: number, now: Date = new Date()): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - days)
  return d.getTime()
}
