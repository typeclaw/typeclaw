import { join } from 'node:path'

import { raceWithAbortSignal } from '@earendil-works/pi-ai/utils/abort'

import type { AgentSession } from '@/agent'
import { applyTurnThinkingLevel } from '@/agent/attention-escalation'
import { promptWithFallback, resolveFallbackChain } from '@/agent/model-fallback'
import { promptWithSameRefRetryOnly } from '@/agent/retry-same-ref'
import type { SessionOrigin } from '@/agent/session-origin'
import {
  beginSubagentDrainWatch,
  DRAIN_MAX_CHILD_WAIT_MS,
  runSubagentDrain,
  type SubagentBackgroundDrain,
  type SubagentDrainWatch,
} from '@/agent/subagent-drain'
import { getConfig } from '@/config'
import { readConfigBaseline } from '@/config/config-commits'
import type { ModelRef } from '@/config/providers'
import { readOomEvents, toolOomNote } from '@/container/oom-events'
import { withToolOomPriorityArgv } from '@/container/tool-oom-priority'
import type { HookBus } from '@/plugin'
import type { Stream, Unsubscribe } from '@/stream'

import {
  AUDIT_VERDICT_NOTE,
  type AuditVerdict,
  auditVerdict,
  CHECK_AUDIT_EVERY,
  CHECK_FAILURE_RECOVERY_AFTER,
  CHECK_PROBATION_AUDITS,
  CHECK_RECOVERY_INTERVAL_MS,
  CHECK_TIMEOUT_MS,
  type CheckAuditCause,
  checkIdentity,
  type CronCheckRunner,
  gateFromCheck,
  renderCheckAudit,
  renderCheckFailure,
  renderCheckRepair,
} from './check'
import {
  COMPLETION_CHECK_SAMPLE_EVERY,
  completionCheckSampled,
  CRON_RUN_WINDOW,
  type CronJobRunStats,
  type CronRunEntry,
  type CronRunStatsStore,
  bodyFingerprint,
  passedCheck,
  shouldSendCompletionCheck,
} from './run-stats'
import { type CronJob, type ExecJob, type HandlerJob, parseCronJson, type PromptJob } from './schema'
import {
  createCronRunMeter,
  evaluateSelfReviseSignals,
  MAINTENANCE_TIMEOUT_MS,
  maintenanceDue,
  maintenanceOutcome,
  maintenanceReason,
  renderMaintenancePrompt,
  revisionAllowed,
  type RunActivity,
  runEntry,
} from './self-revise'

export type CronHandlerInvoker = (job: HandlerJob) => Promise<void>

// Extra environment for one exec fire, released after the process exits
// (e.g. a TypeVault grant revoked once the job is done).
export type CronExecEnvLease = { env: Record<string, string>; release: () => Promise<void> }
export type CronExecEnvProvider = (
  origin: Extract<SessionOrigin, { kind: 'cron' }>,
  fireId: string,
) => Promise<CronExecEnvLease | undefined>

// `hooks`, `sessionId`, `agentDir`, and `getTranscriptPath` are optional so
// test fakes can stay one-liners. When present, the consumer fires
// `session.turn.start`/`session.turn.end` around `prompt()`, then
// `session.idle` after, then `session.end` on dispose — mirroring the
// lifecycle signals the TUI server emits in `src/server/index.ts`. Without
// this the bundled memory plugin's debounced `memory-logger` never spawns for
// cron prompt jobs (it only wakes on `session.idle`), and the bundled backup
// plugin's turn counter would miss cron-driven activity.
export type CronSession = {
  prompt: (text: string) => Promise<void>
  dispose?: () => void
  hooks?: HookBus
  sessionId?: string
  agentDir?: string
  getTranscriptPath?: () => string | undefined
  origin?: SessionOrigin
  // Underlying agent session, exposed so the consumer can subscribe to
  // `message_end` events and surface soft provider errors (billing, rate
  // limit, network — pi-coding-agent encodes these in the assistant message
  // instead of throwing, so the outer try/catch never sees them). Optional
  // so existing test fakes that only need `prompt` keep working.
  session?: AgentSession
  // Background subagents the cron turn spawns report back by completion
  // reminder. A cron session has no TUI or channel to receive one, so the
  // consumer drains them into the session before disposing it; without this
  // a turn that delegates its work and ends never sees the results.
  backgroundDrain?: SubagentBackgroundDrain
}

export type CronConsumerLogger = {
  info: (msg: string) => void
  warn: (msg: string) => void
  error: (msg: string) => void
}

