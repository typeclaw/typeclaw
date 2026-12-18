import { join } from 'node:path'

import { z } from 'zod'

import { isMissingFileError, readPrivateFile, writePrivateFile } from '@/shared/private-file'

// Per-job record of recent prompt-job runs, read by the self-revision signals
// (src/cron/self-revise.ts) and the `cronSelfRevision` guard. It lives in a
// runtime-private directory (src/sandbox/runtime-private.ts) because a run
// must not be able to fake its own stats or reset its revision limit.
export const CRON_RUN_STATS_RELATIVE_DIR = '.typeclaw/cron-runs'
export const CRON_RUN_WINDOW = 20
// Once a job's completion check has stayed idle for a full window, it is sent
// on one run in this many until it acts again.
export const COMPLETION_CHECK_SAMPLE_EVERY = 5

const runSchema = z.object({
  at: z.number(),
  tokens: z.number(),
  calls: z.number(),
  noop: z.boolean(),
  // Fingerprint of the prompt and check the run executed (`bodyFingerprint`),
  // so runs before and since a revision can be told apart.
  prompt: z.string(),
  // What the end-of-run completion check did: made a tool call (`acted`), made
  // none (`idle`), or was left out by sampling (`skipped`). Absent when the
  // check did not run for another reason, which keeps the job fully checked.
  check: z.enum(['acted', 'idle', 'skipped']).optional(),
})

const jobSchema = z.object({
  runs: z.array(runSchema),
  lastSelfRevisionAt: z.number().optional(),
  // Fingerprint of the prompt and check the in-flight run launched with. The
  // guard compares it with cron.json so a run gets one revision, even across
  // several writes in one turn. Cleared when the run is recorded.
  activePrompt: z.string().optional(),
  // Check fires in a row that found nothing to do since the last model run.
  quietFires: z.number().optional(),
  // The last maintenance turn (src/cron/self-revise.ts): when it ran, the body
  // fingerprint it leaves behind, what it changed, and how many turns in a row
  // on that body changed nothing (the back-off counter).
  maintenance: z
    .object({
      at: z.number(),
      body: z.string(),
      outcome: z.enum([
        'check-installed',
        'check-updated',
        'check-removed',
        'prompt-only',
        'unchanged',
        'not-activated',
        'failed',
      ]),
      streak: z.number(),
      reason: z.string().optional(),
    })
    .optional(),
  // A check a run installed or replaced (`checkIdentity`), and how many of its
  // quiet fires audits have verified as really empty. Cleared once trusted.
  probation: z.object({ check: z.string(), verified: z.number() }).optional(),
  // A check an audit caught missing work. Every quiet fire stays audited, and
  // the next allowed maintenance turn repairs it, until the check changes.
  checkMissed: z.object({ check: z.string(), at: z.number() }).optional(),
  // The check a run of this job last installed or replaced. Only such a check
  // gets failure recovery: one an operator wrote stays the operator's to fix.
  ownCheck: z.string().optional(),
  // Failed fires in a row of one check (any 0 or 10 exit clears it), and when
  // the last recovery run for it started.
  checkFailures: z.object({ check: z.string(), streak: z.number(), recoveredAt: z.number().optional() }).optional(),
})

const fileSchema = z.object({ version: z.literal(1), jobs: z.record(z.string(), jobSchema) })

export type CronRunEntry = z.infer<typeof runSchema>
export type CronJobRunStats = z.infer<typeof jobSchema>
type StatsFile = z.infer<typeof fileSchema>

