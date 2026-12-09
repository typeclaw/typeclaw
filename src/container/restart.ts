import { linkedAgentPackageRefusal } from '@/init/run-bun-install'

import { type AgentOperationLease, type WithAgentOperationLock, withAgentOperationLock } from './agent-operation-lock'
import { prebuildImage, type PrebuildOptions, type PrebuildResult } from './prebuild'
import { type CurrentHostDaemon, type PreparedImage, start, type StartResult } from './start'
import { type ExpectedExit, stop, type StopResult } from './stop'

export type RestartOptions = {
  cwd: string
  preferredHostPort: number
  forceBuild?: boolean
  streamOutput?: boolean
  onWarning?: (warning: string) => void
  skipMemoryOversubscriptionCheck?: boolean
  cliEntry?: string
  reuseCurrentHostDaemon?: boolean
  currentHostDaemon?: CurrentHostDaemon
  onStopped?: (result: Extract<StopResult, { ok: true }>) => void
  // Reports an image build that runs while the old container still serves.
  onPrebuild?: (phase: 'building' | 'built') => void
  prebuild?: (options: PrebuildOptions) => Promise<PrebuildResult>
  // A failed prebuild normally aborts with the agent still up. Agent-requested
  // restarts (hostd) set this: the agent exits on its own, so stopping short
  // would leave nothing running; restart goes on and builds after the stop.
  continueOnPrebuildFailure?: boolean
  operationLock?: WithAgentOperationLock
  operationLease?: AgentOperationLease
  expectedExit?: ExpectedExit
}

export type RestartResult =
  | { ok: true; stop: Extract<StopResult, { ok: true }>; start: Extract<StartResult, { ok: true }> }
  | { ok: false; reason: string }

export async function restart(options: RestartOptions): Promise<RestartResult> {
  const operationLock = options.operationLock ?? withAgentOperationLock
  try {
    const locked = await operationLock(
      { agentDir: options.cwd, operation: 'restart', lease: options.operationLease },
      async (lease) => await restartWithLease(options, lease, operationLock),
    )
    return locked.ok ? locked.value : { ok: false, reason: locked.reason }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

async function restartWithLease(
  options: RestartOptions,
  lease: AgentOperationLease,
  operationLock: WithAgentOperationLock,
): Promise<RestartResult> {
  // start() would refuse this, but only after stop() took the agent offline.
  const linked = linkedAgentPackageRefusal(options.cwd)
  if (linked !== undefined) return { ok: false, reason: linked }
  const prebuilt = await (options.prebuild ?? prebuildImage)({
    cwd: options.cwd,
    forceBuild: options.forceBuild,
    streamOutput: options.streamOutput,
    onWarning: options.onWarning,
    onBuildStart: () => options.onPrebuild?.('building'),
  }).catch(
    (error: unknown): PrebuildResult => ({
      kind: 'failed',
      reason: `image prebuild failed: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
  if (prebuilt.kind === 'failed') {
    if (!options.continueOnPrebuildFailure) {
      return { ok: false, reason: `${prebuilt.reason}; the agent is still running on its current image` }
    }
    options.onWarning?.(`${prebuilt.reason} before the stop; restarting with a fresh build`)
  }
  if (prebuilt.kind === 'built') options.onPrebuild?.('built')
  try {
    return await stopThenStart(options, lease, operationLock, prebuilt.kind === 'built' ? prebuilt.image : undefined)
  } finally {
    if (prebuilt.kind === 'built') await prebuilt.release()
  }
}

async function stopThenStart(
  options: RestartOptions,
  lease: AgentOperationLease,
  operationLock: WithAgentOperationLock,
  preparedImage: PreparedImage | undefined,
): Promise<RestartResult> {
  const stopped = await stop({
    cwd: options.cwd,
    onWarning: options.onWarning,
    operationLock,
    operationLease: lease,
    ...(options.expectedExit ? { expectedExit: options.expectedExit } : {}),
  })
  if (!stopped.ok) return { ok: false, reason: `stop failed: ${stopped.reason}` }
  options.onStopped?.(stopped)

  const started = await start({
    cwd: options.cwd,
    preferredHostPort: options.preferredHostPort,
    forceBuild: options.forceBuild,
    streamOutput: options.streamOutput,
    onWarning: options.onWarning,
    skipMemoryOversubscriptionCheck: options.skipMemoryOversubscriptionCheck,
    cliEntry: options.cliEntry,
    reuseCurrentHostDaemon: options.reuseCurrentHostDaemon,
    currentHostDaemon: options.currentHostDaemon,
    operationLock,
    operationLease: lease,
    ...(preparedImage ? { preparedImage } : {}),
  })
  if (!started.ok) return { ok: false, reason: `start failed: ${started.reason}` }
  return { ok: true, stop: stopped, start: started }
}
