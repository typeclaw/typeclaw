import type { AgentSession } from '@/agent'
import { addAssistantUsage, emptyTotals } from '@/usage'

import { bodyFingerprint, type CronJobRunStats, type CronRunEntry, type JobBody } from './run-stats'

// A recurring prompt job re-derives its pipeline every run unless something
// gives it a reason to save reusable work. When the job's own run history shows
// waste, the run ends with a maintenance turn whose only task is to make later
// runs cheaper. An optional hint inside the job prompt was ignored: the job's
// own work always wins, and nothing asked afterwards what became of the hint.
// Thresholds are internal: they decide whether a turn is worth its tokens, not
// anything an operator tunes.
const MIN_RUNS = 5
const NOOP_RATE = 0.5
const MEDIAN_CALLS = 20
const WEEKLY_SHARE = 0.1
const RECENT_REVISION_RUNS = 10
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS
// A maintenance turn that changed nothing is retried after 1, 2, 4, 8, then
// every 14 days, so a job that cannot be gated stops paying for the question.
const MAINTENANCE_BACKOFF_CAP_MS = 14 * DAY_MS
// Writing and testing a check takes a few tool rounds; a turn past this is cut
// off so it cannot hold the job in flight across many fires.
export const MAINTENANCE_TIMEOUT_MS = 10 * 60 * 1000
// The model's account of an unchanged decision, kept for the operator.
const MAINTENANCE_REASON_MAX_CHARS = 500

// Successful calls that count as the run doing something visible. Bash is left
// out: nearly every run uses it to look around, so it would hide the no-op runs
// this measures. The notice states this definition so a job that works through
// bash scripts can tell a false flag apart.
const EFFECT_TOOLS = new Set(['channel_send', 'channel_reply', 'channel_edit', 'channel_react', 'write', 'edit'])

export type RunActivity = { tokens: number; calls: number; noop: boolean }

export type CronRunMeter = {
  observe: (session: AgentSession) => () => void
  result: () => RunActivity
}

export function createCronRunMeter(): CronRunMeter {
  const totals = emptyTotals()
  let effects = 0
  return {
    observe(session) {
      return session.subscribe((event) => {
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          const u = event.message.usage
          addAssistantUsage(totals, {
            input: u.input,
            output: u.output,
            cacheRead: u.cacheRead,
            cacheWrite: u.cacheWrite,
            totalTokens: u.totalTokens,
            cost: u.cost.total,
          })
        } else if (event.type === 'tool_execution_end' && !event.isError && EFFECT_TOOLS.has(event.toolName)) {
          effects += 1
        }
      })
    },
    result: () => ({ tokens: totals.totalTokens, calls: totals.messageCount, noop: effects === 0 }),
  }
}

export function runEntry(body: JobBody, at: number, activity: RunActivity): CronRunEntry {
  return { at, ...activity, prompt: bodyFingerprint(body) }
}

export type SelfReviseSignal =
  | { kind: 'noop-rate'; rate: number }
  | { kind: 'calls'; median: number }
  | { kind: 'weekly-share'; share: number; hours: number }
  | { kind: 'recent-revision' }

export type SelfReviseInputs = {
  stats: CronJobRunStats
  now: number
  // Tokens the whole agent spent since `since`, across every session.
  agentTokensSince: (since: number) => Promise<number>
}

export async function evaluateSelfReviseSignals({
  stats,
  now,
  agentTokensSince,
}: SelfReviseInputs): Promise<SelfReviseSignal[]> {
  const runs = stats.runs
  const signals: SelfReviseSignal[] = []
  if (runs.length >= MIN_RUNS) {
    const rate = runs.filter((run) => run.noop).length / runs.length
    if (rate >= NOOP_RATE) signals.push({ kind: 'noop-rate', rate })
    const calls = median(runs.map((run) => run.calls))
    if (calls >= MEDIAN_CALLS) signals.push({ kind: 'calls', median: calls })
    // The job's share over the same window as the agent total, capped at a
    // week, so a young agent or a sparse job is not compared across spans.
    const since = Math.max(now - WEEK_MS, runs[0]!.at)
    const jobTokens = runs.filter((run) => run.at >= since).reduce((sum, run) => sum + run.tokens, 0)
    const agentTokens = jobTokens > 0 ? await agentTokensSince(since) : 0
    if (agentTokens > 0 && jobTokens / agentTokens >= WEEKLY_SHARE) {
      signals.push({
        kind: 'weekly-share',
        share: Math.min(1, jobTokens / agentTokens),
        hours: Math.max(1, Math.round((now - since) / HOUR_MS)),
      })
    }
  }
  if (recentlyRevised(stats)) signals.push({ kind: 'recent-revision' })
  return signals
}

