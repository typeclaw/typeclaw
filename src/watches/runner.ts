import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { z } from 'zod'

import { buildInternalGuards } from '@/agent/guards'
import {
  buildBuiltinPiToolOverrides,
  resetSharedLoopGuardSession,
  type BashSandboxBoundary,
} from '@/agent/plugin-tools'
import type { SessionOrigin } from '@/agent/session-origin'
import { SPILLED_TEXT_DETAILS_KEY } from '@/bundled-plugins/tool-result-cap/spill'
import type { GithubTokenBridge } from '@/channels/github-token-bridge'
import { CORE_PERMISSIONS, type PermissionService } from '@/permissions'
import type { HookBus } from '@/plugin'
import { canSeePrivateSurface, shellQuote } from '@/sandbox'

import { createWatchGithubCredentialResolver } from './github-credential'
import { bundledProbes } from './probes'
import { watchOrigin, withWatchDirectory, type WatchRecord } from './store'
import type { BundledProbe, BundledProbeContext } from './types'
import { MEMORY_STDERR_BYTES, MEMORY_TAIL_BYTES, parseProbeOutput, type ProbeResult } from './verdict'

export type ProbeCommand = {
  command: string
  cwd?: string
  origin: SessionOrigin
  // Also the sandbox's per-session directory name, so it must be path-safe.
  sessionId: string
  // Exported before the command runs; `undefined` unsets the variable.
  env?: Record<string, string | undefined>
  // Shell consumer for stdout; the default keeps the last 8 KiB.
  capture?: string
  stderrBytes?: number
}

// One pipe consumer hashes every byte while retaining a bounded tail. A
// second consumer via mkfifo would not work with Git Bash on Windows.
const diffCapture = `${shellQuote(process.execPath)} -e ${shellQuote(`
const hash = new Bun.CryptoHasher('sha256')
let tail = Buffer.alloc(0)
for await (const chunk of Bun.stdin.stream()) {
  hash.update(chunk)
  tail = Buffer.concat([tail, chunk.subarray(-8192)]).subarray(-8192)
}
process.stdout.write(hash.digest('hex') + '\\n')
process.stdout.write(tail)
`)}`

// Memory-mode stdout is cut to its newest MEMORY_TAIL_BYTES on raw bytes,
// before redaction or display capping can change lengths, and a line the cut
// split is dropped here rather than guessed at later.
const memoryCapture = `${shellQuote(process.execPath)} -e ${shellQuote(`
const max = ${MEMORY_TAIL_BYTES}
let tail = Buffer.alloc(0)
for await (const chunk of Bun.stdin.stream()) {
  tail = Buffer.concat([tail, chunk]).subarray(-(max + 1))
}
// Only longer output keeps the extra byte; its first line then began before
// the window: a cut item, or empty when the extra byte is a newline.
if (tail.length > max) {
  const newline = tail.indexOf(10)
  tail = newline < 0 ? Buffer.alloc(0) : tail.subarray(newline + 1)
}
process.stdout.write(tail)
`)}`

export class ProbeRegistry {
  private entries = new Map<string, BundledProbe>()
  register<P>(probe: BundledProbe<P>) {
    if (this.entries.has(probe.kind)) throw new Error(`Duplicate bundled probe: ${probe.kind}`)
    this.entries.set(probe.kind, {
      ...probe,
      describe: (raw) => probe.describe(probe.parseParams(raw)),
      run: (ctx) => probe.run({ ...ctx, params: probe.parseParams(ctx.params) }),
    })
  }
  get(kind: string) {
    const entry = this.entries.get(kind)
    if (!entry) throw new Error(`Unknown bundled probe: ${kind}`)
    return entry
  }
}
export function createBundledProbeRegistry(): ProbeRegistry {
  const registry = new ProbeRegistry()
  for (const probe of bundledProbes) registry.register(probe)
  return registry
}