export type CreateCronConsumerOptions = {
  stream: Stream
  cwd: string
  // The optional `refOverride` argument is consumed by the fallback loop: the
  // consumer calls this factory once per ref in the profile's chain, pinning
  // each attempt to the specified model. Factories that don't honor the
  // override silently lose fallback semantics, so production wiring threads
  // it through to `createSession({ refOverride })`.
  createSessionForCron: (job: PromptJob, refOverride?: ModelRef) => Promise<CronSession>
  // Builds the `CronHandlerContext` for the job and awaits its `handler`.
  // Wired by `src/run/index.ts` to reuse `runPromptForCommand` /
  // `runExecForCommand` from the command runner so plugin cron handlers and
  // container plugin commands share one implementation of `ctx.prompt` /
  // `ctx.exec`. Optional so unit-test fakes that never schedule handler jobs
  // stay one-liners.
  invokeHandler?: CronHandlerInvoker
  // Adds per-fire environment to exec jobs. Wired by `src/run/index.ts` to
  // the TypeVault plugin, so an exec job scheduled by a role with `vault.use`
  // gets a grant without an LLM session. Optional for test fakes.
  execEnv?: CronExecEnvProvider
  // Runs a prompt job's `check` in the bash sandbox. Wired by `src/run/index.ts`
  // to the watch probe runner. Optional for test fakes; a job with a check
  // fails its fire when none is wired.
  runCheck?: CronCheckRunner
  // Bounds a whole check attempt, tool hooks included, so a stalled check
  // cannot hold its job in flight. Defaults to CHECK_TIMEOUT_MS.
  checkTimeoutMs?: number
  // Authoritative count gate. The consumer — not the scheduler — owns
  // accepted-fire accounting: it re-checks the durable count and increments
  // only for runs that pass coalescing, so a coalesced skip never consumes a
  // count. Optional so test fakes that don't exercise counts stay one-liners.
  countStore?: ConsumerCountStore
  // Run history behind the maintenance turn (src/cron/self-revise.ts).
  // Optional so test fakes that don't exercise it stay one-liners.
  selfRevise?: CronSelfReviseDeps
  // The job as the scheduler currently runs it, so a maintenance edit that was
  // never reloaded is not counted as taking effect. Optional for test fakes,
  // which then treat cron.json as live.
  liveJob?: (id: string) => CronJob | undefined
  now?: () => number
  intervalNow?: () => number
  logger?: CronConsumerLogger
}

export type ConsumerCountStore = {
  get: (id: string, job: CronJob) => number
  // Resolves true if the fire was accepted/counted, false if the job is no
  // longer live (so the consumer skips dispatching stale config).
  increment: (id: string, job: CronJob, at: number) => Promise<boolean>
}

export type CronSelfReviseDeps = {
  store: CronRunStatsStore
  agentTokensSince: (since: number) => Promise<number>
  // Whether the job's role can see workspace/; the notice names public/ otherwise.
  seesWorkspace: (job: PromptJob) => boolean
}

export type CronConsumer = {
  start: () => void
  stop: () => void
  inFlightCount: () => number
}

const consoleLogger: CronConsumerLogger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
}

export function createCronConsumer({
  stream,
  cwd,
  createSessionForCron,
  invokeHandler,
  execEnv,
  runCheck,
  checkTimeoutMs = CHECK_TIMEOUT_MS,
  countStore,
  selfRevise,
  liveJob,
  now = Date.now,
  intervalNow = () => performance.now(),
  logger = consoleLogger,
}: CreateCronConsumerOptions): CronConsumer {
  const inFlight = new Map<string, { fireId: string; activeSince: number }>()
  let unsubscribe: Unsubscribe | null = null

  return {
    start() {
      if (unsubscribe !== null) return
      unsubscribe = stream.subscribe({ target: { kind: 'cron' } }, async (msg) => {
        const job = msg.payload as CronJob
        if (!isCronJob(job)) {
          logger.warn(`[cron-consumer] received message ${msg.id} with invalid payload, ignoring`)
          return
        }
        const blockingFire = inFlight.get(job.id)
        if (blockingFire !== undefined) {
          logger.warn(
            `[cron] ${job.id}: previous run still in progress, skipping blocking_fire_id=${blockingFire.fireId} active_for_ms=${elapsedMs(blockingFire.activeSince, intervalNow())}`,
          )
          return
        }
        // Reserve before the count gate so two close occurrences can't both
        // pass the `firedCount < count` check before either increment lands.
        const fireId = msg.id
        inFlight.set(job.id, { fireId, activeSince: intervalNow() })
        let runStartedAt: number | undefined
        // A subagent job is only handed over here; its failures are logged on `[subagent]` lines.
        let outcome: 'success' | 'failed' | 'dispatched' = 'success'
        try {
          if (job.count !== undefined && countStore !== undefined) {
            if (countStore.get(job.id, job) >= job.count) {
              logger.info(`[cron] ${job.id}: count boundary reached, skipping`)
              return
            }
            // Durably record the accepted fire BEFORE dispatch. A crash here
            // consumes the count without running (at-most-count), which is the
            // correct tradeoff for a reminder versus over-firing on restart.
            // A false result means a reload removed/replaced the job while the
            // write was queued — skip dispatch so we never run stale config.
            const accepted = await countStore.increment(job.id, job, now())
            if (!accepted) {
              logger.info(`[cron] ${job.id}: job no longer live, skipping dispatch`)
              return
            }
          }
          runStartedAt = intervalNow()
          logger.info(`[cron] ${job.id}: run started fire_id=${fireId}`)
          if (job.kind === 'prompt') {
            const ok = await runPrompt(job, {
              createSessionForCron,
              stream,
              logger,
              cwd,
              selfRevise,
              liveJob,
              runCheck,
              checkTimeoutMs,
              now,
            })
            if (!ok) outcome = 'failed'
            else if (job.subagent !== undefined) outcome = 'dispatched'
          } else if (job.kind === 'exec') {
            await runExec(job, cwd, fireId, execEnv, logger)
          } else {
            if (invokeHandler === undefined) {
              throw new Error(
                `handler job dispatched but no invokeHandler wired into the consumer (likely a misconfigured test or boot path)`,
              )
            }
            await invokeHandler(job)
          }
        } catch (err) {
          outcome = 'failed'
          const message = err instanceof Error ? err.message : String(err)
          logger.error(`[cron] ${job.id} failed: ${message}`)
        } finally {
          inFlight.delete(job.id)
          if (runStartedAt !== undefined) {
            logger.info(
              `[cron] ${job.id}: run ended fire_id=${fireId} outcome=${outcome} elapsed_ms=${elapsedMs(runStartedAt, intervalNow())}`,
            )
          }
        }
      })
    },
    stop() {
      unsubscribe?.()
      unsubscribe = null
    },
    inFlightCount() {
      return inFlight.size
    },
  }
}