export type MaintenanceOutcome = NonNullable<CronJobRunStats['maintenance']>['outcome']

// Due when the current body's runs show waste and the job may revise today. A
// recent revision alone never makes a turn due; it only adds before/since
// numbers to one that is. After a turn that changed nothing, the same body
// waits out its back-off.
export function maintenanceDue(
  signals: readonly SelfReviseSignal[],
  stats: CronJobRunStats,
  body: JobBody,
  now: number,
): boolean {
  if (!signals.some((s) => s.kind !== 'recent-revision')) return false
  if (stats.lastSelfRevisionAt !== undefined && now - stats.lastSelfRevisionAt < DAY_MS) return false
  const last = stats.maintenance
  if (last === undefined || last.body !== bodyFingerprint(body) || last.streak === 0) return true
  return now >= last.at + maintenanceBackoffMs(last.streak)
}

export function maintenanceBackoffMs(streak: number): number {
  return Math.min(DAY_MS * 2 ** Math.max(0, streak - 1), MAINTENANCE_BACKOFF_CAP_MS)
}

// Classified from what actually changed, never from what the model says it
// did. `after` is the job as cron.json holds it once the turn ended; `live` is
// whether the scheduler runs that body, so an edit never reloaded is not
// counted as a revision that took effect.
export function maintenanceOutcome(
  before: JobBody,
  after: JobBody | undefined,
  { ok, live }: { ok: boolean; live: boolean },
): MaintenanceOutcome {
  if (after === undefined || bodyFingerprint(after) === bodyFingerprint(before)) return ok ? 'unchanged' : 'failed'
  if (!live) return 'not-activated'
  if (before.check === undefined && after.check !== undefined) return 'check-installed'
  if (before.check !== undefined && after.check === undefined) return 'check-removed'
  if (JSON.stringify(before.check) !== JSON.stringify(after.check)) return 'check-updated'
  return 'prompt-only'
}

export function maintenanceReason(reply: string): string | undefined {
  const trimmed = reply.trim()
  return trimmed.length === 0 ? undefined : trimmed.slice(0, MAINTENANCE_REASON_MAX_CHARS)
}

// Sent as its own turn after the job's work and completion check, so the
// model sees exactly what it just did and has nothing else to finish.
export function renderMaintenancePrompt(
  jobId: string,
  signals: readonly SelfReviseSignal[],
  stats: CronJobRunStats,
  body: JobBody,
): string {
  const current = bodyFingerprint(body)
  const runs = stats.runs.filter((run) => run.prompt === current).length
  const lines = [
    '---',
    '**[SYSTEM MESSAGE — not from a human]**',
    '',
    "This run's scheduled work is complete. This turn has one task: make later runs of this cron job cheaper without changing what they deliver.",
    '',
  ]
  const waste = signals.filter((s) => s.kind !== 'recent-revision').map(describeSignal)
  lines.push(
    `Run stats for this job over its last ${runs} runs with its current prompt and check: ${waste.join('; ')}.`,
  )
  if (signals.some((s) => s.kind === 'recent-revision')) {
    const { before, since } = splitAtPromptChange(stats.runs, current)
    lines.push(`This job revised itself recently. Before: ${summarize(before)}. Since: ${summarize(since)}.`)
  }
  const dir = `workspace/cron/${jobId}/`
  lines.push(
    '',
    'Look back at the work this run just did and decide:',
    body.check === undefined
      ? `1. Can code tell reliably, before any model session starts, that a run has nothing to do? If so, write that test as a script in \`${dir}\` and add it as this job's \`check\`, for example \`"check": ["sh", "-c", "${dir}check.sh"]\`. A check exits 0 when there is nothing to do (no session starts), or prints what the prompt needs and exits 10 (the prompt runs with that output). Any other exit fails the fire, so a check that cannot reach its source must fail rather than exit 0. If this job runs above \`member\`, put the logic inline in the check's argv instead, because lower roles can rewrite files in \`workspace/\`.`
      : `1. Can code do more of the part that repeats, so fewer fires start a session or the prompt gets finished data? If so, write the new script at a fresh path in \`${dir}\` and point \`check\` at it, instead of editing the live script; if this job runs above \`member\`, change the inline argv instead.`,
    '   Before you change the check, run the script yourself on the live source and confirm it exits 0 when there is nothing to do, and exits 10 with the right output when there is work. Telling the prompt to check first is not a check: the session still starts.',
    `2. If no check can do that, name the requirement of this job that prevents it. You may still save work a run repeats (a script, a resolved id, a looked-up flag) in \`${dir}\` and change the prompt to use it.`,
    '',
    'Never drop or weaken a requirement of the job: the same output, the same posting conditions, the same recipients. Do not repeat the scheduled work, post to any channel, or mention this turn anywhere.',
    "Change only this job's `prompt` and `check` in cron.json, in one write, then call `reload`. Changing nothing is a valid decision when nothing can be gated.",
    'End with one short line: what you changed, or why nothing could change.',
    'A no-op run is one where no successful native channel or file action was detected; script side effects are not tracked.',
    '---',
  )
  return lines.join('\n')
}