export type CronRunStatsStore = {
  get: (jobId: string) => Promise<CronJobRunStats>
  // Marks the run's launched prompt. Skipped when the record exists but cannot
  // be read, so the guard refuses revisions instead of trusting a blank record.
  begin: (jobId: string, body: JobBody, now: number) => Promise<void>
  // `quietFires` sets the quiet run to carry past this run, so a failed audit is retried.
  record: (
    jobId: string,
    run: CronRunEntry,
    options?: {
      selfRevisedAt?: number
      quietFires?: number
      maintenance?: CronJobRunStats['maintenance']
      // `null` clears the field; undefined keeps it.
      probation?: CronJobRunStats['probation'] | null
      checkMissed?: CronJobRunStats['checkMissed'] | null
      ownCheck?: string | null
      checkFailures?: CronJobRunStats['checkFailures'] | null
    },
  ) => Promise<void>
  // Counts a fire whose check found nothing; resolves to the run of such fires,
  // or undefined when the record could not be read.
  recordQuiet: (jobId: string) => Promise<number | undefined>
  // Counts a failed fire of `check`; resolves to the updated record, or
  // undefined when it could not be read or saved.
  recordCheckFailure: (jobId: string, check: string) => Promise<CronJobRunStats | undefined>
  // Marks a recovery run of `check` as started, before its session runs, so
  // the daily bound holds across a restart. False when it could not be saved.
  admitRecovery: (jobId: string, check: string, at: number) => Promise<boolean>
}

// A passing fire ends a failure streak but keeps the same check's last
// recovery time, so the daily recovery bound outlives the streak.
export function passedCheck(failures: CronJobRunStats['checkFailures']): CronJobRunStats['checkFailures'] {
  if (failures?.recoveredAt === undefined) return undefined
  return { check: failures.check, streak: 0, recoveredAt: failures.recoveredAt }
}

export type JobBody = { prompt: string; check?: readonly string[] | undefined }

export function cronRunStatsPath(agentDir: string): string {
  return join(agentDir, CRON_RUN_STATS_RELATIVE_DIR, 'stats.json')
}

// The completion check exists to catch fixable give-ups, and on most runs of a
// frequent job it changes nothing. A job whose check stayed idle over a full
// window of runs moves to sampled checking; one acting run, or a run whose
// check outcome is unknown, restores checking on every run.
export function completionCheckSampled(runs: readonly CronRunEntry[]): boolean {
  const window = runs.slice(-CRON_RUN_WINDOW)
  return window.length >= CRON_RUN_WINDOW && window.every((run) => run.check === 'idle' || run.check === 'skipped')
}

export function shouldSendCompletionCheck(runs: readonly CronRunEntry[]): boolean {
  if (!completionCheckSampled(runs)) return true
  return runs.slice(-(COMPLETION_CHECK_SAMPLE_EVERY - 1)).every((run) => run.check === 'skipped')
}

export function promptFingerprint(prompt: string): string {
  return Bun.hash(prompt).toString(36)
}

// What a run executes. A job without a check keeps its prompt-only
// fingerprint, so its recorded history still matches.
export function bodyFingerprint({ prompt, check }: JobBody): string {
  if (check === undefined) return promptFingerprint(prompt)
  return Bun.hash(`${prompt}\u0000${JSON.stringify(check)}`).toString(36)
}

// An unreadable record reads as empty here: the stats only decide whether a run
// sees a short notice, so a corrupt file must never fail a run.
export async function readCronJobRunStats(agentDir: string, jobId: string): Promise<CronJobRunStats> {
  return (await readStatsFile(agentDir))?.jobs[jobId] ?? { runs: [] }
}

