import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { AgentOperation, AgentOperationLease, WithAgentOperationLock } from './agent-operation-lock'
import { restart } from './restart'

describe('restart', () => {
  test('threads one lease through stop and start without reacquiring', async () => {
    const cwd = '/tmp/test-agent'
    const lease = { containerName: 'test-agent', agentDir: resolve(cwd) }
    const calls: Array<{ operation: string; lease?: AgentOperationLease }> = []
    const operationLock: WithAgentOperationLock = async <T>(
      input: { agentDir: string; operation: AgentOperation; lease?: AgentOperationLease },
      run: (lease: AgentOperationLease) => Promise<T>,
    ) => {
      calls.push({ operation: input.operation, lease: input.lease })
      if (input.operation === 'restart') return { ok: true, value: await run(lease) }
      if (input.operation === 'stop') {
        const value = { ok: true, containerName: lease.containerName, running: true }
        return { ok: true, value: value as T }
      }
      return { ok: true, value: successfulStart(lease.containerName) as T }
    }

    const result = await restart({ cwd, preferredHostPort: 8973, operationLock, prebuild: skipPrebuild })

    expect(result.ok).toBe(true)
    expect(calls).toEqual([
      { operation: 'restart', lease: undefined },
      { operation: 'stop', lease },
      { operation: 'start', lease },
    ])
  })

  test('refuses before stopping when a root package entry is a symlink', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'typeclaw-restart-linked-'))
    try {
      // given: a running agent whose root package.json links into workspace/
      await mkdir(join(cwd, 'workspace'), { recursive: true })
      await writeFile(join(cwd, 'workspace', 'manifest.json'), '{}')
      await symlink(join(cwd, 'workspace', 'manifest.json'), join(cwd, 'package.json'))
      const operations: string[] = []
      const operationLock: WithAgentOperationLock = async <T>(
        input: { agentDir: string; operation: AgentOperation; lease?: AgentOperationLease },
        run: (lease: AgentOperationLease) => Promise<T>,
      ) => {
        operations.push(input.operation)
        if (input.operation === 'restart') {
          return { ok: true, value: await run({ containerName: 'test-agent', agentDir: resolve(input.agentDir) }) }
        }
        return { ok: true, value: { ok: true } as T }
      }

      // when
      const result = await restart({ cwd, preferredHostPort: 8973, operationLock })

      // then: the current container was never stopped
      expect(result.ok ? '' : result.reason).toContain('package.json in ')
      expect(operations).toEqual(['restart'])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  test('short-circuits start when stop fails', async () => {
    const operations: string[] = []
    const operationLock: WithAgentOperationLock = async <T>(
      input: { agentDir: string; operation: AgentOperation; lease?: AgentOperationLease },
      run: (lease: AgentOperationLease) => Promise<T>,
    ) => {
      operations.push(input.operation)
      if (input.operation === 'restart') {
        return {
          ok: true,
          value: await run({ containerName: 'test-agent', agentDir: resolve(input.agentDir) }),
        }
      }
      return { ok: true, value: { ok: false, reason: 'cannot stop' } as T }
    }

    const result = await restart({
      cwd: '/tmp/test-agent',
      preferredHostPort: 8973,
      operationLock,
      prebuild: skipPrebuild,
    })

    expect(result).toEqual({ ok: false, reason: 'stop failed: cannot stop' })
    expect(operations).toEqual(['restart', 'stop'])
  })

  test('builds the new image before stopping and releases its tag after start', async () => {
    const events: string[] = []
    const operationLock = recordingLock(events, { ok: true })

    const result = await restart({
      cwd: '/tmp/test-agent',
      preferredHostPort: 8973,
      operationLock,
      onPrebuild: (phase) => events.push(`prebuild:${phase}`),
      prebuild: async ({ onBuildStart }) => {
        onBuildStart?.()
        return {
          kind: 'built',
          image: { tag: 'typeclaw-test-agent:prepared-1', dockerfile: 'FROM base\n' },
          release: async () => {
            events.push('release')
          },
        }
      },
    })

    expect(result.ok).toBe(true)
    expect(events).toEqual(['prebuild:building', 'prebuild:built', 'stop', 'start', 'release'])
  })

  test('releases the prepared tag when the start fails', async () => {
    const events: string[] = []
    const operationLock = recordingLock(events, { ok: false, reason: 'docker run failed' })

    const result = await restart({
      cwd: '/tmp/test-agent',
      preferredHostPort: 8973,
      operationLock,
      prebuild: async () => ({
        kind: 'built',
        image: { tag: 'typeclaw-test-agent:prepared-1', dockerfile: 'FROM base\n' },
        release: async () => {
          events.push('release')
        },
      }),
    })

    expect(result).toEqual({ ok: false, reason: 'start failed: docker run failed' })
    expect(events).toEqual(['stop', 'start', 'release'])
  })

  test('keeps the agent running when the new image fails to build', async () => {
    const events: string[] = []
    const operationLock = recordingLock(events, { ok: true })

    const result = await restart({
      cwd: '/tmp/test-agent',
      preferredHostPort: 8973,
      operationLock,
      prebuild: async () => ({ kind: 'failed', reason: 'docker build failed (exit code 1)' }),
    })

    expect(result).toEqual({
      ok: false,
      reason: 'docker build failed (exit code 1); the agent is still running on its current image',
    })
    expect(events).toEqual([])
  })

  test('an agent-requested restart still stops and starts when the new image fails to build', async () => {
    // given: hostd restarts an agent that exits on its own once it asked
    const events: string[] = []
    const warnings: string[] = []
    const operationLock = recordingLock(events, { ok: true })

    const result = await restart({
      cwd: '/tmp/test-agent',
      preferredHostPort: 8973,
      operationLock,
      continueOnPrebuildFailure: true,
      onWarning: (warning) => warnings.push(warning),
      prebuild: async () => ({ kind: 'failed', reason: 'docker build failed (exit code 1)' }),
    })

    // then: the replacement is still started, and the failure is logged
    expect(result.ok).toBe(true)
    expect(events).toEqual(['stop', 'start'])
    expect(warnings).toEqual(['docker build failed (exit code 1) before the stop; restarting with a fresh build'])
  })

  test('treats a prebuild that throws like a failed build', async () => {
    const throwing = async (): Promise<never> => {
      throw new Error('ENOSPC: no space left on device, mkdtemp')
    }

    // when: an operator restart, then an agent-requested restart, both hit the throw
    const operatorEvents: string[] = []
    const operator = await restart({
      cwd: '/tmp/test-agent',
      preferredHostPort: 8973,
      operationLock: recordingLock(operatorEvents, { ok: true }),
      prebuild: throwing,
    })
    const agentEvents: string[] = []
    const agent = await restart({
      cwd: '/tmp/test-agent',
      preferredHostPort: 8973,
      operationLock: recordingLock(agentEvents, { ok: true }),
      continueOnPrebuildFailure: true,
      prebuild: throwing,
    })

    // then: the operator restart keeps the agent up; the agent-requested one still replaces it
    expect(operator).toEqual({
      ok: false,
      reason:
        'image prebuild failed: ENOSPC: no space left on device, mkdtemp; the agent is still running on its current image',
    })
    expect(operatorEvents).toEqual([])
    expect(agent.ok).toBe(true)
    expect(agentEvents).toEqual(['stop', 'start'])
  })
})