export function createProbeRunner(
  agentDir: string,
  permissions: PermissionService,
  hooks: () => HookBus,
  github: GithubTokenBridge,
  registry: ProbeRegistry,
  bashSandboxBoundary?: BashSandboxBoundary,
) {
  // Roles that cannot see the private surface have workspace/ masked in the
  // sandbox, so their state lives in the guest-visible public/ zone instead.
  const privateRoot = join(agentDir, 'workspace', '.typeclaw-watches')
  const publicRoot = join(agentDir, 'public', '.typeclaw-watches')
  const resolveGithubCredential = createWatchGithubCredentialResolver(agentDir, permissions, github)
  // Runs one unattended command through the same sandboxed, hook-guarded bash
  // tool a model session gets, so its reach is the origin role's reach.
  async function exec(
    { command, cwd, origin, sessionId, env = {}, capture = 'tail -c 8192', stderrBytes = 8192 }: ProbeCommand,
    signal: AbortSignal,
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    const marker = crypto.randomUUID()
    const bash = buildBuiltinPiToolOverrides({
      bashCwd: cwd === undefined ? undefined : resolve(agentDir, cwd),
      bashSandboxBoundary,
      agentDir,
      sessionId,
      hooks: hooks(),
      getOrigin: () => origin,
      getGithubSelf: github.getSelf,
      permissions,
      guards: buildInternalGuards(agentDir),
      frameBashOutput: (body) =>
        [
          ...Object.entries(env).map(([name, value]) =>
            value === undefined ? `unset ${name}` : `export ${name}=${shellQuote(value)}`,
          ),
          'err=$(mktemp) || exit 1',
          `trap 'rm -f -- "$err"' EXIT`,
          `printf '%s\\n' '${marker}'`,
          `bash -c ${shellQuote(body)} 2> "$err" | ${capture}`,
          'status=("${PIPESTATUS[@]}")',
          'test "${status[1]}" = 0 || exit 1',
          `printf '\\n%s\\n' '${marker}'`,
          `tail -c ${stderrBytes} -- "$err"`,
          `printf '\\n%s\\n%s\\n' '${marker}' "\${status[0]}"`,
        ].join('\n'),
    }).find((t) => t.name === 'bash')
    if (!bash) throw new Error('Sandboxed bash unavailable')
    // Each scheduled tick is a new turn; intentional polls are not agent loops.
    resetSharedLoopGuardSession(sessionId)
    // Pi's bash definition disables session metadata, so it needs no live
    // ExtensionContext. Only the wrapped builtin (not arbitrary tools) is invoked here.
    const result = await bash.execute(
      marker,
      { command, timeout: 120 },
      signal,
      undefined,
      {} as Parameters<typeof bash.execute>[4],
    )
    signal.throwIfAborted()
    // Display capping may spill the middle of a long frame; the cap keeps the
    // complete redacted text in details, so parse that whenever it exists. A
    // frame cut even there loses its end markers and fails the run instead
    // of silently dropping records.
    const retained = isRecord(result.details) ? result.details[SPILLED_TEXT_DETAILS_KEY] : undefined
    const text = result.content
      .flatMap((c, i) => {
        if (c.type !== 'text') return []
        const full = isRecord(retained) ? retained[i] : undefined
        return [typeof full === 'string' ? full : c.text]
      })
      .join('\n')
    const { stdout, stderr, code } = parseProbeFrame(text, marker)
    return { stdout: stdout.slice(1, -1), stderr, code }
  }
  return {
    resolveGithubCredential,
    exec,
    async cleanup(id: string) {
      const clear = (root: string) =>
        withWatchDirectory(root, false, (parent) => rm(join(parent, id), { recursive: true, force: true })).catch(
          (err: unknown) => {
            if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err
          },
        )
      await clear(privateRoot)
      // Any role can write public/, so a planted entry there must not fail
      // cleanup: the service awaits it for every ended watch before starting.
      await clear(publicRoot).catch((err: unknown) =>
        console.warn(`[watches] ${id}: could not clear public scratch: ${err instanceof Error ? err.message : err}`),
      )
    },
    async run(w: WatchRecord, signal: AbortSignal): Promise<ProbeResult> {
      const origin = watchOrigin(w)
      if (w.wakeTarget.kind === 'channel') {
        // An unattended command cannot retain a human's old authority or
        // gain their new one. Custom role bags need not form a strict tower.
        const { key, requester, room } = w.wakeTarget
        const channel = {
          kind: 'channel',
          ...key,
          parentChat: room?.parentChat,
          lastInboundAuthorId: requester.authorId,
          lastInboundAuthorAdapter: requester.authorAdapter,
        } as const
        const current = permissions.describe(channel)
        const original = permissions.permissionsForRole(w.createdByRole)
        if (!original || !original.every((p) => current.permissions.includes(p))) {
          if (!original || !current.permissions.every((p) => original.includes(p)))
            throw new Error('Watch requester permissions changed; cancel and recreate the watch.')
          origin.scheduledByRole = current.role
        }
      }
      if (!permissions.has(origin, CORE_PERMISSIONS.watchCreate))
        throw new Error('Denied by watch.create; the creator no longer has this permission.')
      signal.throwIfAborted()
      if ('bundled' in w.probe) {
        const selfLogin = github.getSelf()?.login
        const ctx: BundledProbeContext<unknown> = {
          params: w.probe.target,
          state: w.state,
          lastRunAt: w.lastRunAt,
          startedAt: w.createdAt,
          ...(selfLogin === undefined ? {} : { selfLogin }),
          resolveTokenForRepo: (repo) => resolveGithubCredential(origin, repo),
          signal,
          fetch,
        }
        const result = await registry.get(w.probe.bundled).run(ctx)
        signal.throwIfAborted()
        return { ...result, state: z.json().parse(result.state) }
      }
      const dir = join(canSeePrivateSurface(permissions, origin) ? privateRoot : publicRoot, w.id)
      await withWatchDirectory(dir, true, async () => {})
      signal.throwIfAborted()
      const {
        stdout: output,
        stderr,
        code,
      } = await exec(
        {
          command: w.probe.command,
          ...(w.probe.cwd === undefined ? {} : { cwd: w.probe.cwd }),
          origin,
          // The sandbox uses the session ID as a directory name; the cron job
          // ID is provenance and deliberately retains its namespaced spelling.
          sessionId: `watch-${w.id}`,
          env: {
            TYPECLAW_WATCH_ID: w.id,
            TYPECLAW_WATCH_STATE_DIR: dir,
            TYPECLAW_WATCH_LAST_RUN_AT: w.lastRunAt === undefined ? undefined : new Date(w.lastRunAt).toISOString(),
          },
          capture: w.mode === 'diff' ? diffCapture : w.mode === 'memory' ? memoryCapture : 'tail -c 8192',
          // A memory frame must stay under the bash result cap, so its stderr is short.
          stderrBytes: w.mode === 'memory' ? MEMORY_STDERR_BYTES : 8192,
        },
        signal,
      )
      const separator = w.mode === 'diff' ? output.indexOf('\n') : -1
      return parseProbeOutput(
        code,
        output.slice(separator + 1),
        stderr.trim(),
        w.mode,
        w.state,
        separator < 0 ? undefined : output.slice(0, separator),
      )
    },
  }
}

// The frame ends with the third marker, a newline, the exit status and a final
// newline. A frame cut anywhere before that final newline (an empty or partial
// status included) is incomplete, never a success.
export function parseProbeFrame(text: string, marker: string): { stdout: string; stderr: string; code: number } {
  const [, stdout, stderr, exit] = text.split(marker)
  const status = exit === undefined ? null : /^\n(\d+)\n/.exec(exit)
  if (stdout === undefined || stderr === undefined || status === null)
    throw new Error(`Incomplete probe result: ${text.slice(-8192)}`)
  return { stdout, stderr, code: Number(status[1]) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
