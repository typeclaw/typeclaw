import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { join } from 'node:path'

import type { PermissionService } from '@/permissions/permissions'
import { ensureSessionTmpDir } from '@/sandbox'
import type { Stream } from '@/stream'

import type { LiveSubagentRegistry } from './live-subagents'
import type { SessionOrigin } from './session-origin'
import type { BackgroundBashCompletion } from './subagent-completion-reminder'

// A background job is a background child in the live subagent registry, so the
// existing `subagent.completed` delivery (TUI server, channel router, cron and
// subagent drains), session pinning, and `subagent_cancel` all cover it.
export type BackgroundBashWiring = {
  liveRegistry: LiveSubagentRegistry
  stream: Stream
}

export const BACKGROUND_BASH_SUBAGENT_NAME = 'bash'
export const BACKGROUND_BASH_LOG_LIMIT_BYTES = 10 * 1024 * 1024
const OUTPUT_TAIL_CHARS = 4000

export const RUN_IN_BACKGROUND_DESCRIPTION =
  'Run the command in the background and return a task id at once. Output goes to a log file under /tmp; ' +
  'a system reminder with the exit code and output tail arrives when the process exits, so do not poll or sleep. ' +
  'Use it for builds, test suites, installs, dev servers, and watchers.'

type BackgroundExec = {
  started: () => void
  onData: (chunk: Buffer) => void
  exitCode?: number
}

const backgroundExecStore = new AsyncLocalStorage<BackgroundExec>()

// The pipeline's spawn point (the bash operation) reports here: the first exec
// means every guard and the sandbox setup passed, so the job is really running.
export function currentBackgroundBashExec(): BackgroundExec | undefined {
  return backgroundExecStore.getStore()
}

type BashResultLike = { content: readonly unknown[] }

export type StartBackgroundBashInput = {
  wiring: BackgroundBashWiring
  sessionId: string
  command: string
  origin: SessionOrigin | undefined
  permissions: PermissionService | undefined
  timeoutSeconds?: number
  // The calling turn's signal stops a launch that has not spawned yet, so a
  // session torn down mid-setup never leaves an untracked job behind.
  callerSignal?: AbortSignal
  // Runs the full foreground bash pipeline (guards, sandbox, hooks, redaction)
  // under the job's own signal, so the process outlives the turn that started it.
  run: (signal: AbortSignal) => Promise<BashResultLike>
  now?: () => number
}