const skipPrebuild = async () => ({ kind: 'skipped' }) as const

// Runs the restart body and records the stop and start it reaches; start
// reports `startOutcome`.
function recordingLock(events: string[], startOutcome: { ok: true } | { ok: false; reason: string }) {
  const operationLock: WithAgentOperationLock = async <T>(
    input: { agentDir: string; operation: AgentOperation; lease?: AgentOperationLease },
    run: (lease: AgentOperationLease) => Promise<T>,
  ) => {
    const lease = { containerName: 'test-agent', agentDir: resolve(input.agentDir) }
    if (input.operation === 'restart') return { ok: true, value: await run(lease) }
    events.push(input.operation)
    if (input.operation === 'stop')
      return { ok: true, value: { ok: true, containerName: 'test-agent', running: true } as T }
    return { ok: true, value: (startOutcome.ok ? successfulStart('test-agent') : startOutcome) as T }
  }
  return operationLock
}

function successfulStart(containerName: string) {
  return {
    ok: true as const,
    plan: {
      containerName,
      imageTag: `${containerName}:latest`,
      buildContext: '/tmp/test-agent',
      dockerfile: '/tmp/test-agent/Dockerfile',
      runArgs: [],
      needsBuild: false,
      hostPort: 8973,
      tuiToken: null,
    },
    containerId: 'a'.repeat(64),
    built: false,
    hostPort: 8973,
    tuiToken: null,
    hostd: { state: 'disabled' as const },
    alreadyRunning: false,
    autoUpgrade: { kind: 'up-to-date' as const, installedVersion: '0.48.0' },
    skippedPlugins: [],
    dockerfileWarnings: [],
  }
}
