import { existsSync } from 'node:fs'
import { access, constants as fsConstants, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { CronExpressionParser } from 'cron-parser'
import { z } from 'zod'

import type { SessionOrigin } from '@/agent/session-origin'
import { getConfig, resolveProfile } from '@/config'
import {
  buildPluginCronGlobalId,
  type ChannelMessageUnreadEvent,
  definePlugin,
  type SpawnSubagentOptions,
  type WatchItemsEvent,
} from '@/plugin'
import { formatLocalDate } from '@/shared'

import { createAmbientQueue } from './ambient-queue'
import { createDreamingSubagent, type DreamingPayload } from './dreaming'
import { createDreamingBackoff } from './dreaming-backoff'
import { runDreamingDoctor } from './dreaming-doctor'
import { createMemoryIngestSubagent, type MemoryIngestPayload } from './ingest'
import { DEFAULT_INJECTION_BUDGET_BYTES, MIN_INJECTION_BUDGET_BYTES } from './injection-plan'
import {
  loadMemoryInjectionPlan,
  renderDedupedRetrievedMemorySection,
  renderRetrievedMemorySection,
  renderTopicIndexMemorySection,
} from './load-memory'
import { createMemoryLoggerSubagent, type MemoryLoggerPayload } from './memory-logger'
import { preShardBackupPath, streamFilePath, streamsDir, topicsDir } from './paths'
import { sanitizeProvenanceName } from './provenance-sanitize'
import { bumpReferenceAccess } from './references/load-references'
import { createMemoryRememberTool } from './remember-tool'
import { MEMORY_SCOUT_SCHEDULE, memoryScoutPrompt } from './scout'
import { memoryCommands } from './search-command'
import { createMemorySearchTool } from './search-tool'
import type { FragmentProvenance } from './stream-events'
import { type InjectedMemoryState, partitionRetrievedMemoryItems } from './turn-dedup'
import { runVectorIndexDoctor } from './vector/doctor'
import { embed } from './vector/embedder'
import { hybridSearch, type EmbedFn } from './vector/hybrid'
import { makeAppendHook } from './vector/index-on-write'
import { makeReferenceStoredHook } from './vector/reference-index-on-write'
import { type OpenVectorStore, VectorStore } from './vector/store'
import { readLatestWatermark } from './watermark'

const DEFAULT_IDLE_MS = 60_000
const DEFAULT_BUFFER_BYTES = 500_000
const MIN_BUFFER_BYTES = 10_000
// Minimum JSONL line growth since the last memory-logger run required to spawn
// on a plain `session.idle` tick. The hook fires after every prompt completion,
// so a chatty channel session that goes briefly quiet several times in a few
// minutes would otherwise pay the full per-spawn floor (~50 KB context + 4-11
// turns of LLM decision-making) on each tick — even when the new transcript
// content is a handful of lines almost certain to contain nothing memorable.
//
// TypeClaw is channel-native: nearly every real session is a group chat where
// most exchanges are banter and memory accrues rarely. Measured on a live
// agent, ~62% of memory-logger runs write zero fragments, concentrated in a few
// busy human channels re-distilled every idle tick. A default of `3` lines is a
// chat-message-sized bar, so it barely dampens that. `20` is tuned to the
// channel reality without changing the buffer-trip / session-end catch-alls.
//
// Raising this is loss-free by construction: an idle skip does NOT advance the
// watermark, so the skipped span stays unprocessed and is read in full by the
// next catch-all — a later non-skipped idle spawn, the buffer-trip ceiling, or
// `session.end` (which also fires on channel stale-rollover). Skipping delays
// capture; it never drops it. That is why the gate is idle-only.
//
// Gate semantics: skip the spawn when (currentLines - linesAtLastRun) < N AND
// the transcript file actually exists with at least one line. A zero-line
// transcript (test dummies, brand-new sessions) is NOT gated — the existing
// "fire and let memory-logger decide" behavior is preserved.
//
// The buffer-trip path (size-based ceiling) and `session.end` are independent
// and unaffected: busy sessions that grow `bufferBytes` of unread transcript
// still spawn regardless of the idle delta, and session close/rollover always
// sweeps the unprocessed tail.
const DEFAULT_MIN_IDLE_DELTA_LINES = 20
// 30-minute default. Fires short-circuit before any LLM call when nothing
// sits past the watermark (`dreaming.ts` handler returns when
// `snapshots.undreamed.length === 0`), so frequent no-op fires are cheap.
// The scheduler has no catchup for missed fires; a daily default would starve
// sporadic agents entirely. Operators can override via `memory.dreaming.schedule`.
const DEFAULT_DREAMING_SCHEDULE = '*/30 * * * *'

// Local key of the dreaming cron job (registered under `cronJobs.dreaming`) and
// the global id the scheduler stamps on its `parentOrigin.jobId`. Derived
// through the same builder the registry uses so the registration site and the
// infra-turn discriminator below cannot drift to different ids.
const DREAMING_CRON_KEY = 'dreaming'
const DREAMING_CRON_JOB_ID = buildPluginCronGlobalId('memory', DREAMING_CRON_KEY)
const MEMORY_SCOUT_CRON_KEY = 'memory-scout'

// Bound each fresh session's creation so a stuck factory cannot wedge the
// queue. Once created, the logger owns the queue through model work and
// checkpointing; releasing it early could overlap two writers.
const SPAWN_TIMEOUT_MS = 50_000

// experimental.aggressiveMemory: unread channel messages are distilled per
// conversation once 50 accumulate or the oldest has waited 10 minutes, so a
// busy channel costs one fast-model call per 50 messages, not one per message.
const AMBIENT_BATCH_ITEMS = 50
const AMBIENT_BATCH_DELAY_MS = 10 * 60_000
const AMBIENT_MAX_QUEUED_BATCHES = 20

function isValidCronExpression(schedule: string): boolean {
  try {
    CronExpressionParser.parse(schedule).next()
    return true
  } catch {
    return false
  }
}

function hasFiveCronFields(schedule: string): boolean {
  return schedule.trim().split(/\s+/).length === 5
}

const dreamingConfigSchema = z.object({
  schedule: z
    .string()
    .min(1)
    .refine(hasFiveCronFields, { message: 'memory.dreaming.schedule must be a five-field cron expression' })
    .refine(isValidCronExpression, { message: 'memory.dreaming.schedule must be a valid cron expression' })
    .optional(),
})

// `bufferBytes` is a size-based ceiling on top of the `idleMs` debounce. In
// busy channel sessions the agent rarely goes idle long enough to trip the
// timer, so memory-logger needs a second trigger that responds to accumulated
// transcript volume. `0` disables the size trigger (idle-only legacy
// behavior); any non-zero value must be >= 10_000 to avoid thrashing the
// subagent on tiny conversations.
const memoryConfigSchema = z
  .object({
    idleMs: z.number().int().min(1000).default(DEFAULT_IDLE_MS),
    bufferBytes: z
      .number()
      .int()
      .min(0)
      .refine((n) => n === 0 || n >= MIN_BUFFER_BYTES, {
        message: `memory.bufferBytes must be 0 (disabled) or >= ${MIN_BUFFER_BYTES}`,
      })
      .default(DEFAULT_BUFFER_BYTES),
    injectionBudgetBytes: z.number().int().min(MIN_INJECTION_BUDGET_BYTES).default(DEFAULT_INJECTION_BUDGET_BYTES),
    minIdleDeltaLines: z.number().int().min(0).default(DEFAULT_MIN_IDLE_DELTA_LINES),
    // Test seam: session startup ceiling for memory-logger. Operators have no
    // reason to tune this; it exists so the wedge-recovery test can fire
    // the timeout in milliseconds instead of the production 50s. Kept
    // undocumented for users.
    spawnTimeoutMs: z.number().int().min(1).default(SPAWN_TIMEOUT_MS),
    dreaming: dreamingConfigSchema.optional(),
  })
  .default({
    idleMs: DEFAULT_IDLE_MS,
    bufferBytes: DEFAULT_BUFFER_BYTES,
    injectionBudgetBytes: DEFAULT_INJECTION_BUDGET_BYTES,
    minIdleDeltaLines: DEFAULT_MIN_IDLE_DELTA_LINES,
    spawnTimeoutMs: SPAWN_TIMEOUT_MS,
  })

const VECTOR_TURN_TOP_K = 10
// The previous exchange is a weaker signal than the request itself, so a
// follow-up fallback surfaces only the few strongest matches.
const VECTOR_FOLLOW_UP_TOP_K = 3

// Per-instance collaborators for the vector index-mode retrieval path. Injected
// through the plugin factory (not a module global or PluginContext field) so a
// test can override exactly one — `queryEmbedFn` to drive the real hybridSearch
// without loading the ~279 MB model, or `hybridSearch` to fake retrieval while
// testing hook orchestration — without leaking state across other tests in the
// same worker. Production uses the real `embed` and `hybridSearch`.
export type MemoryPluginDeps = {
  hybridSearch: typeof hybridSearch
  queryEmbedFn: EmbedFn
  openAppendVectorStore: (agentDir: string) => OpenVectorStore
}

const defaultDeps: MemoryPluginDeps = {
  hybridSearch,
  queryEmbedFn: embed,
  openAppendVectorStore: (agentDir) => () => VectorStore.open(join(agentDir, 'memory', '.vectors', 'index.db')),
}

// TypeClaw-owned infrastructure subagents (memory-logger, dreaming, backup) run
// the agent over their OWN fixed instruction prompt, not a user message. Their
// `userPrompt` is the static framing block buildInitialPrompt produces — feeding
// it into hybridSearch keyword-mines the subagent's own prose ("Read the
// transcript past the watermark…"), retrieves nothing useful, and embeds a
// ~560-token query that trips the 512-token bound warning on every spawn. None
// of these subagents consume injected long-term memory the way a conversational
// turn does, so per-turn retrieval is pure waste here. This is the same class of
// "don't mine framing prose" bug applied to the subagent turn-start path.
//
// Two provenance shapes carry infra work, because the two infra subagents are
// spawned differently:
//   - memory-logger / backup: spawned directly with a `system` parent origin.
//   - dreaming: spawned by the memory plugin's own CRON job, so its parent
//     origin is `cron` (jobId `__plugin_memory_dreaming`), NOT `system` — the
//     cron consumer stamps a `cron` parentOrigin so the subagent resolves to the
//     right role (src/cron/consumer.ts). It must be matched by its specific job
//     id, not by "any cron subagent": a user-SCHEDULED cron subagent is real
//     delegated work and keeps memory.
function isInternalInfraTurn(origin: SessionOrigin | undefined): boolean {
  if (origin === undefined) return false
  if (origin.kind === 'system') return true
  if (origin.kind !== 'subagent') return false
  const spawnedBy = origin.spawnedByOrigin
  if (spawnedBy?.kind === 'system') return true
  return spawnedBy?.kind === 'cron' && spawnedBy.jobId === DREAMING_CRON_JOB_ID
}

// Builds the per-turn user-prompt memory block for a vector agent. Every turn uses
// top-K hybrid search, regardless of total shard size. Repeated retrieved excerpts
// de-duplicate across turns, and an empty non-channel retrieval falls back to an
// all-topic headings index so tiny memory sets are never silently hidden by a
// relevance gate or stale vector index.
//
// Channel origins never carry bodies (memory-bleed defense) and get only the
// relevant matches, never every heading: a channel turn that listed all shards
// buried the request under unrelated beliefs on every message.
//
// A channel follow-up ("and now?") often names nothing retrievable, so when its
// own text matches nothing the exchange right before it is searched instead.
// Gated on the empty primary result because every hybridSearch call reloads the
// shards, streams, and references.
async function renderVectorTurnMemory(
  event: { agentDir: string; userPrompt: string; followUpContext?: string; origin?: SessionOrigin },
  injectionBudgetBytes: number,
  injectedState: InjectedMemoryState,
  deps: MemoryPluginDeps,
  logger?: { info: (msg: string) => void },
): Promise<string> {
  if (isInternalInfraTurn(event.origin)) return ''
  // A runtime wakeup (subagent completion, review-state reminder) has no inbound
  // text. There is nothing to retrieve for: an empty query embeds to a vector that
  // scores every topic alike, so the slug tie-break injected the same first-N
  // headings on every wakeup. The human turn that started the work already
  // carried its own memory, and `memory_search` stays available.
  if (event.userPrompt.trim() === '') return ''
  const plan = await loadMemoryInjectionPlan(event.agentDir, { injectionBudgetBytes })
  const isChannel = event.origin?.kind === 'channel'
  const store = VectorStore.open(join(event.agentDir, 'memory', '.vectors', 'index.db'))
  try {
    const startedAt = Date.now()
    const results = await deps.hybridSearch(
      event.userPrompt,
      store,
      event.agentDir,
      VECTOR_TURN_TOP_K,
      deps.queryEmbedFn,
    )
    const elapsedMs = Date.now() - startedAt
    const followUpContext = event.followUpContext?.trim() ?? ''
    const followUpResults =
      isChannel && results.length === 0 && followUpContext !== ''
        ? await deps.hybridSearch(followUpContext, store, event.agentDir, VECTOR_FOLLOW_UP_TOP_K, deps.queryEmbedFn)
        : null
    let topicHits = 0
    let referenceHits = 0
    for (const result of results) {
      if (result.source === 'topic') topicHits += 1
      else if (result.source === 'reference') referenceHits += 1
    }
    const streamHits = results.length - topicHits - referenceHits
    // results.length === 0 on a non-empty query means the relevance gate suppressed
    // every candidate (or nothing matched) — an empty memory block, indistinguishable
    // from "no memory" without this explicit signal.
    const shouldFallbackToTopicIndex = !isChannel && results.length === 0 && plan.shards.length > 0
    const suppressed = results.length === 0 ? ' suppressed=1' : ''
    const fallback = shouldFallbackToTopicIndex
      ? ' fallback=topic-index'
      : followUpResults !== null
        ? ` fallback=previous-exchange fallback_results=${followUpResults.length}`
        : ''
    logger?.info(
      `[vector-retrieval] mode=index topic_results=${topicHits} stream_results=${streamHits} reference_results=${referenceHits} elapsed_ms=${elapsedMs}${suppressed}${fallback}`,
    )
    // Count a vector-surfaced reference as an access so it survives dreaming's
    // time-decay the same way a memory_search hit does. Fire-and-forget: the
    // bump only feeds the 30-min dreaming saturation pass, so it must not add a
    // frontmatter write to the per-turn response critical path.
    const surfaced = followUpResults ?? results
    const referenceSlugs = surfaced.flatMap((r) => (r.source === 'reference' ? [r.key] : []))
    if (referenceSlugs.length > 0) {
      void bumpReferenceAccess(event.agentDir, referenceSlugs).catch((err) => {
        logger?.info(`[vector-retrieval] reference access bump failed: ${err instanceof Error ? err.message : err}`)
      })
    }
    if (shouldFallbackToTopicIndex) return renderTopicIndexMemorySection(plan.shards)
    if (isChannel) return renderRetrievedMemorySection(surfaced, { origin: event.origin })
    const deduped = partitionRetrievedMemoryItems(results, injectedState)
    return renderDedupedRetrievedMemorySection(deduped)
  } finally {
    store.close()
  }
}

export function createMemoryPlugin(deps: MemoryPluginDeps = defaultDeps) {
  return definePlugin({
    configSchema: memoryConfigSchema,
    commands: memoryCommands,
    plugin: async (ctx) => {
      const idleMs = ctx.config.idleMs
      const bufferBytes = ctx.config.bufferBytes
      const minIdleDeltaLines = ctx.config.minIdleDeltaLines
      const spawnTimeoutMs = ctx.config.spawnTimeoutMs
      const dreamingSchedule = ctx.config.dreaming?.schedule ?? DEFAULT_DREAMING_SCHEDULE

      const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
      const lastIdleEvent = new Map<
        string,
        {
          parentTranscriptPath: string | undefined
          origin?: SessionOrigin
          cursorState: { latest?: { date: string; lineCount: number } }
        }
      >()
      // Byte size at the last memory-logger observation. NOTE: this is seeded by
      // `shouldTripBufferCeiling` on a session's FIRST idle WITHOUT a logger run
      // (the buffer-ceiling needs an initial baseline to measure growth against).
      // It is therefore a buffer-ceiling delta baseline, NOT a "drained up to
      // here" watermark — do not use it to decide session.end can skip.
      const bytesAtLastRun = new Map<string, number>()
      // Byte size sampled at the last completed spawn's start. The session.end
      // fast path also requires a matching durable checkpoint before skipping.
      const bytesAtLastSpawn = new Map<string, number>()
      const linesAtLastRun = new Map<string, number>()
      // Per-session record of retrieved memory already injected this session,
      // so vector turns can de-duplicate unchanged excerpts across turns.
      // Cleared on session.end alongside the other per-session bookkeeping below.
      const injectedMemory = new Map<string, InjectedMemoryState>()

      // memory-logger is coalesced per agentDir (not per parentSessionId) so that
      // two concurrent channel sessions for the same agent never write to the same
      // daily stream file at the same time. The subagent consumer would silently drop
      // a colliding fire, so we serialize spawn calls *here* (chaining each onto the
      // previous one's settlement) instead of letting the consumer choose between
      // dropping or queueing.
      //
      // The `lastIdleEvent` lookup happens SYNCHRONOUSLY at call time and the
      // snapshot is captured in `payload` before any await. This is load-bearing
      // for `session.end`'s fire-and-forget path (see hook below): the hook
      // synchronously cleans up `lastIdleEvent.delete(sessionId)` immediately
      // after calling fireMemoryLogger, so if the snapshot were read lazily
      // inside the chained `.then`, it would race with cleanup and the spawn
      // would silently no-op. Capturing the payload up front decouples the
      // session-end snapshot from the cleanup that follows.
      let spawnChain: Promise<void> = Promise.resolve()

      const fireMemoryLogger = (sessionId: string, reason: 'idle' | 'buffer-trip' | 'session-end'): void => {
        const last = lastIdleEvent.get(sessionId)
        if (!last || last.parentTranscriptPath === undefined) return
        const { parentTranscriptPath, cursorState } = last
        const source: MemoryLoggerPayload = {
          parentSessionId: sessionId,
          parentTranscriptPath,
          agentDir: ctx.agentDir,
          ...(last.origin !== undefined ? { origin: last.origin } : {}),
        }
        // Execution authority is `system` (resolves to owner), NOT the
        // triggering turn's role: memory-logging is TypeClaw infrastructure over
        // operator-owned sessions//memory/, so a guest channel turn that triggers
        // it must not demote the logger to guest and get its transcript read
        // blocked by privateSurfaceRead. The triggering origin is preserved two
        // ways: `triggeredBy` for audit provenance, and `payload.origin` for
        // content provenance (memory extraction/retrieval channel-safety).
        const spawnOptions: SpawnSubagentOptions = {
          parentSessionId: sessionId,
          spawnedByOrigin: {
            kind: 'system',
            component: 'memory-logger',
            ...(last.origin !== undefined ? { triggeredBy: last.origin } : {}),
          },
        }
        spawnChain = spawnChain
          .then(async () => {
            const currentSize = await readSize(parentTranscriptPath)
            const currentLines = await readLineCount(parentTranscriptPath)
            if (lastIdleEvent.has(sessionId)) {
              bytesAtLastRun.set(sessionId, Math.max(bytesAtLastRun.get(sessionId) ?? 0, currentSize))
              // Monotonic: don't undo a newer idle reservation.
              linesAtLastRun.set(sessionId, Math.max(linesAtLastRun.get(sessionId) ?? 0, currentLines))
            }
            // Resolve the cursor after the previous run, even for a fire that
            // was queued while that run was still extracting.
            const priorCursor = cursorState.latest
            const payload =
              priorCursor?.date === formatLocalDate() ? { ...source, streamLineCursor: priorCursor.lineCount } : source
            ctx.logger.info(`memory-logger spawn ${sessionId} reason=${reason} transcript_bytes=${currentSize}`)
            await ctx.spawnSubagent('memory-logger', payload, spawnOptions)
            // Capture the daily-stream line count POST-spawn so the next spawn
            // (in the same session, on the same day) can resume past anything
            // this spawn appended. Queued runs share this cursor by reference;
            // it stays usable after session.end deletes the live map entry.
            const todayAfterSpawn = formatLocalDate()
            const streamPath = streamFilePath(ctx.agentDir, todayAfterSpawn)
            const streamLineCount = await readLineCount(streamPath)
            cursorState.latest = { date: todayAfterSpawn, lineCount: streamLineCount }
            if (lastIdleEvent.has(sessionId)) {
              bytesAtLastSpawn.set(sessionId, currentSize)
            }
          })
          .catch((err: unknown) => {
            ctx.logger.error(`memory-logger spawn failed: ${err instanceof Error ? err.message : String(err)}`)
          })
      }

      const cancelTimer = (sessionId: string): void => {
        const t = idleTimers.get(sessionId)
        if (t !== undefined) {
          clearTimeout(t)
          idleTimers.delete(sessionId)
        }
      }

      const shouldTripBufferCeiling = async (sessionId: string, transcriptPath: string): Promise<boolean> => {
        if (bufferBytes === 0) return false
        const currentSize = await readSize(transcriptPath)
        const baseline = bytesAtLastRun.get(sessionId)
        if (baseline === undefined) {
          bytesAtLastRun.set(sessionId, currentSize)
          return false
        }
        if (currentSize - baseline < bufferBytes) return false
        bytesAtLastRun.set(sessionId, currentSize)
        return true
      }

      // Reserves the new baseline ATOMICALLY with the gate read — the
      // read-decide-reserve sequence has no await between reading
      // linesAtLastRun and writing it back, so two idle timers whose
      // readLineCount awaits settle close together cannot both observe the same
      // stale baseline and both accept a spawn. The gate awaits real fs reads,
      // so without this in-continuation reservation the second timer over-fires
      // memory-logger. The deferred (monotonic) set in fireMemoryLogger stays
      // the final exact baseline.
      const decideIdleSpawn = async (sessionId: string, transcriptPath: string): Promise<{ skip: boolean }> => {
        if (minIdleDeltaLines === 0) return { skip: false }
        const currentLines = await readLineCount(transcriptPath)
        if (currentLines === 0) return { skip: false }
        const baseline = linesAtLastRun.get(sessionId) ?? 0
        if (currentLines - baseline < minIdleDeltaLines) return { skip: true }
        linesAtLastRun.set(sessionId, Math.max(baseline, currentLines))
        return { skip: false }
      }

      // Subagents are constructed at boot here (rather than imported as constants)
      // so their lifecycle logs route through the plugin logger and pick up the
      // `[plugin:memory]` prefix. Without this, they would write directly to
      // console and bypass the plugin namespace.
      const subagentLogger = {
        info: (m: string) => ctx.logger.info(m),
        warn: (m: string) => ctx.logger.warn(m),
        error: (m: string) => ctx.logger.error(m),
      }

      // Opener (not an open handle) for append-time indexing. Each on-write hook
      // opens its own short-lived store and closes it when the batch settles, so
      // no bun:sqlite handle outlives a hook call to pin the agent dir (Bun
      // #25964). Boot-only paths that never append never open the DB at all.
      const openAppendVectorStore = deps.openAppendVectorStore(ctx.agentDir)

      const ambientQueue = getConfig().experimental.aggressiveMemory
        ? createAmbientQueue({
            maxItems: AMBIENT_BATCH_ITEMS,
            maxDelayMs: AMBIENT_BATCH_DELAY_MS,
            maxQueued: AMBIENT_MAX_QUEUED_BATCHES,
            flush: async (batch) => {
              ctx.logger.info(`memory-ingest spawn source=${batch.source} items=${batch.items.length}`)
              await ctx.spawnSubagent(
                'memory-ingest',
                { agentDir: ctx.agentDir, ...batch } satisfies MemoryIngestPayload,
                {
                  spawnedByOrigin: {
                    kind: 'system',
                    component: 'memory-ingest',
                    ...(batch.where !== undefined ? { triggeredBy: channelOriginOf(batch.where) } : {}),
                  },
                },
              )
            },
            onError: (err) => {
              ctx.logger.error(`memory-ingest spawn failed: ${err instanceof Error ? err.message : String(err)}`)
            },
          })
        : undefined

      const dreamingBackoff = createDreamingBackoff({
        models: () => resolveProfile(getConfig().models, 'deep').refs.join(','),
        onStreak: ({ failures, error }) =>
          ctx.logger.error(
            `[dreaming] ${failures} runs in a row failed, so new memories are not being consolidated; retrying less often. last error: ${error}`,
          ),
      })

      return {
        subagents: {
          ...(ambientQueue
            ? {
                'memory-ingest': createMemoryIngestSubagent({
                  onFragmentsAppended: makeAppendHook(openAppendVectorStore),
                  startupTimeoutMs: spawnTimeoutMs,
                }),
              }
            : {}),
          'memory-logger': createMemoryLoggerSubagent({
            logger: subagentLogger,
            startupTimeoutMs: spawnTimeoutMs,
            onFragmentsAppended: makeAppendHook(openAppendVectorStore),
            onReferenceStored: makeReferenceStoredHook(openAppendVectorStore),
          }),
          dreaming: createDreamingSubagent({
            logger: subagentLogger,
            backoff: dreamingBackoff,
          }),
        },
        tools: {
          memory_search: createMemorySearchTool(),
          memory_remember: createMemoryRememberTool({
            onFragmentsAppended: makeAppendHook(openAppendVectorStore),
            onReferenceStored: makeReferenceStoredHook(openAppendVectorStore),
          }),
        },
        cronJobs: {
          [DREAMING_CRON_KEY]: {
            schedule: dreamingSchedule,
            kind: 'prompt' as const,
            prompt: '(internal: dreaming consolidation; user prompt is built by the dreaming subagent handler)',
            subagent: 'dreaming',
            payload: { agentDir: ctx.agentDir } satisfies DreamingPayload,
          },
          ...(ambientQueue
            ? {
                [MEMORY_SCOUT_CRON_KEY]: {
                  schedule: MEMORY_SCOUT_SCHEDULE,
                  kind: 'prompt' as const,
                  prompt: memoryScoutPrompt(buildPluginCronGlobalId('memory', MEMORY_SCOUT_CRON_KEY)),
                },
              }
            : {}),
        },
        hooks: {
          ...(ambientQueue
            ? {
                'channel.message.unread': (event: ChannelMessageUnreadEvent) => {
                  ambientQueue.add(
                    unreadSource(event),
                    { where: unreadProvenance(event) },
                    event.messages.map((message) => ({
                      anchor: String(message.ts),
                      author: message.authorName,
                      authorIsBot: message.authorIsBot,
                      text: message.text,
                      observedAt: message.receivedAt,
                    })),
                  )
                },
                'watch.items': (event: WatchItemsEvent) => {
                  const receivedAt = Date.now()
                  ambientQueue.add(
                    `watch:${event.watchId}`,
                    { label: `watch "${event.description}"` },
                    event.items.map((text, index) => ({
                      anchor: `${receivedAt}-${index}`,
                      author: '',
                      authorIsBot: false,
                      text,
                      observedAt: receivedAt,
                    })),
                  )
                },
              }
            : {}),
          // Core fires `session.idle` immediately after every prompt completion;
          // the plugin owns the debounce timer so memory-logger only spawns
          // after the user has been quiet for `idleMs`. Re-arming a still-armed
          // timer cancels it first, matching the previous core IdleDetector.
          // The size-based ceiling queues a run without waiting for the
          // debounce or the logger, so busy channel sessions still produce
          // memory updates without blocking idle-hook processing.
          'session.idle': async (event) => {
            if (event.origin?.kind === 'subagent') return
            lastIdleEvent.set(event.sessionId, {
              parentTranscriptPath: event.parentTranscriptPath,
              ...(event.origin !== undefined ? { origin: event.origin } : {}),
              cursorState: lastIdleEvent.get(event.sessionId)?.cursorState ?? {},
            })
            cancelTimer(event.sessionId)
            const sessionId = event.sessionId
            const transcriptPath = event.parentTranscriptPath
            const timer = setTimeout(() => {
              idleTimers.delete(sessionId)
              void (async () => {
                const decision =
                  transcriptPath !== undefined
                    ? await decideIdleSpawn(sessionId, transcriptPath)
                    : { skip: false as const }
                if (decision.skip) {
                  ctx.logger.info(
                    `memory-logger idle skip ${sessionId} (delta below minIdleDeltaLines=${minIdleDeltaLines})`,
                  )
                  return
                }
                fireMemoryLogger(sessionId, 'idle')
              })()
            }, idleMs)
            idleTimers.set(sessionId, timer)
            if (
              event.parentTranscriptPath !== undefined &&
              (await shouldTripBufferCeiling(sessionId, event.parentTranscriptPath))
            ) {
              ctx.logger.info(`buffer-ceiling trip ${sessionId} bufferBytes=${bufferBytes}`)
              cancelTimer(sessionId)
              fireMemoryLogger(sessionId, 'buffer-trip')
            }
          },
          'session.turn.start': async (event) => {
            if (event.retrievalContext === undefined) return
            try {
              let injectedState = injectedMemory.get(event.sessionId)
              if (injectedState === undefined) {
                injectedState = new Map()
                injectedMemory.set(event.sessionId, injectedState)
              }
              event.retrievalContext.results = await renderVectorTurnMemory(
                event,
                ctx.config.injectionBudgetBytes,
                injectedState,
                deps,
                ctx.logger,
              )
            } catch (err) {
              ctx.logger.error(`vector-retrieval failed: ${err instanceof Error ? err.message : String(err)}`)
            }
          },
          // The memory-logger spawn is intentionally detached (`void`) instead
          // of awaited. The channel router calls `tearDownLive` synchronously
          // inside `ensureLive`'s stale-rollover path (router.ts:718), and
          // `tearDownLive` awaits `fireSessionEnd` which awaits this hook. An
          // awaited memory-logger spawn here would block new-session creation
          // for the full subagent runtime — observed as 22+ seconds of channel
          // silence on a 22 KB transcript before the new session even starts
          // its cold-start chain.
          //
          // Safety: `fireMemoryLogger` captures the source synchronously from
          // `lastIdleEvent` (see comment above), so the `delete` calls below
          // cannot race with the chained spawn. `spawnChain` still serializes
          // memory-logger fires per agentDir — the detached promise is queued
          // onto the chain before this hook returns, so a subsequent fire from
          // the new session (idle, buffer-trip, or session-end) waits for the
          // session-end spawn to settle before running.
          //
          // The only durability tradeoff: if the agent process dies between
          // this hook returning and `spawnChain` settling, the session-end
          // memory-logger fire is lost (its transcript fragments don't make
          // it into today's daily stream). This is already true for the idle
          // and buffer-trip paths, which also don't wait for extraction.
          // Session JSONLs are force-committed elsewhere, so no
          // user-visible transcript is lost — only the LLM-distilled stream
          // fragments for the final batch.
          'session.end': (event) => {
            // Dedup state is populated for every vector turn (subagents included),
            // so it must be cleared before the subagent-origin early-return below.
            injectedMemory.delete(event.sessionId)
            if (event.origin?.kind === 'subagent') return
            cancelTimer(event.sessionId)
            const sessionId = event.sessionId
            // The skip path detaches via `void (async () => …)()` because
            // readSize requires an await. fireMemoryLogger itself captures its
            // source synchronously from `lastIdleEvent` (see fireMemoryLogger
            // comment block), so the `lastIdleEvent.delete` that follows can
            // never race with the chained spawn. The bookkeeping deletes are
            // dispatched alongside (not blocking the hook return) to preserve the
            // "session.end returns synchronously"
            // contract that the channel router's tearDownLive path depends on
            // (see the comment block above this hook).
            void (async () => {
              const last = lastIdleEvent.get(sessionId)
              let skip = false
              if (last?.parentTranscriptPath !== undefined) {
                // Trust only a REAL drained watermark, not the buffer-ceiling
                // seed — otherwise a session whose prefix was seeded but never
                // logged would skip its final sweep and lose that prefix.
                const baseline = bytesAtLastSpawn.get(sessionId)
                if (baseline !== undefined && baseline > 0) {
                  const currentSize = await readSize(last.parentTranscriptPath)
                  if (currentSize === baseline) {
                    try {
                      const checkpoint = await readLatestWatermark(streamsDir(ctx.agentDir), sessionId)
                      const raw = await readFile(last.parentTranscriptPath, 'utf8')
                      const tail: unknown = JSON.parse(raw.trimEnd().split('\n').at(-1) ?? 'null')
                      if (
                        checkpoint !== null &&
                        typeof tail === 'object' &&
                        tail !== null &&
                        'id' in tail &&
                        tail.id === checkpoint
                      ) {
                        ctx.logger.info(
                          `memory-logger session-end skip ${sessionId} (no new bytes since last spawn at ${baseline})`,
                        )
                        skip = true
                      }
                    } catch {
                      ctx.logger.warn(`memory-logger ${sessionId} final checkpoint unconfirmed; keeping final sweep`)
                    }
                  }
                }
              }
              if (!skip) fireMemoryLogger(sessionId, 'session-end')
              lastIdleEvent.delete(sessionId)
              bytesAtLastRun.delete(sessionId)
              bytesAtLastSpawn.delete(sessionId)
              linesAtLastRun.delete(sessionId)
            })()
          },
        },
        ...(ambientQueue ? { onDispose: () => ambientQueue.dispose() } : {}),
        doctorChecks: {
          'dir-writable': {
            description: 'memory/topics/ exists and is writable',
            run: async (dctx) => {
              const dir = topicsDir(dctx.agentDir)
              try {
                await access(dir, fsConstants.W_OK)
                return { status: 'ok', message: `${dir} writable` }
              } catch {
                try {
                  await mkdir(dir, { recursive: true })
                  return { status: 'ok', message: `created ${dir}` }
                } catch {
                  return {
                    status: 'error',
                    message: `${dir} is missing and could not be created`,
                    fix: {
                      description: 'Create memory/topics/ in the agent folder or fix its permissions on the host.',
                    },
                  }
                }
              }
            },
          },
          'daily-stream-current': {
            description: "today's daily stream file exists",
            run: async (dctx) => {
              const today = new Date().toISOString().slice(0, 10)
              const rel = join('memory', 'streams', `${today}.jsonl`)
              const abs = streamFilePath(dctx.agentDir, today)
              if (existsSync(abs)) return { status: 'ok', message: `${rel} present` }
              return {
                status: 'warning',
                message: `${rel} missing`,
                fix: {
                  description: `Create empty ${rel} so memory-logger has a target.`,
                  apply: async () => {
                    await mkdir(streamsDir(dctx.agentDir), { recursive: true })
                    await writeFile(abs, '', 'utf8')
                    return { summary: `created ${rel}`, changedPaths: [rel] }
                  },
                },
              }
            },
          },
          'pre-shard-backup-age': {
            description: 'Warn when pre-shard backup is older than 30 days',
            run: async (dctx) => {
              const backupPath = preShardBackupPath(dctx.agentDir)
              let s
              try {
                s = await stat(backupPath)
              } catch {
                return { status: 'ok', message: 'no pre-shard backup present' }
              }
              const ageDays = (Date.now() - s.mtimeMs) / 86_400_000
              if (ageDays > 30) {
                return {
                  status: 'warning',
                  message: `pre-shard backup is ${Math.round(ageDays)} days old; safe to delete if migration is verified`,
                  fix: {
                    description: 'Delete the pre-shard backup file',
                    apply: async () => {
                      await unlink(backupPath)
                      return {
                        summary: 'deleted pre-shard backup',
                        changedPaths: [join('memory', 'MEMORY.md.pre-shard.bak')],
                      }
                    },
                  },
                }
              }
              return {
                status: 'ok',
                message: `pre-shard backup is ${Math.round(ageDays)} days old (under 30-day threshold)`,
              }
            },
          },
          'dreaming-current': {
            description: 'dreaming keeps up with new memory fragments',
            run: async (dctx) =>
              runDreamingDoctor(dctx.agentDir, { schedule: dreamingSchedule, backoff: dreamingBackoff }),
          },
          'vector-index': {
            description: 'vector index is available and consistent with memory',
            run: async (dctx) => runVectorIndexDoctor(dctx.agentDir),
          },
        },
      }
    },
  })
}

export default createMemoryPlugin()

export function createMemoryPluginForTests(overrides: Partial<MemoryPluginDeps> = {}) {
  return createMemoryPlugin({ ...defaultDeps, ...overrides })
}

// Provenance only: it routes the distiller to the chat's model override, while
// the `system` origin keeps execution authority.
function channelOriginOf(where: FragmentProvenance): SessionOrigin {
  return {
    kind: 'channel',
    adapter: where.adapter as Extract<SessionOrigin, { kind: 'channel' }>['adapter'],
    workspace: where.workspace,
    chat: where.chat,
    thread: where.thread ?? null,
    ...(where.parentChat !== undefined ? { parentChat: where.parentChat } : {}),
  }
}

function unreadSource(event: ChannelMessageUnreadEvent): string {
  return ['channel', event.adapter, event.workspace, event.chat, ...(event.thread ? [event.thread] : [])].join(':')
}

function unreadProvenance(event: ChannelMessageUnreadEvent): FragmentProvenance {
  const where: FragmentProvenance = {
    adapter: event.adapter,
    workspace: event.workspace,
    chat: event.chat,
    thread: event.thread,
  }
  const workspaceName = sanitizeProvenanceName(event.workspaceName)
  const chatName = sanitizeProvenanceName(event.chatName)
  const parentChatName = sanitizeProvenanceName(event.parentChatName)
  if (workspaceName !== undefined) where.workspaceName = workspaceName
  if (chatName !== undefined) where.chatName = chatName
  if (event.parentChat !== undefined) where.parentChat = event.parentChat
  if (parentChatName !== undefined) where.parentChatName = parentChatName
  return where
}

async function readSize(path: string): Promise<number> {
  try {
    const s = await stat(path)
    return s.size
  } catch {
    return 0
  }
}

async function readLineCount(path: string): Promise<number> {
  try {
    const buf = await readFile(path)
    if (buf.length === 0) return 0
    let count = 0
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) count++
    }
    if (buf[buf.length - 1] !== 0x0a) count++
    return count
  } catch {
    return 0
  }
}