export function createCronRunStatsStore(
  agentDir: string,
  logger: { warn: (message: string) => void },
): CronRunStatsStore {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    get: (jobId) => readCronJobRunStats(agentDir, jobId),
    begin: async (jobId, body, now) => {
      await update(
        jobId,
        (prior) => {
          const current = bodyFingerprint(body)
          // The previous run never recorded its end (the runtime stopped) and the
          // prompt it launched with has since changed: count that as its revision.
          const unrecorded = prior.activePrompt !== undefined && prior.activePrompt !== current
          return { ...prior, activePrompt: current, ...(unrecorded ? { lastSelfRevisionAt: now } : {}) }
        },
        { requireReadable: true },
      )
    },
    recordQuiet: async (jobId) => {
      // An unreadable record is left for the next recorded run to replace, so a
      // quiet fire never blanks the revision limits the guard reads.
      let quietFires: number | undefined
      const saved = await update(
        jobId,
        ({ checkFailures, ...prior }) => {
          quietFires = (prior.quietFires ?? 0) + 1
          const kept = passedCheck(checkFailures)
          return { ...prior, quietFires, ...(kept !== undefined ? { checkFailures: kept } : {}) }
        },
        { requireReadable: true },
      )
      // A count that did not persist would repeat below the audit threshold.
      return saved ? quietFires : undefined
    },
    recordCheckFailure: async (jobId, check) => {
      let next: CronJobRunStats | undefined
      const saved = await update(
        jobId,
        (prior) => {
          const same = prior.checkFailures?.check === check ? prior.checkFailures : undefined
          next = {
            ...prior,
            checkFailures: {
              check,
              streak: (same?.streak ?? 0) + 1,
              ...(same?.recoveredAt !== undefined ? { recoveredAt: same.recoveredAt } : {}),
            },
          }
          return next
        },
        { requireReadable: true },
      )
      return saved ? next : undefined
    },
    admitRecovery: (jobId, check, at) =>
      update(
        jobId,
        (prior) =>
          prior.checkFailures?.check === check
            ? { ...prior, checkFailures: { ...prior.checkFailures, recoveredAt: at } }
            : prior,
        { requireReadable: true },
      ),
    record: async (jobId, run, options = {}) => {
      await update(jobId, ({ activePrompt: _done, quietFires: _reset, ...prior }) => {
        const lastSelfRevisionAt = options.selfRevisedAt ?? prior.lastSelfRevisionAt
        const maintenance = options.maintenance ?? prior.maintenance
        const probation = options.probation === undefined ? prior.probation : (options.probation ?? undefined)
        const checkMissed = options.checkMissed === undefined ? prior.checkMissed : (options.checkMissed ?? undefined)
        const ownCheck = options.ownCheck === undefined ? prior.ownCheck : (options.ownCheck ?? undefined)
        const checkFailures =
          options.checkFailures === undefined ? prior.checkFailures : (options.checkFailures ?? undefined)
        return {
          runs: [...prior.runs, run].slice(-CRON_RUN_WINDOW),
          ...(lastSelfRevisionAt !== undefined ? { lastSelfRevisionAt } : {}),
          ...(options.quietFires !== undefined ? { quietFires: options.quietFires } : {}),
          ...(maintenance !== undefined ? { maintenance } : {}),
          ...(probation !== undefined ? { probation } : {}),
          ...(checkMissed !== undefined ? { checkMissed } : {}),
          ...(ownCheck !== undefined ? { ownCheck } : {}),
          ...(checkFailures !== undefined ? { checkFailures } : {}),
        }
      })
    },
  }

  function update(
    jobId: string,
    change: (prior: CronJobRunStats) => CronJobRunStats,
    { requireReadable = false } = {},
  ): Promise<boolean> {
    const task = tail.then(async () => {
      const read = await readStatsFile(agentDir)
      if (read === undefined && requireReadable) throw new Error('run record unreadable; revisions paused this run')
      const file = read ?? emptyFile()
      file.jobs[jobId] = change(file.jobs[jobId] ?? { runs: [] })
      await writePrivateFile(cronRunStatsPath(agentDir), JSON.stringify(file))
    })
    tail = task.catch(() => {})
    return task.then(
      () => true,
      (error: unknown) => {
        logger.warn(`[cron] ${jobId}: could not record run stats: ${error instanceof Error ? error.message : error}`)
        return false
      },
    )
  }
}

// A missing record is empty; an unreadable or malformed one is undefined. The
// next recorded run replaces it.
async function readStatsFile(agentDir: string): Promise<StatsFile | undefined> {
  let raw: string
  try {
    raw = await readPrivateFile(cronRunStatsPath(agentDir))
  } catch (error) {
    if (isMissingFileError(error)) return emptyFile()
    console.warn(`[cron] run stats unreadable: ${String(error)}`)
    return undefined
  }
  try {
    const parsed = fileSchema.safeParse(JSON.parse(raw))
    if (parsed.success) return parsed.data
  } catch {
    // Malformed JSON is treated like a schema mismatch.
  }
  return undefined
}

function emptyFile(): StatsFile {
  return { version: 1, jobs: {} }
}
