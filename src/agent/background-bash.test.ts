import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createPermissionService } from '@/permissions/permissions'
import { createHookBus } from '@/plugin'
import { buildSandboxedCommand, sessionTmpDir } from '@/sandbox'
import { createStream, type Stream } from '@/stream'
import { rmTempDir } from '@/test-helpers/rm-temp-dir'

import { BACKGROUND_BASH_LOG_LIMIT_BYTES, stopBackgroundBash } from './background-bash'
import { LiveSubagentRegistry } from './live-subagents'
import { defaultBuiltinPiToolDefinitions, wrapBuiltinToolDefinition } from './plugin-tools'
import type { SessionOrigin } from './session-origin'
import {
  parseSubagentCompletedPayload,
  renderSubagentCompletionReminder,
  type SubagentCompletedPayload,
} from './subagent-completion-reminder'
import { beginSubagentDrainWatch, runSubagentDrain } from './subagent-drain'

const cleanup: string[] = []

afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rmTempDir(dir)
})

// Runs the command as given on the host so the test exercises the real pi bash
// pipeline without bwrap, the same seam the other wrapper tests use.
const passthroughBoundary = {
  ensureAvailable: async () => {},
  resolveProcStrategy: async () => ({ strategy: 'proc-bind' as const }),
  resolveRuntime: async () => ({ env: {}, mounts: [] }),
  buildCommand(command: string, options: Parameters<typeof buildSandboxedCommand>[1]) {
    return { ...buildSandboxedCommand(command, options), commandString: command }
  },
}

async function setup(options: { withPermissions?: boolean; withWiring?: boolean } = {}) {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'typeclaw-bg-bash-'))
  const sessionId = `bg-bash-${randomUUID()}`
  cleanup.push(agentDir, sessionTmpDir(sessionId))
  const stream = createStream()
  const liveRegistry = new LiveSubagentRegistry()
  const builtin = defaultBuiltinPiToolDefinitions(agentDir).find((tool) => tool.name === 'bash')
  if (builtin === undefined) throw new Error('bash tool definition not found')
  const origin: SessionOrigin = { kind: 'tui', sessionId }
  const bash = wrapBuiltinToolDefinition(builtin, {
    agentDir,
    sessionId,
    hooks: createHookBus(),
    getOrigin: () => origin,
    ...(options.withPermissions === false ? {} : { permissions: createPermissionService() }),
    bashSandboxBoundary: passthroughBoundary,
    ...(options.withWiring === false ? {} : { backgroundBash: { liveRegistry, stream } }),
  })
  const run = (params: Record<string, unknown>, signal?: AbortSignal) =>
    bash.execute('call', params as never, signal, undefined, {} as never)
  return { agentDir, sessionId, stream, liveRegistry, run }
}

function nextCompletion(stream: Stream): Promise<SubagentCompletedPayload> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error('no completion within 10s'))
    }, 10_000)
    const unsubscribe = stream.subscribe({ target: { kind: 'broadcast' } }, (msg) => {
      const parsed = parseSubagentCompletedPayload(msg.payload)
      if (parsed === null) return
      clearTimeout(timer)
      unsubscribe()
      resolve(parsed)
    })
  })
}

function gatedCommand(gate: string, tail: string): string {
  return `echo started; while [ ! -e ${JSON.stringify(gate)} ]; do sleep 0.05; done; ${tail}`
}

