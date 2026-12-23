import { CronExpressionParser } from 'cron-parser'

import type { PluginCheckResult } from '@/plugin'

import { loadUndreamedFragments } from './dreaming'
import type { DreamingBackoff } from './dreaming-backoff'

const HOUR_MS = 60 * 60 * 1000
const STALLED_AFTER_MS = 24 * HOUR_MS

// Judged by how long fragments have waited, not by the failure streak, so it
// holds across restarts and catches a stall whatever its cause.
export async function runDreamingDoctor(
  agentDir: string,
  { schedule, backoff, now = Date.now() }: { schedule: string; backoff: DreamingBackoff; now?: number },
): Promise<PluginCheckResult> {
  const waiting = await loadUndreamedFragments(agentDir)
  if (waiting.length === 0) return { status: 'ok', message: 'no eligible fragments waiting for dreaming' }
  const oldest = Math.min(...waiting.map((fragment) => Date.parse(fragment.ts)))
  // A schedule sparser than daily is only late once a fire has passed too.
  const firstFire = CronExpressionParser.parse(schedule, { currentDate: new Date(oldest) })
    .next()
    .getTime()
  const lateAt = Math.max(oldest + STALLED_AFTER_MS, firstFire)
  if (now < lateAt) return { status: 'ok', message: `${waiting.length} fragment(s) waiting for the next dreaming run` }

  const status = backoff.status()
  return {
    status: 'warning',
    message: `dreaming is stalled: ${waiting.length} fragment(s) waiting, the oldest for ${Math.floor((now - oldest) / HOUR_MS)} hours`,
    details:
      status === undefined
        ? []
        : [
            `last error: ${status.error}`,
            ...(status.waitMs > 0
              ? [
                  `paused after ${status.failures} failed runs; the first scheduled fire after ${Math.ceil(status.waitMs / 60_000)} minutes retries`,
                ]
              : []),
          ],
    fix: {
      description:
        'Read the [dreaming] lines in `typeclaw logs`. If the model is rejected, change models.deep and run `typeclaw reload`; after a billing or credential fix, run `typeclaw restart` so the next scheduled fire retries.',
    },
  }
}