function elapsedMs(startedAt: number, endedAt: number): number {
  return Math.max(0, Math.round(endedAt - startedAt))
}

type RunPromptDeps = {
  createSessionForCron: (job: PromptJob, refOverride?: ModelRef) => Promise<CronSession>
  stream: Stream
  logger: CronConsumerLogger
  cwd: string
  selfRevise: CronSelfReviseDeps | undefined
  liveJob: ((id: string) => CronJob | undefined) | undefined
  runCheck: CronCheckRunner | undefined
  checkTimeoutMs: number
  now: () => number
}

async function runPrompt(
  job: PromptJob,
  { createSessionForCron, stream, logger, cwd, selfRevise, liveJob, runCheck, checkTimeoutMs, now }: RunPromptDeps,
): Promise<boolean> {
  if (job.subagent !== undefined) {
    // Propagate the cron job's role and origin into the spawned subagent.
    // Without this, every cron-triggered subagent (e.g. memory dreaming)
    // resolves to `guest` because the new-session consumer reads provenance
    // off the stream target rather than rebuilding it. Encode the parent
    // origin as JSON since StreamTarget is a flat-string shape.
    const parentOrigin: SessionOrigin = {
      kind: 'cron',
      jobId: job.id,
      jobKind: 'prompt',
      ...(job.scheduledByRole !== undefined ? { scheduledByRole: job.scheduledByRole } : {}),
    }
    stream.publish({
      target: {
        kind: 'new-session',
        subagent: job.subagent,
        ...(job.scheduledByRole !== undefined ? { spawnedByRole: job.scheduledByRole } : {}),
        spawnedByOriginJson: JSON.stringify(parentOrigin),
      },
      payload: job.payload,
    })
    return true
  }
  // Resolve the model fallback chain for the cron profile (cron jobs run
  // under the `default` profile today). Single-ref configs produce a length-1
  // chain; multi-ref configs (e.g. `"default": ["openai/...", "fireworks/..."]`)
  // drive the retry-on-failure loop inside `runPromptOnce`.
  // Plugin-registered prompt jobs never went through the cron.json schema, so
  // only an explicit `true` opts in. A counted job cannot revise itself (its
  // count is keyed to the prompt), so it gets no notice.
  const mayRevise = job.selfRevise === true && job.count === undefined
  let checkContext: string | undefined
  // Set while auditing: the quiet count to keep if the audit run fails, so the
  // next quiet fire audits again (an unreadable record restarts just below due).
  let auditDue: number | undefined
  let audit: CheckAuditCause | undefined
  // A run started because the check it installed keeps failing.
  let recovery = false
  let woke = false
  if (job.check !== undefined) {
    const gate = await gateJob(job, runCheck, checkTimeoutMs)
    if (gate.kind === 'quiet') {
      const quietFires = selfRevise === undefined ? 0 : await selfRevise.store.recordQuiet(job.id)
      const held = selfRevise === undefined ? undefined : heldForAudit(await selfRevise.store.get(job.id), job.check)
      if (held === undefined && quietFires !== undefined && quietFires < CHECK_AUDIT_EVERY) {
        logger.info(`[cron] ${job.id}: check found nothing to do; no session this fire`)
        return true
      }
      logger.info(
        held === 'probation'
          ? `[cron] ${job.id}: check quiet while on probation; running the prompt to audit it`
          : held === 'missed'
            ? `[cron] ${job.id}: check quiet after an audit caught it missing work; running the prompt to audit it`
            : quietFires === undefined
              ? `[cron] ${job.id}: check quiet but the run record could not be read or saved; running the prompt once to audit it`
              : `[cron] ${job.id}: check quiet for ${quietFires} fires in a row; running the prompt once to audit it`,
      )
      audit = held ?? 'quiet'
      checkContext = renderCheckAudit(quietFires, audit)
      auditDue = quietFires ?? CHECK_AUDIT_EVERY - 1
    } else if (gate.kind === 'failed') {
      const failing =
        selfRevise === undefined || !mayRevise
          ? undefined
          : await selfRevise.store.recordCheckFailure(job.id, checkIdentity(job.check))
      // Admitted before the session runs, so a restart mid-run still counts it.
      const admitted =
        failing !== undefined &&
        selfRevise !== undefined &&
        recoveryDue(failing, job.check, now()) &&
        (await selfRevise.store.admitRecovery(job.id, checkIdentity(job.check), now()))
      if (!admitted) {
        logger.error(`[cron] ${job.id}: check failed, so the prompt did not run: ${gate.reason}`)
        return false
      }
      const streak = failing?.checkFailures?.streak ?? CHECK_FAILURE_RECOVERY_AFTER
      logger.warn(
        `[cron] ${job.id}: check failed on ${streak} fires in a row; running the prompt once to recover: ${gate.reason}`,
      )
      checkContext = renderCheckFailure(streak, gate.reason)
      recovery = true
    } else {
      checkContext = gate.context
      woke = true
    }
  }
  const createSession = (ref: ModelRef) => createSessionForCron(job, ref)

  if (selfRevise === undefined) {
    return runUnattendedPrompt(job, createSession, logger, undefined, checkContext ? { context: checkContext } : {})
  }

  const startedAt = now()
  const stats = await selfRevise.store.get(job.id)
  // A prompt or check edit is a new workload, so only runs of the current body count.
  const promptRuns = stats.runs.filter((run) => run.prompt === bodyFingerprint(job))
  let maintenancePrompt: string | undefined
  // An audit only recovers missed work, so it gets no waste maintenance; a
  // check it caught missing work gets a repair turn instead (see `begin`).
  if (mayRevise && audit === undefined) {
    try {
      const signals = await evaluateSelfReviseSignals({
        stats: { ...stats, runs: promptRuns },
        now: startedAt,
        agentTokensSince: selfRevise.agentTokensSince,
      })
      if (maintenanceDue(signals, stats, job, startedAt)) {
        maintenancePrompt = renderMaintenancePrompt(job.id, signals, stats, job, selfRevise.seesWorkspace(job))
      }
    } catch (e) {
      logger.warn(`[cron] ${job.id}: could not evaluate run stats: ${describe(e)}`)
    }
  }
  const meter = createCronRunMeter()
  if (mayRevise) await selfRevise.store.begin(job.id, job, startedAt)
  // What cron.json held at launch. It differs from the running job when an
  // earlier edit was never reloaded: the guard then treats that edit as this
  // run's revision, so no turn could change anything, and the edit is not this
  // run's to be credited with. Only a reload clears it.
  const launched = mayRevise ? await readOwnJob(cwd, job.id) : 'unreadable'
  const launchedBody = launched === 'unreadable' || launched === undefined ? job : launched
  const pending = bodyFingerprint(launchedBody) !== bodyFingerprint(job)
  if (pending) {
    logger.warn(
      `[cron] ${job.id}: cron.json has an edit to this job the scheduler has not loaded; reload cron to apply it`,
    )
  }
  const sendCheck = shouldSendCompletionCheck(promptRuns)
  let check: CronRunEntry['check']
  // The job's own usage, frozen before the maintenance turn so the turn never
  // feeds the waste signals it answers.
  let workload: RunActivity | undefined
  let maintenance: { ok: boolean; reply: string } | undefined
  // The job's replies, for an audit's verdict token.
  const replies: string[] = []
  let verdict: AuditVerdict | undefined
  const repairPending =
    job.check !== undefined && stats.checkMissed !== undefined && stats.checkMissed.check === checkIdentity(job.check)
  const mayMaintain =
    mayRevise &&
    (maintenancePrompt !== undefined || recovery || (job.check !== undefined && revisionAllowed(stats, startedAt)))
  const ok = await runUnattendedPrompt(job, createSession, logger, undefined, {
    ...(checkContext !== undefined ? { context: checkContext } : {}),
    observeSession: (session) => {
      // Attempts run one after another; only the last, successful one's replies count.
      replies.length = 0
      const stopMeter = meter.observe(session)
      const stopReplies = session.subscribe((event) => {
        if (event.type === 'message_end' && event.message.role === 'assistant')
          replies.push(assistantText(event.message))
      })
      return () => {
        stopMeter()
        stopReplies()
      }
    },
    completionCheck: sendCheck ? (acted) => (check = acted ? 'acted' : 'idle') : false,
    ...(audit !== undefined ? { completionCheckNote: AUDIT_VERDICT_NOTE } : {}),
    ...(mayMaintain && !pending
      ? {
          maintenance: {
            begin: async () => {
              workload = meter.result()
              if (audit !== undefined) verdict = auditVerdict(replies)
              // A job turn that already revised its body used this run's revision.
              const onDisk = await readOwnJob(cwd, job.id)
              if (onDisk === 'unreadable' || onDisk === undefined || bodyFingerprint(onDisk) !== bodyFingerprint(job)) {
                return undefined
              }
              // A check that fails or hides work outranks waste, and skips its signals and back-off.
              if (recovery && revisionAllowed(stats, startedAt))
                return renderCheckRepair(job.id, selfRevise.seesWorkspace(job), 'failing')
              if ((repairPending || verdict === 'missed') && revisionAllowed(stats, startedAt)) {
                return renderCheckRepair(job.id, selfRevise.seesWorkspace(job))
              }
              return maintenancePrompt
            },
            end: (result) => {
              maintenance = result
            },
          },
        }
      : {}),
  })
  // Only a run that reached the check counts as sampled out; a failed run
  // leaves the outcome unknown.
  if (!sendCheck && ok) check = 'skipped'
  const onDisk = mayRevise ? await readOwnJob(cwd, job.id) : 'unreadable'
  const revised =
    onDisk !== 'unreadable' && onDisk !== undefined && bodyFingerprint(onDisk) !== bodyFingerprint(launchedBody)
  if (revised) logger.info(`[cron] ${job.id}: run revised its own prompt or check in cron.json`)
  let maintenanceRecord: CronJobRunStats['maintenance']
  if (maintenance !== undefined) {
    const after = onDisk === 'unreadable' ? job : onDisk
    const running = after === undefined ? undefined : liveJob?.(job.id)
    const live =
      liveJob === undefined ||
      after === undefined ||
      (running?.kind === 'prompt' && bodyFingerprint(running) === bodyFingerprint(after))
    const outcome = maintenanceOutcome(job, after, { ok: maintenance.ok, live })
    const changed = outcome !== 'unchanged' && outcome !== 'failed' && outcome !== 'not-activated'
    const prior = stats.maintenance
    const reason = changed ? undefined : maintenanceReason(maintenance.reply)
    maintenanceRecord = {
      at: now(),
      body: changed && after !== undefined ? bodyFingerprint(after) : bodyFingerprint(job),
      outcome,
      streak: changed ? 0 : (prior?.body === bodyFingerprint(job) ? prior.streak : 0) + 1,
      ...(reason !== undefined ? { reason } : {}),
    }
    logger.info(`[cron] ${job.id}: maintenance turn ${outcome}${reason !== undefined ? `: ${reason}` : ''}`)
  }
  let probation: CronJobRunStats['probation'] | null | undefined
  let checkMissed: CronJobRunStats['checkMissed'] | null | undefined
  if (audit !== undefined && ok && job.check !== undefined) {
    verdict ??= auditVerdict(replies)
    logger.info(`[cron] ${job.id}: audit verdict ${verdict}`)
    const id = checkIdentity(job.check)
    if (verdict === 'missed') {
      checkMissed = { check: id, at: now() }
    } else if (verdict === 'empty' && audit === 'probation') {
      const verified = (stats.probation?.verified ?? 0) + 1
      probation = verified >= CHECK_PROBATION_AUDITS ? null : { check: id, verified }
      if (probation === null) logger.info(`[cron] ${job.id}: check passed probation`)
    }
  }
  let checkFailures: CronJobRunStats['checkFailures'] | null | undefined
  if (woke) checkFailures = passedCheck(stats.checkFailures) ?? null
  let ownCheck: string | null | undefined
  // A run that installs or replaces its check starts that check on probation.
  if (revised) {
    const next = onDisk.check === undefined ? undefined : checkIdentity(onDisk.check)
    if (next !== (job.check === undefined ? undefined : checkIdentity(job.check))) {
      // The old check's hold stays: it is keyed to that check, so it keeps
      // auditing the old check until a reload puts the replacement live.
      probation = next === undefined ? null : { check: next, verified: 0 }
      ownCheck = next ?? null
    }
  }
  const entry: CronRunEntry = { ...runEntry(job, startedAt, workload ?? meter.result()), ...(check ? { check } : {}) }
  const wasSampled = completionCheckSampled(promptRuns)
  const isSampled = completionCheckSampled([...promptRuns, entry])
  if (isSampled !== wasSampled) {
    logger.info(
      isSampled
        ? `[cron] ${job.id}: completion check idle for ${CRON_RUN_WINDOW} runs; sending it on 1 run in ${COMPLETION_CHECK_SAMPLE_EVERY}`
        : `[cron] ${job.id}: completion check back on every run`,
    )
  }
  await selfRevise.store.record(job.id, entry, {
    ...(revised ? { selfRevisedAt: now() } : {}),
    ...(auditDue !== undefined && !ok ? { quietFires: auditDue } : {}),
    ...(maintenanceRecord !== undefined ? { maintenance: maintenanceRecord } : {}),
    ...(probation !== undefined ? { probation } : {}),
    ...(checkMissed !== undefined ? { checkMissed } : {}),
    ...(ownCheck !== undefined ? { ownCheck } : {}),
    ...(checkFailures !== undefined ? { checkFailures } : {}),
  })
  return ok
}