describe('bash run_in_background', () => {
  test('returns a task id while the process runs, then publishes its exit code and output tail', async () => {
    // given a command that keeps running until the test opens its gate
    const { agentDir, sessionId, stream, liveRegistry, run } = await setup()
    const gate = path.join(agentDir, 'gate')

    // when it starts in the background
    const result = await run({ command: gatedCommand(gate, 'echo finished; exit 3'), run_in_background: true })

    // then the call returns a handle while the job is still running
    const { taskId, logPath } = result.details as { taskId: string; logPath: string }
    expect(liveRegistry.get(taskId)).toMatchObject({ status: 'running', background: true, parentSessionId: sessionId })
    expect(logPath).toBe(`/tmp/${taskId}.log`)

    // when the process exits
    const completion = nextCompletion(stream)
    await writeFile(gate, '')
    const payload = await completion

    // then the completion carries the exit code and output, and the log holds the full stream
    expect(payload).toMatchObject({ taskId, parentSessionId: sessionId, ok: false, error: 'exited with code 3' })
    expect(payload.backgroundBash?.exitCode).toBe(3)
    expect(payload.backgroundBash?.output).toContain('finished')
    expect(liveRegistry.get(taskId)?.status).toBe('failed')
    expect(await readFile(path.join(sessionTmpDir(sessionId), `${taskId}.log`), 'utf8')).toBe('started\nfinished\n')
    const reminder = renderSubagentCompletionReminder(payload)
    expect(reminder).toContain(`Background bash ${taskId} exited with code 3`)
    expect(reminder).toContain('finished')
  })

  test('runs in the call cwd', async () => {
    // given a checkout folder inside the agent folder
    const { agentDir, stream, run } = await setup()
    await mkdir(path.join(agentDir, 'repo'))

    // when a background command runs with that cwd
    const completion = nextCompletion(stream)
    await run({ command: 'touch here', cwd: 'repo', run_in_background: true })

    // then it ran there
    expect(await completion).toMatchObject({ ok: true })
    expect((await stat(path.join(agentDir, 'repo', 'here'))).isFile()).toBe(true)
  })

  test('a call that fails before spawning reports on the call itself and registers nothing', async () => {
    // given a session whose bash has no permission service, so the pipeline refuses before spawn
    const { liveRegistry, run } = await setup({ withPermissions: false })

    // when the command is started in the background
    const outcome = run({ command: 'echo never', run_in_background: true })

    // then the refusal surfaces on this call and no job exists
    await expect(outcome).rejects.toThrow('no permission service')
    expect(liveRegistry.list()).toEqual([])
  })

  test('a launch whose calling turn is aborted before spawn never starts a job', async () => {
    const { liveRegistry, run } = await setup()

    await expect(run({ command: 'echo never', run_in_background: true }, AbortSignal.abort())).rejects.toThrow()
    expect(liveRegistry.list()).toEqual([])
  })

  test('registers an explicit timeout so drains wait for it instead of their default ceiling', async () => {
    const { stream, liveRegistry, run } = await setup()
    const completion = nextCompletion(stream)

    const result = await run({ command: 'true', timeout: 1200, run_in_background: true })

    const { taskId } = result.details as { taskId: string }
    expect(liveRegistry.get(taskId)?.timeoutMs).toBe(1_200_000)
    await completion
  })

  test('refuses run_in_background in a session that cannot deliver completions, but foreground still runs', async () => {
    const { run } = await setup({ withWiring: false })

    await expect(run({ command: 'echo hi', run_in_background: true })).rejects.toThrow(
      'run_in_background is not available',
    )
    expect(await run({ command: 'echo hi', run_in_background: false })).toMatchObject({
      content: [{ type: 'text', text: 'hi\n' }],
    })
  })

  test('session end kills a running job and reports it without an exit code', async () => {
    // given a job that never exits on its own
    const { sessionId, stream, liveRegistry, run } = await setup()
    const result = await run({ command: 'while :; do sleep 0.05; done', run_in_background: true })
    const { taskId } = result.details as { taskId: string }

    // when the session ends
    const completion = nextCompletion(stream)
    stopBackgroundBash(liveRegistry, sessionId)

    // then the job is stopped and reported
    const payload = await completion
    expect(payload).toMatchObject({ taskId, ok: false, error: 'stopped before it exited' })
    expect(payload.backgroundBash?.exitCode).toBeUndefined()
  })

  test('caps the log file at a line boundary and drops later output', async () => {
    // given a command that prints well past the cap in 1,000-byte lines, which do not divide the cap
    const { sessionId, stream, run } = await setup()
    const completion = nextCompletion(stream)
    const lines = Math.ceil(BACKGROUND_BASH_LOG_LIMIT_BYTES / 1000) + 4
    const result = await run({
      command: `yes "$(head -c 999 /dev/zero | tr '\\0' a)" | head -n ${lines}`,
      run_in_background: true,
    })
    const { taskId } = result.details as { taskId: string }
    expect((await completion).backgroundBash?.exitCode).toBe(0)

    // then every kept line is whole, so no line was cut mid-way
    const log = await readFile(path.join(sessionTmpDir(sessionId), `${taskId}.log`), 'utf8')
    const [body, marker] = log.split('[log capped at')
    expect(marker).toBeDefined()
    expect(body).toEndWith('\n')
    const kept = body!.slice(0, -1).split('\n')
    expect(kept.length).toBeGreaterThan(1000)
    expect(kept.every((line) => line === 'a'.repeat(999))).toBe(true)
    expect(log).toEndWith(`\n[log capped at ${BACKGROUND_BASH_LOG_LIMIT_BYTES} bytes; later output was dropped]\n`)
    expect((await stat(path.join(sessionTmpDir(sessionId), `${taskId}.log`))).size).toBeLessThan(
      BACKGROUND_BASH_LOG_LIMIT_BYTES + 200,
    )
  })

  test('the subagent and cron drain waits for the job and prompts with its result', async () => {
    // given a background job and a drain watching the session, as the cron consumer and subagent runner do
    const { agentDir, sessionId, stream, liveRegistry, run } = await setup()
    const gate = path.join(agentDir, 'gate')
    const drain = { stream, sessionId, liveRegistry }
    const watch = beginSubagentDrainWatch(drain)
    await run({ command: gatedCommand(gate, 'echo built'), run_in_background: true })

    // when the drain runs and the job then finishes
    const prompts: string[] = []
    const drained = runSubagentDrain(watch, { drain, prompt: async (text) => void prompts.push(text) })
    await writeFile(gate, '')
    await drained

    // then exactly one reminder with the job's result was delivered
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('exited with code 0')
    expect(prompts[0]).toContain('built')
  })
})