export async function startBackgroundBash(input: StartBackgroundBashInput): Promise<{
  content: { type: 'text'; text: string }[]
  details: { taskId: string; logPath: string }
}> {
  const now = input.now ?? Date.now
  const taskId = `bash_${randomUUID().slice(0, 8)}`
  const logName = `${taskId}.log`
  const logPath = `/tmp/${logName}`
  const log = openBoundedLog(join(await ensureSessionTmpDir(input.sessionId), logName))
  const controller = new AbortController()
  const abortLaunch = (): void => controller.abort()
  if (input.callerSignal?.aborted === true) controller.abort()
  input.callerSignal?.addEventListener('abort', abortLaunch, { once: true })
  let markStarted = (): void => {}
  const started = new Promise<'started'>((resolve) => {
    markStarted = () => resolve('started')
  })
  const exec: BackgroundExec = { started: () => markStarted(), onData: (chunk) => log.write(chunk) }
  const startedAt = now()
  const outcome = backgroundExecStore
    .run(exec, () => input.run(controller.signal))
    .then(
      (result) => ({ ok: true as const, text: resultText(result) }),
      (error: unknown) => ({ ok: false as const, error }),
    )

  // A guard block or sandbox failure settles before anything spawns; report it
  // on this call exactly as foreground bash would.
  const first = await Promise.race([started, outcome])
  input.callerSignal?.removeEventListener('abort', abortLaunch)
  if (first !== 'started') {
    await log.close()
    if (first.ok) return { content: [{ type: 'text', text: first.text }], details: { taskId, logPath } }
    throw first.error
  }

  const origin = input.origin
  const spawnedByRole = input.permissions?.resolveRole(origin)
  const channelKey =
    origin?.kind === 'channel'
      ? { adapter: origin.adapter, workspace: origin.workspace, chat: origin.chat, thread: origin.thread }
      : undefined
  const command = input.command
  const { liveRegistry, stream } = input.wiring
  liveRegistry.register({
    taskId,
    sessionId: taskId,
    subagentName: BACKGROUND_BASH_SUBAGENT_NAME,
    parentSessionId: input.sessionId,
    ...(channelKey !== undefined ? { channelKey } : {}),
    ...(spawnedByRole !== undefined ? { spawnedByRole } : {}),
    background: true,
    backgroundBash: { command, logPath },
    startedAt,
    // Drains wait at least this long before abandoning the job.
    ...(input.timeoutSeconds !== undefined ? { timeoutMs: input.timeoutSeconds * 1000 } : {}),
    status: 'running',
    abort: async () => controller.abort(),
  })

  void outcome.then(async (settled) => {
    await log.close()
    const durationMs = now() - startedAt
    const exitCode = exec.exitCode
    const output = tail(settled.ok ? settled.text : errorText(settled.error))
    const error = settled.ok
      ? undefined
      : exitCode !== undefined
        ? `exited with code ${exitCode}`
        : controller.signal.aborted
          ? 'stopped before it exited'
          : 'ended without an exit code'
    const won = liveRegistry.recordCompletionIfRunning(taskId, {
      ok: settled.ok,
      durationMs,
      finalMessage: output,
      ...(error !== undefined ? { error } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    })
    liveRegistry.release(taskId)
    if (!won) return
    const backgroundBash: BackgroundBashCompletion = {
      command,
      logPath,
      output,
      ...(exitCode !== undefined ? { exitCode } : {}),
    }
    stream.publish({
      target: { kind: 'broadcast' },
      payload: {
        kind: 'subagent.completed',
        taskId,
        subagent: BACKGROUND_BASH_SUBAGENT_NAME,
        parentSessionId: input.sessionId,
        ok: settled.ok,
        durationMs,
        ...(error !== undefined ? { error } : {}),
        backgroundBash,
        ...(channelKey !== undefined ? { channelKey } : {}),
      },
    })
  })

  return {
    content: [
      {
        type: 'text',
        text:
          `Started in the background as ${taskId}. Output is written to ${logPath} (read or tail it; capped at ` +
          `${BACKGROUND_BASH_LOG_LIMIT_BYTES / (1024 * 1024)} MB). A system reminder with the exit code and output ` +
          `tail arrives when it exits, so do not poll or sleep. Stop it early with subagent_cancel({ task_id: ` +
          `"${taskId}" }) where that tool is available; it is stopped when this session ends.`,
      },
    ],
    details: { taskId, logPath },
  }
}

// Session end kills the session's still-running jobs; each one's completion
// then settles and reports through the normal path.
export function stopBackgroundBash(liveRegistry: LiveSubagentRegistry, sessionId: string): void {
  for (const child of liveRegistry.list({ parentSessionId: sessionId })) {
    if (child.backgroundBash === undefined || child.status !== 'running') continue
    void child.abort().catch(() => {})
  }
}

function openBoundedLog(path: string): { write: (chunk: Buffer) => void; close: () => Promise<void> } {
  const file = createWriteStream(path, { flags: 'w', mode: 0o600 })
  // A log write failure must never fail the job; the completion still reports.
  file.on('error', (error) => console.warn(`[bash] background log ${path}: ${error.message}`))
  let written = 0
  let capped = false
  // Only whole lines reach the file, so the cap never leaves a credential split
  // into a fragment the redactors would not recognize when the log is read back.
  // The unfinished tail waits here; it is bounded by the cap check below.
  let pending: Buffer = Buffer.alloc(0)
  return {
    write: (chunk) => {
      if (capped) return
      const data = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
      const room = BACKGROUND_BASH_LOG_LIMIT_BYTES - written
      if (data.length <= room) {
        const end = data.lastIndexOf(0x0a) + 1
        file.write(data.subarray(0, end))
        written += end
        pending = data.subarray(end)
        return
      }
      const end = room > 0 ? data.lastIndexOf(0x0a, room - 1) + 1 : 0
      file.write(data.subarray(0, end))
      file.write(`[log capped at ${BACKGROUND_BASH_LOG_LIMIT_BYTES} bytes; later output was dropped]\n`)
      pending = Buffer.alloc(0)
      capped = true
    },
    close: () =>
      new Promise((resolve) => {
        if (!capped && pending.length > 0) file.write(pending)
        if (file.closed) resolve()
        else file.end(() => resolve())
      }),
  }
}

function resultText(result: BashResultLike): string {
  return result.content
    .flatMap((part) =>
      typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text'
        ? [String((part as { text?: unknown }).text ?? '')]
        : [],
    )
    .join('\n')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tail(text: string): string {
  return text.length <= OUTPUT_TAIL_CHARS ? text : `[...]\n${text.slice(-OUTPUT_TAIL_CHARS)}`
}