// Recovery is only for a check this job's own run installed, after enough
// failures in a row, and at most once a day per check.
function recoveryDue(stats: CronJobRunStats, check: readonly string[], now: number): boolean {
  const id = checkIdentity(check)
  const failures = stats.checkFailures
  if (stats.ownCheck !== id || failures?.check !== id || failures.streak < CHECK_FAILURE_RECOVERY_AFTER) return false
  return failures.recoveredAt === undefined || now - failures.recoveredAt >= CHECK_RECOVERY_INTERVAL_MS
}

// A quiet fire of a check still on probation, or one an audit caught missing
// work, runs the prompt as an audit. Both are keyed to the check itself, so a
// changed check, however it changed, is never held for the old one's record.
function heldForAudit(stats: CronJobRunStats, check: readonly string[]): CheckAuditCause | undefined {
  const id = checkIdentity(check)
  if (stats.checkMissed?.check === id) return 'missed'
  if (stats.probation?.check === id) return 'probation'
  return undefined
}

async function gateJob(job: PromptJob, runCheck: CronCheckRunner | undefined, timeoutMs: number) {
  if (runCheck === undefined) return { kind: 'failed', reason: 'no check runner is wired' } as const
  // The consumer owns the slot; a tool hook need not cooperate with abort.
  const timeout = new AbortController()
  const timer = setTimeout(
    () => timeout.abort(new Error(`check timed out after ${Math.round(timeoutMs / 1000)} seconds`)),
    timeoutMs,
  )
  try {
    return gateFromCheck(await raceWithAbortSignal(runCheck(job, timeout.signal), timeout.signal))
  } catch (e) {
    return { kind: 'failed', reason: describe(e) } as const
  } finally {
    clearTimeout(timer)
  }
}

