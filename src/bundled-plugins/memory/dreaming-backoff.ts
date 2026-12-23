const HOUR_MS = 60 * 60 * 1000
const MAX_WAIT_MS = 6 * HOUR_MS
// Cron fires land a few milliseconds to a few seconds after their tick, so a
// wait measured to the exact millisecond could miss the fire it is meant for.
const FIRE_SLACK_MS = 60_000
const REPORT_AFTER_FAILURES = 3

export type DreamingBackoffStatus = { failures: number; waitMs: number; error: string }

export type DreamingBackoff = {
  // Undefined when the last run finished or the dreaming models changed since.
  status: () => DreamingBackoffStatus | undefined
  // Runs one attempt. It counts as failed unless runFinished is called before
  // it ends, so no way of ending early can skip the count.
  attempt: (run: () => Promise<void>) => Promise<void>
  runFinished: () => void
}

// A run that does not finish leaves its fragments undreamed, so every cron fire
// would repeat it, model calls included, for as long as the cause lasts. The
// first retry is the next fire, then the wait grows to 1, 2, 4 and at most 6
// hours. The streak lives in memory: a restart is one of the ways an operator
// fixes the cause, and it costs only a few extra tries.
export function createDreamingBackoff({
  models,
  now = Date.now,
  onStreak = () => {},
}: {
  models: () => string
  now?: () => number
  // Called once per streak, when it is long enough to tell the operator.
  onStreak?: (status: DreamingBackoffStatus) => void
}): DreamingBackoff {
  let streak: { failures: number; startedAt: number; models: string; error: string } | undefined
  let finished = false

  function status(): DreamingBackoffStatus | undefined {
    if (streak !== undefined && streak.models !== models()) streak = undefined
    if (streak === undefined) return undefined
    const waitMs = Math.max(0, streak.startedAt + waitAfter(streak.failures) - now())
    return { failures: streak.failures, waitMs, error: streak.error }
  }

  return {
    status,
    async attempt(run) {
      const failures = (status()?.failures ?? 0) + 1
      const startedAt = now()
      const attempted = models()
      let error = 'the run ended early; see the [dreaming] log lines before this one'
      finished = false
      try {
        await run()
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
        throw err
      } finally {
        if (!finished) {
          streak = { failures, startedAt, models: attempted, error }
          const failing = status()
          if (failing?.failures === REPORT_AFTER_FAILURES) onStreak(failing)
        }
      }
    },
    runFinished() {
      finished = true
      streak = undefined
    },
  }
}

function waitAfter(failures: number): number {
  if (failures < 2) return 0
  return Math.min(HOUR_MS * 2 ** (failures - 2), MAX_WAIT_MS) - FIRE_SLACK_MS
}