export function renderSelfReviseBlock(
  jobId: string,
  signals: readonly SelfReviseSignal[],
  stats: CronJobRunStats,
  body: JobBody,
): string | undefined {
  if (signals.length === 0) return undefined
  const runs = stats.runs.length
  const lines = ['---', '**[SYSTEM MESSAGE — not from a human]**', '']
  const waste = signals.filter((s) => s.kind !== 'recent-revision').map(describeSignal)
  if (waste.length > 0) lines.push(`Run stats for this cron job over its last ${runs} runs: ${waste.join('; ')}.`)
  if (signals.some((s) => s.kind === 'recent-revision')) {
    const { before, since } = splitAtPromptChange(stats.runs, bodyFingerprint(body))
    lines.push(`This job revised itself recently. Before: ${summarize(before)}. Since: ${summarize(since)}.`)
  }
  const dir = `workspace/cron/${jobId}/`
  lines.push(
    `If this run repeats discovery an earlier run already did, save the reusable part in \`${dir}\` and update this job's own \`prompt\` in cron.json to use it.`,
    body.check === undefined
      ? `If code can do the part that repeats (finding out whether there is anything new, or fetching and parsing the data), move it into a script in \`${dir}\` and add it as this job's \`check\`, for example \`"check": ["sh", "-c", "${dir}check.sh"]\`. The check runs before any session: it exits 0 when there is nothing to do (no session starts) or prints what it found and exits 10 (the prompt then runs with that output). Before adding it, run the script yourself and confirm it exits 0 on a run with nothing to do and 10 with the right output on one with work. If this job runs above \`member\`, put the logic inline in the check's argv instead, because lower roles can rewrite files in \`workspace/\`.`
      : `If code could do more of the part that repeats, move it into this job's \`check\` so the prompt gets finished data: write the new script at a fresh path in \`${dir}\` and point \`check\` at it in this revision instead of editing the live script, or change the inline argv if this job runs above \`member\`.`,
    'Never drop or weaken a requirement of the prompt. Change only its `prompt` and `check` fields, in one write, at most once a day. If nothing needs changing, change nothing.',
    'A no-op run is one where no successful native channel or file action was detected; script side effects are not tracked. Do not acknowledge or reply to this notice.',
    '---',
  )
  return lines.join('\n')
}

function recentlyRevised({ runs, lastSelfRevisionAt }: CronJobRunStats): boolean {
  if (lastSelfRevisionAt === undefined) return false
  return runs.filter((run) => run.at >= lastSelfRevisionAt).length < RECENT_REVISION_RUNS
}

// `since` is the trailing run of entries on the current prompt; `before` is the
// contiguous block on the prompt before it.
function splitAtPromptChange(
  runs: readonly CronRunEntry[],
  current: string,
): { before: CronRunEntry[]; since: CronRunEntry[] } {
  let i = runs.length
  while (i > 0 && runs[i - 1]!.prompt === current) i -= 1
  const since = runs.slice(i)
  const previous = runs[i - 1]?.prompt
  let j = i
  while (j > 0 && runs[j - 1]!.prompt === previous) j -= 1
  return { before: runs.slice(j, i), since }
}

function summarize(runs: readonly CronRunEntry[]): string {
  if (runs.length === 0) return 'no runs yet'
  const noop = Math.round((runs.filter((run) => run.noop).length / runs.length) * 100)
  return `${runs.length} runs, median ${median(runs.map((r) => r.tokens))} tokens and ${median(runs.map((r) => r.calls))} model calls per run, ${noop}% no-op`
}

function describeSignal(signal: Exclude<SelfReviseSignal, { kind: 'recent-revision' }>): string {
  switch (signal.kind) {
    case 'noop-rate':
      return `${Math.round(signal.rate * 100)}% of runs were no-ops`
    case 'calls':
      return `median ${signal.median} model calls per run`
    case 'weekly-share':
      return `about ${Math.round(signal.share * 100)}% of the agent's tokens over the last ${signal.hours} hours`
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}