// The job's prompt entry as cron.json holds it now: undefined when it is gone
// or no longer a prompt job. A prompt or check that differs after the run is
// counted as the run's own revision. An operator edit landing during the run
// counts the same, which only delays the job's next revision.
async function readOwnJob(cwd: string, jobId: string): Promise<PromptJob | undefined | 'unreadable'> {
  try {
    const parsed = parseCronJson(await readConfigBaseline(join(cwd, 'cron.json')))
    if (!parsed.ok) return 'unreadable'
    const current = parsed.file.jobs.find((candidate) => candidate.id === jobId)
    return current?.kind === 'prompt' ? current : undefined
  } catch {
    return 'unreadable'
  }
}

export async function runUnattendedPrompt(
  job: Pick<PromptJob, 'id' | 'prompt'>,
  createSession: (ref: ModelRef) => Promise<CronSession>,
  logger: CronConsumerLogger,
  signal?: AbortSignal,
  options: {
    // Per-turn context appended to the job prompt after retrieved memory.
    context?: string
    // Watches each attempt's session for its lifetime.
    observeSession?: (session: AgentSession) => () => void
    // `false` leaves the completion check out of this run; a callback hears
    // whether the check turn, when it ran, made any tool call.
    completionCheck?: false | ((acted: boolean) => void)
    // Appended to the completion check prompt for this run.
    completionCheckNote?: string
    // A turn sent after the job's work and completion check on a successful
    // run. `begin` runs first and returns the turn's text, or undefined to skip
    // it; `end` hears whether the turn finished and its final reply. Its
    // failure never fails the run.
    maintenance?: {
      begin: () => Promise<string | undefined>
      end: (result: { ok: boolean; reply: string }) => void
    }
  } = {},
): Promise<boolean> {
  const refs = resolveFallbackChain(getConfig().models, undefined)
  // Per-attempt lifecycle: every session we create gets full
  // turn-start → turn-end → session-end → dispose bracketing, regardless of
  // whether the helper chose it as the final session or disposed it as a
  // failed earlier attempt. Without per-attempt session.end, plugin state
  // keyed by sessionId (security plugin's remote-taint map, memory plugin's
  // debounce timer) would orphan for every failed attempt. We track the
  // last session separately so we can fire session.idle exactly once on
  // success (matching pre-fallback cron behavior — see the pre-fallback
  // try/finally structure: idle inside the prompt try-block, end in the
  // outer finally).
  let lastSession: CronSession | null = null
  let lastDrainWatch: SubagentDrainWatch | undefined
  const result = await promptWithFallback({
    refs,
    text: job.prompt,
    createSessionForRef: async (ref) => {
      signal?.throwIfAborted()
      const created = await createSession(ref)
      if (signal?.aborted) {
        created.dispose?.()
        signal.throwIfAborted()
      }
      lastSession = created
      // Started before the prompt so a child that completes mid-turn is latched.
      const drainWatch =
        created.backgroundDrain !== undefined ? beginSubagentDrainWatch(created.backgroundDrain) : undefined
      lastDrainWatch = drainWatch
      const stopObserving = created.session !== undefined ? options.observeSession?.(created.session) : undefined
      const cancel = () => {
        drainWatch?.stop()
        void created.session?.abort().catch((e) => logger.warn(`[cron] ${job.id}: abort failed: ${describe(e)}`))
      }
      signal?.addEventListener('abort', cancel, { once: true })
      const turnEvent =
        created.hooks && created.sessionId !== undefined && created.agentDir !== undefined
          ? {
              sessionId: created.sessionId,
              agentDir: created.agentDir,
              ...(created.origin !== undefined ? { origin: created.origin } : {}),
            }
          : undefined
      // Per-turn memory injection for vector agents: the turn-start hook writes
      // the rendered memory block into `retrievalContext.results`, which we
      // append to the prompt text below (vector agents have no system-prompt
      // `# Memory` section). Empty for non-vector agents.
      const retrievalContext = { results: '' }
      if (created.hooks && turnEvent !== undefined) {
        try {
          const setup = created.hooks.runSessionTurnStart({ ...turnEvent, userPrompt: job.prompt, retrievalContext })
          await (signal ? raceWithAbortSignal(setup, signal) : setup)
        } catch (error) {
          // Fallback doesn't own this session until the factory returns. A
          // blocked retrieval hook must not hold its resources or shutdown.
          signal?.removeEventListener('abort', cancel)
          drainWatch?.stop()
          stopObserving?.()
          created.dispose?.()
          throw error
        }
      }
      // Cron sessions are created fresh per fallback attempt, so the live getter
      // is still the creation-time default here — safe to read without a separate
      // captured field. The test-fake path omits `.session`; skip it then.
      if (created.session !== undefined) {
        applyTurnThinkingLevel(created.session, job.prompt, created.session.thinkingLevel)
      }
      // Bridge the CronSession wrapper into the AgentSession surface the
      // fallback helper expects:
      //   prompt    → CronSession.prompt (wrapper that calls AgentSession.prompt
      //               in production, or a hand-rolled test fake)
      //   subscribe → CronSession.session.subscribe when an underlying agent
      //               session is supplied, else a no-op (soft-error detection
      //               degrades to "off" in that mode; only hard throws drive
      //               fallback). Test fakes that omit `.session` lose
      //               soft-error fallback — production code always provides it.
      // .bind(created.session) is load-bearing: AgentSession.subscribe is a
      // regular method that reads `this._eventListeners`. Destructuring drops
      // the receiver.
      const sessionForHelper: AgentSession = {
        prompt: (text: string) => {
          signal?.throwIfAborted()
          const turn = created.prompt(
            [text, retrievalContext.results, options.context ?? ''].filter((part) => part.length > 0).join('\n\n'),
          )
          return signal ? raceWithAbortSignal(turn, signal) : turn
        },
        subscribe: created.session?.subscribe.bind(created.session) ?? (() => () => {}),
      } as unknown as AgentSession
      return {
        session: sessionForHelper,
        // Per-attempt teardown. Fires turn.end and session.end for every
        // session created (success or failure), then disposes the underlying
        // resources. Hooks that throw are logged but don't prevent disposal.
        dispose: async () => {
          signal?.removeEventListener('abort', cancel)
          drainWatch?.stop()
          try {
            if (created.hooks && turnEvent !== undefined) {
              try {
                const end = created.hooks.runSessionTurnEnd(turnEvent)
                await (signal ? raceWithAbortSignal(end, signal) : end)
              } catch (e) {
                if (!signal?.aborted) logger.warn(`[cron] ${job.id}: turn-end hook threw: ${describe(e)}`)
              }
            }
            if (created.hooks && created.sessionId !== undefined) {
              try {
                const end = created.hooks.runSessionEnd({
                  sessionId: created.sessionId,
                  ...(created.origin !== undefined ? { origin: created.origin } : {}),
                })
                await (signal ? raceWithAbortSignal(end, signal) : end)
              } catch (e) {
                if (!signal?.aborted) logger.warn(`[cron] ${job.id}: session-end hook threw: ${describe(e)}`)
              }
            }
          } finally {
            stopObserving?.()
            created.dispose?.()
          }
        },
      }
    },
    onAttemptFailed: (attempt) => {
      logger.warn(
        `[cron] ${job.id}: ${attempt.outcome} failure on ${attempt.ref}: ${attempt.errorMessage ?? 'unknown'}; falling back`,
      )
    },
  })

  if (!result.success) {
    logger.error(
      `[cron] ${job.id}: all ${result.attempts.length} model(s) failed; last error: ${result.lastError?.message ?? 'unknown'}`,
    )
  }

  // session.idle fires once, only on success, and only against the session
  // that handled the turn. Then dispose the successful session (the helper
  // returns the session+dispose so we can run post-prompt hooks against a
  // live session before tearing it down). Failed-chain disposal is already
  // handled by the helper's per-attempt dispose calls.
  let reminderFailed = false
  if (result.success && lastSession !== null) {
    try {
      const finalSession: CronSession = lastSession
      // Follow-up turns stay on this session so the original cron prompt is not replayed.
      const promptFinal = async (text: string, turnSignal = signal): Promise<void> => {
        if (finalSession.session === undefined) {
          const turn = finalSession.prompt(text)
          await (turnSignal ? raceWithAbortSignal(turn, turnSignal) : turn)
          return
        }
        const reminder = promptWithSameRefRetryOnly(finalSession.session, text, undefined, { signal: turnSignal })
        const turn = await (turnSignal ? raceWithAbortSignal(reminder, turnSignal) : reminder)
        if (!turn.success) throw turn.lastError ?? new Error('follow-up turn failed')
      }
      // A reminder turn is where the delegated work gets reported, so a provider
      // failure there (thrown, or soft via message_end) fails the run.
      const promptReminder = async (text: string): Promise<void> => {
        try {
          await promptFinal(text)
        } catch (e) {
          reminderFailed = true
          logger.error(`[cron] ${job.id}: background subagent reminder turn failed: ${describe(e)}`)
        }
      }
      // Shared by both drains so the one after the check does not re-deliver a
      // child the first already reported.
      const delivered = new Set<string>()
      const drainBackground = async (watch: SubagentDrainWatch | undefined): Promise<void> => {
        if (finalSession.backgroundDrain === undefined || watch === undefined) return
        await runSubagentDrain(watch, {
          drain: finalSession.backgroundDrain,
          prompt: promptReminder,
          cancelled: () => signal?.aborted === true,
          maxChildWaitMs: DRAIN_MAX_CHILD_WAIT_MS,
          delivered,
        })
      }
      await drainBackground(lastDrainWatch)
      const watchWake = finalSession.origin?.kind === 'cron' && finalSession.origin.jobKind === 'watch'
      if (options.completionCheck !== false && !watchWake && !reminderFailed && !signal?.aborted) {
        // Started before the check so a child the check turn spawns is drained too.
        const checkWatch =
          finalSession.backgroundDrain !== undefined ? beginSubagentDrainWatch(finalSession.backgroundDrain) : undefined
        // Like the job turn and its reminder turns, the check has no deadline of its
        // own; the job stays in flight until it settles. Its failure is logged and
        // does not fail a run whose own turn succeeded.
        // A turn with no tool call counts as idle only if it finished; one cut
        // off (for example at the output limit) leaves the outcome unknown.
        let acted = false
        let finished = false
        const stopWatchingTools = finalSession.session?.subscribe((event) => {
          if (event.type === 'tool_execution_start') acted = true
          if (event.type === 'message_end' && event.message.role === 'assistant') {
            finished = event.message.stopReason === 'stop'
          }
        })
        try {
          await promptFinal(
            options.completionCheckNote === undefined
              ? CRON_COMPLETION_CHECK_PROMPT
              : `${CRON_COMPLETION_CHECK_PROMPT}\n\n${options.completionCheckNote}`,
          )
          if (acted || finished) options.completionCheck?.(acted)
        } catch (e) {
          logger.warn(`[cron] ${job.id}: completion check turn failed: ${describe(e)}`)
        } finally {
          stopWatchingTools?.()
        }
        await drainBackground(checkWatch)
      }
      const maintenance = options.maintenance
      const maintenancePrompt =
        maintenance !== undefined && !watchWake && !reminderFailed && !signal?.aborted
          ? await maintenance.begin()
          : undefined
      if (maintenance !== undefined && maintenancePrompt !== undefined) {
        const deadline = AbortSignal.timeout(MAINTENANCE_TIMEOUT_MS)
        const stopAtDeadline = () => {
          void finalSession.session?.abort().catch((e) => logger.warn(`[cron] ${job.id}: abort failed: ${describe(e)}`))
        }
        deadline.addEventListener('abort', stopAtDeadline, { once: true })
        let reply = ''
        // A turn cut off (for example at the output limit) has not decided.
        let finished = false
        const stopWatchingReply = finalSession.session?.subscribe((event) => {
          if (event.type === 'message_end' && event.message.role === 'assistant') {
            reply = assistantText(event.message)
            finished = event.message.stopReason === 'stop'
          }
        })
        try {
          await promptFinal(maintenancePrompt, signal ? AbortSignal.any([signal, deadline]) : deadline)
          maintenance.end({ ok: finished || finalSession.session === undefined, reply })
        } catch (e) {
          logger.warn(`[cron] ${job.id}: maintenance turn failed: ${describe(e)}`)
          maintenance.end({ ok: false, reply })
        } finally {
          deadline.removeEventListener('abort', stopAtDeadline)
          stopWatchingReply?.()
        }
      }
      if (!signal?.aborted && finalSession.hooks && finalSession.sessionId !== undefined) {
        try {
          const idle = finalSession.hooks.runSessionIdle({
            sessionId: finalSession.sessionId,
            parentTranscriptPath: finalSession.getTranscriptPath?.(),
            idleMs: 0,
            ...(finalSession.origin !== undefined ? { origin: finalSession.origin } : {}),
          })
          await (signal ? raceWithAbortSignal(idle, signal) : idle)
        } catch (e) {
          if (!signal?.aborted) logger.warn(`[cron] ${job.id}: session-idle hook threw: ${describe(e)}`)
        }
      }
    } finally {
      await result.dispose()
    }
  }
  return !signal?.aborted && result.success && !reminderFailed
}

// Sent once at the end of every prompt run. An unattended run has no human to
// say "keep going", and agents report a fixable failure (their own wrong
// command, a step too large for its timeout) as if the job were blocked. This
// is the check a goal loop runs before it lets an agent stop: a run may end as
// done or as a block that survived a different approach, not on a first failure.
export const CRON_COMPLETION_CHECK_PROMPT = [
  '---',
  '**[SYSTEM MESSAGE — not from a human]**',
  '',
  'This scheduled run has not reached a completion check yet. Keep working toward the result the job',
  'asks for. You may end this run only as one of:',
  "- done: the job's result is delivered, or you verified there is nothing to do this time (no change,",
  "  nothing due), and you can point to the evidence. The job's own posting conditions still apply: a",
  '  job that posts only when something changed posts nothing after a verified no-change run;',
  '- blocked: the failing step still fails after you tried a different approach to it in this run (a',
  '  corrected command, a smaller batch, a retry, another source), or only a person can supply what is',
  '  missing (a credential that does not exist, a permission you were denied). One failed attempt is',
  '  not a block.',
  'Post only if you have a new result or new findings since your last message in this run; otherwise',
  'end without posting. A blocked report you already posted stands; do not restate it. Never force past a',
  'permission, credential, or site protection, and never repeat an action that must not run twice (a',
  'send, a purchase, a booking, a deploy). If such an action may already have taken effect, for example',
  'it timed out, check its outcome without repeating it; if you cannot confirm that repeating it is',
  'safe, end as blocked and say what to check.',
  '',
  'Do not acknowledge or reply to this notice.',
  '---',
].join('\n')

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function assistantText(message: { content?: unknown }): string {
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

async function runExec(
  job: ExecJob,
  cwd: string,
  fireId: string,
  execEnv: CronExecEnvProvider | undefined,
  logger: CronConsumerLogger,
): Promise<void> {
  const [cmd, ...args] = job.command
  if (!cmd) throw new Error(`exec job ${job.id}: empty command`)
  // Inject TYPECLAW_PARENT_ORIGIN_JSON so a child that proxies into the
  // agent (typically a `typeclaw <container-cmd>` invocation through the
  // host CLI's container-command-client) can stamp its session's
  // spawnedByOrigin with the cron job's provenance. Without this the
  // proxy would default to a synthetic owner origin and silently elevate
  // a guest- or member-scheduled cron job to owner.
  const parentOrigin: Extract<SessionOrigin, { kind: 'cron' }> = {
    kind: 'cron',
    jobId: job.id,
    jobKind: 'exec',
    ...(job.scheduledByRole !== undefined ? { scheduledByRole: job.scheduledByRole } : {}),
    ...(job.scheduledByOrigin !== undefined
      ? {
          scheduledByOrigin: job.scheduledByOrigin as NonNullable<
            Extract<SessionOrigin, { kind: 'cron' }>['scheduledByOrigin']
          >,
        }
      : {}),
  }
  // A failed lease still runs the job: without the extra env the command
  // reports what it lacks (e.g. `typevault` names the missing grant) instead
  // of the whole fire disappearing.
  const lease = await execEnv?.(parentOrigin, fireId).catch((err: unknown) => {
    logger.warn(`[cron] ${job.id}: could not prepare exec environment: ${describe(err)}`)
    return undefined
  })
  let code: number
  let stderr: string
  const oomBefore = readOomEvents()
  try {
    const proc = Bun.spawn({
      cmd: withToolOomPriorityArgv([cmd, ...args]),
      cwd,
      stdout: 'ignore',
      stderr: 'pipe',
      env: {
        ...process.env,
        ...lease?.env,
        TYPECLAW_PARENT_ORIGIN_JSON: JSON.stringify(parentOrigin),
      },
    })
    const stderrText = new Response(proc.stderr).text()
    ;[code, stderr] = await Promise.all([proc.exited, stderrText])
  } finally {
    await lease?.release().catch((err: unknown) => {
      logger.warn(`[cron] ${job.id}: could not release exec environment: ${describe(err)}`)
    })
  }
  const note = toolOomNote(oomBefore, code, 'cron exec', { log: logger.warn })
  if (code !== 0) {
    throw new Error(
      `exec job ${job.id} exited with code ${code}: ${stderr.trim() || 'no stderr'}${note === null ? '' : `\n${note}`}`,
    )
  }
}

function isCronJob(value: unknown): value is CronJob {
  if (typeof value !== 'object' || value === null) return false
  const v = value as { id?: unknown; kind?: unknown; handler?: unknown }
  if (typeof v.id !== 'string') return false
  if (v.kind === 'prompt' || v.kind === 'exec') return true
  return v.kind === 'handler' && typeof v.handler === 'function'
}
