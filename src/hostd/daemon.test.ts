import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DockerExec } from '@/container'
import { openRun, readLastWords, writeLastWords } from '@/last-words/file'
import type { KakaoChannelBlock } from '@/secrets/schema'
import { isWindows } from '@/shared'
import { expectStable, waitFor } from '@/test-helpers/wait-for'

import { isDaemonReachable, send, sendHttp } from './client'
import { createCurrentHostDaemonHolder } from './current-host-daemon'
import { startDaemon, type Daemon, type PortbrokerCallbacks, type PortbrokerStartInput } from './daemon'
import type { KakaoRenewalCallbacks, KakaoRenewalStartInput } from './kakao-renewal-manager'
import { registrationFilePath, registrationsDir, socketPath } from './paths'
import type { HttpInfoResult, ListResult, VersionResult } from './protocol'
import type { WebexRenewalCallbacks, WebexRenewalStartInput } from './webex-renewal-manager'

let home: string
let prev: string | undefined
let daemon: Daemon | null = null

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'typeclaw-daemon-'))
  prev = process.env.TYPECLAW_HOME
  process.env.TYPECLAW_HOME = home
  daemon = null
})

afterEach(async () => {
  if (daemon) await daemon.stop()
  if (prev === undefined) delete process.env.TYPECLAW_HOME
  else process.env.TYPECLAW_HOME = prev
  await rm(home, { recursive: true, force: true })
})

function fakeExec(alive: Set<string> = new Set()): DockerExec {
  return async (args) => {
    if (args[0] === 'ps') {
      const filter = args.find((a) => a.startsWith('name='))
      if (!filter) return { exitCode: 0, stdout: '', stderr: '' }
      const name = filter.replace(/^name=\^?/, '').replace(/\$$/, '')
      return { exitCode: 0, stdout: alive.has(name) ? `${name}\n` : '', stderr: '' }
    }
    if (args[0] === 'inspect') {
      return {
        exitCode: 0,
        stdout: `${'a'.repeat(64)}|true|false|0|0|0001-01-01T00:00:00Z|2026-09-29T04:00:00Z\n`,
        stderr: '',
      }
    }
    return { exitCode: 1, stdout: '', stderr: 'unknown command' }
  }
}

// Docker view of a registered container that has stopped; `exit` is read on
// every inspect so a test can make each probe observe a different death.
function stoppedExec(
  name: string,
  exit: () => { exitCode: number; oomKilled: boolean; finishedAt: string },
): DockerExec {
  return async (args) => {
    if (args[0] === 'ps') return { exitCode: 0, stdout: `${name}\n`, stderr: '' }
    if (args[0] === 'inspect') {
      const { exitCode, oomKilled, finishedAt } = exit()
      return {
        exitCode: 0,
        stdout: `${'a'.repeat(64)}|false|${oomKilled}|${exitCode}|6442450944|${finishedAt}|2026-12-02T18:28:04Z\n`,
        stderr: '',
      }
    }
    return { exitCode: 1, stdout: '', stderr: 'unknown command' }
  }
}

function kakaoBlock(accountId: string): KakaoChannelBlock {
  return {
    currentAccount: accountId,
    accounts: {
      [accountId]: {
        account_id: accountId,
        oauth_token: `oauth-${accountId}`,
        user_id: accountId,
        refresh_token: `refresh-${accountId}`,
        device_uuid: `device-${accountId}`,
        device_type: 'tablet',
        auth_method: 'login',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    },
  }
}

async function expectDaemonEndpointListening(): Promise<void> {
  if (isWindows()) {
    expect(await isDaemonReachable(500)).toBe(true)
    return
  }
  expect(existsSync(socketPath())).toBe(true)
}

async function daemonEndpointGone(): Promise<boolean> {
  if (isWindows()) return !(await isDaemonReachable(50))
  return !existsSync(socketPath())
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('startDaemon', () => {
  test('register tracks a container cwd; list reflects the registration', async () => {
    daemon = await startDaemon({ exec: fakeExec(new Set(['coder'])), gcIntervalMs: 1_000_000 })

    const reg = await send({ kind: 'register', containerName: 'coder', cwd: '/tmp/coder' })
    expect(reg.ok).toBe(true)

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toEqual([{ containerName: 'coder', cwd: '/tmp/coder' }])
  })

  test('register is idempotent for the same container', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
    expect((await send({ kind: 'register', containerName: 'coder', cwd: '/x' })).ok).toBe(true)
    expect((await send({ kind: 'register', containerName: 'coder', cwd: '/x' })).ok).toBe(true)

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toHaveLength(1)
  })

  test('deregister removes the registration; list shows it gone', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })
    expect((await send({ kind: 'deregister', containerName: 'coder' })).ok).toBe(true)
    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toHaveLength(0)
  })

  test('status returns the registered cwd with empty forwardedPorts when no portbroker is wired', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })

    const status = await send({ kind: 'status', containerName: 'coder' })
    expect(status.ok).toBe(true)
    if (!status.ok) return
    expect(status.result).toEqual({ containerName: 'coder', cwd: '/x', forwardedPorts: [] })
  })

  test('status surfaces forwardedPorts reported by the portbroker callback', async () => {
    const portbroker: PortbrokerCallbacks = {
      start: async () => {},
      stop: async () => {},
      forwardedPorts: (name) => (name === 'coder' ? [3000, 5173] : []),
    }
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, portbroker })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/x',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'tok',
    })

    const status = await send({ kind: 'status', containerName: 'coder' })
    expect(status.ok).toBe(true)
    if (!status.ok) return
    expect(status.result).toEqual({ containerName: 'coder', cwd: '/x', forwardedPorts: [3000, 5173] })
  })

  test('deregister of unknown container is a no-op (ok)', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
    expect((await send({ kind: 'deregister', containerName: 'never' })).ok).toBe(true)
  })

  test('a hung portbroker.stop does not wedge the container serial chain forever', async () => {
    // portbroker.stop never resolves — the renewal-restart wedge failure mode.
    // The cleanup timeout must let deregister settle so a later register for the
    // SAME container (which serializes behind it) still succeeds.
    const portbroker: PortbrokerCallbacks = {
      start: async () => {},
      stop: () => new Promise<void>(() => {}),
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({
      exec: fakeExec(),
      gcIntervalMs: 1_000_000,
      portbroker,
      cleanupStepTimeoutMs: 20,
    })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/x',
      wsHostPort: 1,
      portForward: { allow: '*' },
      brokerToken: 'tok',
    })

    expect((await send({ kind: 'deregister', containerName: 'coder' })).ok).toBe(true)

    const reReg = await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/x2',
      wsHostPort: 1,
      portForward: { allow: '*' },
      brokerToken: 'tok',
    })
    expect(reReg.ok).toBe(true)

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toEqual([{ containerName: 'coder', cwd: '/x2' }])
  })

  test('reports each stop of a stopped runtime with a recorded OOM once, not on healthy probes', async () => {
    const events: string[] = []
    // `finishedAt === null` means running; otherwise the container is stopped
    // with that Docker FinishedAt. The container ID never changes.
    let finishedAt: string | null = null
    // Probe count is the signal that hostd observed the current state; waiting on
    // it instead of wall-clock sleeps keeps the test deterministic under load.
    let inspections = 0
    const exec: DockerExec = async (args) => {
      if (args[0] === 'ps') return { exitCode: 0, stdout: 'coder\n', stderr: '' }
      if (args[0] === 'inspect') {
        inspections += 1
        const stopped = finishedAt !== null
        return {
          exitCode: 0,
          stdout: `${'b'.repeat(64)}|${!stopped}|${stopped}|${stopped ? 137 : 0}|6442450944|${finishedAt ?? '0001-01-01T00:00:00Z'}|2026-09-29T04:00:00Z\n`,
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' }
    }
    daemon = await startDaemon({
      exec,
      gcIntervalMs: 20,
      gcMissesToDeregister: 4,
      onLog: (event) => {
        if (event.kind === 'container-exited') events.push(event.reason)
      },
    })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })
    await waitFor(() => inspections >= 2)
    expect(events).toEqual([])
    finishedAt = '2026-09-29T04:58:43.000000001Z'
    await waitFor(() => events.length === 1)
    expect(events).toEqual([
      'agent runtime was SIGKILLed (137) and the container recorded an OOM kill during this run (likely container memory limit 6144 MiB). Restart the agent and reduce memory-heavy parallel work.',
    ])
    // Repeated probes of the same stop stay silent and keep the registration.
    const afterFirstReport = inspections
    await waitFor(() => inspections >= afterFirstReport + 3)
    expect(events).toHaveLength(1)
    expect(daemon.registered()).toEqual(['coder'])
    expect(existsSync(registrationFilePath('coder'))).toBe(true)
    // The same container restarted and crashed again between two probes: hostd
    // never saw it running, but the new FinishedAt makes it a new stop.
    finishedAt = '2026-09-29T05:01:10.000000002Z'
    await waitFor(() => events.length === 2)
    // A later observed run followed by another stop is reported as well.
    finishedAt = null
    const beforeRunning = inspections
    await waitFor(() => inspections > beforeRunning)
    finishedAt = '2026-09-29T05:07:30.000000003Z'
    await waitFor(() => events.length === 3)
    expect(daemon.registered()).toEqual(['coder'])
  })

  test('inspect failure preserves present registration; exit 137 without OOMKilled reports SIGKILL', async () => {
    const events: string[] = []
    let failInspect = true
    const exec: DockerExec = async (args) => {
      if (args[0] === 'ps') return { exitCode: 0, stdout: 'coder\n', stderr: '' }
      if (args[0] === 'inspect') {
        if (failInspect) return { exitCode: 1, stdout: '', stderr: 'daemon unavailable' }
        return {
          exitCode: 0,
          stdout: `${'c'.repeat(64)}|false|false|137|6442450944|2026-09-29T04:58:43Z|2026-09-29T04:00:00Z\n`,
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' }
    }
    daemon = await startDaemon({
      exec,
      gcIntervalMs: 20,
      gcMissesToDeregister: 3,
      onLog: (event) => {
        if (event.kind === 'container-exited') events.push(event.reason)
      },
    })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events).toEqual([])
    expect(daemon.registered()).toEqual(['coder'])
    failInspect = false
    await waitFor(() => events.length === 1)
    expect(events[0]).toContain('SIGKILL (137)')
    expect(events[0]).not.toContain('container recorded an OOM kill')
  })

  test('GC removes registrations whose containers vanished', async () => {
    const alive = new Set(['coder'])
    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 30, gcMissesToDeregister: 1 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })
    alive.delete('coder')

    const start = Date.now()
    while (Date.now() - start < 1500) {
      const list = await send({ kind: 'list' })
      if (list.ok && (list.result as ListResult).registrations.length === 0) return
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    throw new Error('GC did not remove dead container in time')
  })

  test('GC waits for a hung Docker probe instead of starting another one every tick', async () => {
    // given a Docker that never answers the first probe
    let probes = 0
    const release = deferred()
    const exec: DockerExec = async (args) => {
      if (args[0] !== 'ps') return { exitCode: 1, stdout: '', stderr: 'unknown command' }
      probes += 1
      await release.promise
      return { exitCode: 0, stdout: 'coder\n', stderr: '' }
    }
    daemon = await startDaemon({ exec, gcIntervalMs: 20 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })
    await waitFor(() => probes === 1)

    // when several ticks pass, no second probe piles up behind it
    await expectStable(() => probes > 1, { durationMs: 120, intervalMs: 20, description: 'overlapping GC probe' })

    // then probing resumes once Docker answers
    release.resolve()
    await waitFor(() => probes > 1)
  })

  test('GC requires gcMissesToDeregister consecutive absences before deregistering', async () => {
    const alive = new Set(['coder'])
    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 20, gcMissesToDeregister: 3 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })

    alive.delete('coder')
    await new Promise((resolve) => setTimeout(resolve, 30))
    alive.add('coder')
    // ensure container remains registered across enough GC ticks (gcIntervalMs=20)
    // that the absence counter would have reached gcMissesToDeregister=3 if not
    // for the absence being broken by re-adding above.
    await waitFor(async () => {
      const list = await send({ kind: 'list' })
      return list.ok && (list.result as ListResult).registrations.length > 0
    })
    await expectStable(
      async () => {
        const list = await send({ kind: 'list' })
        return list.ok && (list.result as ListResult).registrations.length === 0
      },
      { durationMs: 80, intervalMs: 20, description: 'gc deregistration' },
    )

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations.map((r) => r.containerName)).toContain('coder')
  })

  test('GC gives a re-registration a full renewed miss budget after partial misses', async () => {
    let phase: 'partial' | 'registering' | 'renewed' = 'partial'
    let partialProbes = 0
    let partialProbeStarted = false
    let renewedProbes = 0
    const releasePartialProbe = deferred()
    const registerSettled = deferred()
    const releaseFinalProbe = deferred()
    const exec: DockerExec = async (args) => {
      if (args[0] !== 'ps') return { exitCode: 1, stdout: '', stderr: 'unknown command' }
      if (phase === 'partial') {
        partialProbes += 1
        if (partialProbes === 1) return { exitCode: 0, stdout: '', stderr: '' }
        partialProbeStarted = true
        await releasePartialProbe.promise
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (phase === 'registering') {
        // This probe raced the re-register RPC, so it is authoritative for
        // neither generation. Report a Docker blip: `runGc` then spends no
        // budget, and `renewedProbes` keeps counting only probes that can
        // actually spend the renewed one.
        await registerSettled.promise
        return { exitCode: 1, stdout: '', stderr: 'docker unavailable' }
      }
      renewedProbes += 1
      // Hold every probe from the budget-spending one onward, pinning the
      // registry at gcMissesToDeregister - 1 misses. Otherwise the "still
      // registered" assertion below races the 20ms tick, and on an
      // oversubscribed runner the final miss lands before the `list`
      // round-trip answers.
      if (renewedProbes >= 3) await releaseFinalProbe.promise
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    daemon = await startDaemon({ exec, gcIntervalMs: 20, gcMissesToDeregister: 3 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/old' })

    await waitFor(() => partialProbeStarted)
    phase = 'registering'
    expect((await send({ kind: 'register', containerName: 'coder', cwd: '/renewed' })).ok).toBe(true)
    phase = 'renewed'
    registerSettled.resolve()
    releasePartialProbe.resolve()

    // Settling on an early deregistration too keeps a regression (budget not
    // renewed) failing on the assertion below rather than on this wait's timeout.
    await waitFor(
      async () => {
        if (renewedProbes >= 3) return true
        const list = await send({ kind: 'list' })
        return list.ok && (list.result as ListResult).registrations.length === 0
      },
      { description: 'renewed miss budget spent down to its last miss' },
    )
    const beforeFinalMiss = await send({ kind: 'list' })
    expect(beforeFinalMiss.ok).toBe(true)
    if (!beforeFinalMiss.ok) return
    expect((beforeFinalMiss.result as ListResult).registrations).toEqual([{ containerName: 'coder', cwd: '/renewed' }])

    releaseFinalProbe.resolve()
    await waitFor(async () => {
      const list = await send({ kind: 'list' })
      return list.ok && (list.result as ListResult).registrations.length === 0
    })
  })

  test('GC ignores a threshold probe that raced a re-registration', async () => {
    const probeStarted = deferred()
    const releaseProbe = deferred()
    let reregistering = false
    const exec: DockerExec = async (args) => {
      if (args[0] !== 'ps') return { exitCode: 1, stdout: '', stderr: 'unknown command' }
      // A pass that starts after the held probe finishes observes the renewed
      // generation and would legitimately deregister it on a "gone" answer.
      // Only the held probe, which began before the re-register, may report gone.
      if (reregistering) return { exitCode: 1, stdout: '', stderr: 'docker unavailable' }
      probeStarted.resolve()
      await releaseProbe.promise
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    daemon = await startDaemon({ exec, gcIntervalMs: 20, gcMissesToDeregister: 1 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/old' })

    await probeStarted.promise
    reregistering = true
    expect((await send({ kind: 'register', containerName: 'coder', cwd: '/renewed' })).ok).toBe(true)
    releaseProbe.resolve()

    await waitFor(async () => {
      const list = await send({ kind: 'list' })
      return (
        list.ok && (list.result as ListResult).registrations.some((registration) => registration.cwd === '/renewed')
      )
    })
    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toEqual([{ containerName: 'coder', cwd: '/renewed' }])
  })

  test('GC tolerates docker ps failures (status=unknown does not count as gone)', async () => {
    let psFails = 0
    const exec: DockerExec = async (args) => {
      if (args[0] === 'ps') {
        psFails += 1
        return { exitCode: 1, stdout: '', stderr: 'docker daemon hiccup' }
      }
      return { exitCode: 1, stdout: '', stderr: 'unknown' }
    }
    daemon = await startDaemon({ exec, gcIntervalMs: 20, gcMissesToDeregister: 1 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/x' })

    await waitFor(() => psFails > 0)
    await expectStable(
      async () => {
        const list = await send({ kind: 'list' })
        return list.ok && (list.result as ListResult).registrations.length === 0
      },
      { durationMs: 100, intervalMs: 20, description: 'gc deregistration on ps failure' },
    )

    expect(psFails).toBeGreaterThan(0)
    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations.map((r) => r.containerName)).toContain('coder')
  })

  test('register concurrent with deregister is serialized: no registration remains', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })

    const [reg, dereg] = await Promise.all([
      send({ kind: 'register', containerName: 'coder', cwd: '/x' }),
      send({ kind: 'deregister', containerName: 'coder' }),
    ])
    expect(reg.ok).toBe(true)
    expect(dereg.ok).toBe(true)

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toHaveLength(0)
  })

  test('startDaemon refuses to bind when an existing daemon is reachable', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })

    await expect(startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })).rejects.toThrow(/already listening/)
  })

  test('GC restarts a registered container that died with a non-zero exit, once per death', async () => {
    // given: a registered container that Docker reports OOM-killed
    const restartCalls: Array<{ containerName: string; cwd: string }> = []
    const events: string[] = []
    daemon = await startDaemon({
      exec: stoppedExec('coder', () => ({ exitCode: 137, oomKilled: true, finishedAt: '2026-12-05T15:32:23Z' })),
      gcIntervalMs: 20,
      onLog: (event) => {
        if (event.kind.startsWith('auto-restart')) events.push(event.kind)
      },
      restart: async ({ containerName, cwd }) => {
        restartCalls.push({ containerName, cwd })
        return { ok: true }
      },
    })

    // when: GC probes it on several ticks
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })

    // then: the one death schedules exactly one restart
    await waitFor(() => restartCalls.length === 1)
    await expectStable(() => restartCalls.length > 1, {
      durationMs: 80,
      description: 'the same death restarted more than once',
    })
    expect(restartCalls).toEqual([{ containerName: 'coder', cwd: '/agent/coder' }])
    expect(events).toEqual(['auto-restart-scheduled'])
  })

  test('GC leaves a container that exited cleanly stopped', async () => {
    const restartCalls: string[] = []
    daemon = await startDaemon({
      exec: stoppedExec('coder', () => ({ exitCode: 0, oomKilled: false, finishedAt: '2026-12-05T15:32:23Z' })),
      gcIntervalMs: 20,
      restart: async ({ containerName }) => {
        restartCalls.push(containerName)
        return { ok: true }
      },
    })

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })

    await expectStable(() => restartCalls.length > 0, {
      durationMs: 80,
      description: 'a clean exit was auto-restarted',
    })
  })

  test('GC stops auto-restarting a crash-looping container', async () => {
    // given: a container that dies again after every restart
    let deaths = 1
    const restartCalls: string[] = []
    const suspended: number[] = []
    daemon = await startDaemon({
      exec: stoppedExec('coder', () => ({
        exitCode: 1,
        oomKilled: false,
        finishedAt: `2026-12-05T15:32:${String(deaths).padStart(2, '0')}Z`,
      })),
      gcIntervalMs: 20,
      onLog: (event) => {
        if (event.kind === 'auto-restart-suspended') suspended.push(event.restarts)
      },
      restart: async ({ containerName }) => {
        restartCalls.push(containerName)
        deaths += 1
        return { ok: true }
      },
    })

    // when: GC observes a new death on each tick
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })

    // then: restarts stop at the limit and the suspension is logged
    await waitFor(() => suspended.length > 0)
    expect(restartCalls).toEqual(['coder', 'coder', 'coder'])
    expect(suspended[0]).toBe(3)
  })

  test('an explicit stop that lands during restart preflight cancels the auto-restart', async () => {
    // given: GC has seen the death and the restart is held in preflight
    const gate = deferred()
    let preflights = 0
    const restartCalls: string[] = []
    daemon = await startDaemon({
      exec: stoppedExec('coder', () => ({ exitCode: 137, oomKilled: true, finishedAt: '2026-12-05T15:32:23Z' })),
      gcIntervalMs: 20,
      restartPreflight: async () => {
        preflights += 1
        await gate.promise
        return null
      },
      restart: async ({ containerName }) => {
        restartCalls.push(containerName)
        return { ok: true }
      },
    })
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    await waitFor(() => preflights === 1)

    // when: the operator stops the agent before preflight finishes
    expect((await send({ kind: 'deregister', containerName: 'coder' })).ok).toBe(true)
    gate.resolve()

    // then: the stale observation does not start it again
    await expectStable(() => restartCalls.length > 0, {
      durationMs: 80,
      description: 'auto-restart undid an explicit stop',
    })
  })

  test('an exit observed before a replacement registered does not restart the replacement', async () => {
    // given: GC's inspect of the dead container is still pending
    const inspect = deferred()
    let inspects = 0
    const restartCalls: string[] = []
    daemon = await startDaemon({
      exec: async (args) => {
        if (args[0] === 'ps') return { exitCode: 0, stdout: 'coder\n', stderr: '' }
        inspects += 1
        if (inspects > 1) {
          return {
            exitCode: 0,
            stdout: `${'b'.repeat(64)}|true|false|0|0|0001-01-01T00:00:00Z|2026-12-05T15:40:00Z\n`,
            stderr: '',
          }
        }
        await inspect.promise
        return {
          exitCode: 0,
          stdout: `${'a'.repeat(64)}|false|true|137|6442450944|2026-12-05T15:32:23Z|2026-12-02T18:28:04Z\n`,
          stderr: '',
        }
      },
      gcIntervalMs: 20,
      restart: async ({ containerName }) => {
        restartCalls.push(containerName)
        return { ok: true }
      },
    })
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    await waitFor(() => inspects === 1)

    // when: a replacement registers, then the stale inspect reports the old death
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    inspect.resolve()

    // then: the replacement is left running
    await expectStable(() => restartCalls.length > 0, {
      durationMs: 80,
      description: 'a stale exit restarted the replacement',
    })
  })

  test('an auto-restart only stops the exact run it observed dead', async () => {
    const restartCalls: Array<{ containerId: string; finishedAt: string } | undefined> = []
    daemon = await startDaemon({
      exec: stoppedExec('coder', () => ({ exitCode: 137, oomKilled: true, finishedAt: '2026-12-05T15:32:23Z' })),
      gcIntervalMs: 20,
      restart: async ({ expectedExit }) => {
        restartCalls.push(expectedExit)
        return { ok: true }
      },
    })

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })

    await waitFor(() => restartCalls.length === 1)
    expect(restartCalls[0]).toEqual({ containerId: 'a'.repeat(64), finishedAt: '2026-12-05T15:32:23Z' })
  })

  test('a restart RPC cannot supply the internal stillWanted predicate', async () => {
    const restartCalls: string[] = []
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restart: async ({ containerName }) => {
        restartCalls.push(containerName)
        return { ok: true }
      },
    })
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })

    // when: a request carries a non-function stillWanted field
    const smuggled = { kind: 'restart', containerName: 'coder', stillWanted: true } as never
    expect((await send(smuggled)).ok).toBe(true)
    await waitFor(() => restartCalls.length === 1)

    // then: the lifecycle lease was released, so the next restart is accepted
    expect((await send({ kind: 'restart', containerName: 'coder' })).ok).toBe(true)
    await waitFor(() => restartCalls.length === 2)
  })

  test('a refused or failing auto-restart is retried on a later GC tick', async () => {
    // given: preflight throws once, then refuses once (e.g. lock contention), then passes
    let preflights = 0
    const restartCalls: string[] = []
    const refusals: string[] = []
    daemon = await startDaemon({
      exec: stoppedExec('coder', () => ({ exitCode: 137, oomKilled: true, finishedAt: '2026-12-05T15:32:23Z' })),
      gcIntervalMs: 20,
      onLog: (event) => {
        if (event.kind === 'auto-restart-refused') refusals.push(event.reason)
      },
      restartPreflight: async () => {
        preflights += 1
        if (preflights === 1) throw new Error('lock dir unavailable')
        if (preflights === 2) return { ok: false, reason: 'agent is busy' }
        return null
      },
      restart: async ({ containerName }) => {
        restartCalls.push(containerName)
        return { ok: true }
      },
    })

    // when: GC keeps observing the same death
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })

    // then: both failures are logged and the third attempt restarts it once
    await waitFor(() => restartCalls.length === 1)
    expect(refusals).toEqual(['lock dir unavailable', 'agent is busy'])
    await expectStable(() => restartCalls.length > 1, {
      durationMs: 80,
      description: 'the same death restarted more than once',
    })
  })

  test('restart RPC ACKs and invokes the supervisor with the registered cwd', async () => {
    const restartCalls: Array<{ containerName: string; cwd: string; build?: boolean }> = []
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restart: async ({ containerName, cwd, build }) => {
        restartCalls.push({ containerName, cwd, build })
        return { ok: true }
      },
    })

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    const ack = await send({ kind: 'restart', containerName: 'coder' })
    expect(ack.ok).toBe(true)

    await waitFor(() => restartCalls.length > 0)
    expect(restartCalls).toEqual([{ containerName: 'coder', cwd: '/agent/coder', build: false }])
  })

  test('restart RPC supplies the supervisor with an in-process currentHostDaemon (no socket self-RPC)', async () => {
    const restartCalls: Array<{ containerName: string; currentHostDaemon?: { httpPort: number } }> = []
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restart: async ({ containerName, currentHostDaemon }) => {
        restartCalls.push({
          containerName,
          ...(currentHostDaemon ? { currentHostDaemon: { httpPort: currentHostDaemon.httpPort } } : {}),
        })
        return { ok: true }
      },
    })

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    const ack = await send({ kind: 'restart', containerName: 'coder' })
    expect(ack.ok).toBe(true)

    await waitFor(() => restartCalls.length > 0)
    // then: the daemon injected its own http port so start() skips the http-info RPC
    expect(restartCalls[0]?.currentHostDaemon?.httpPort).toBeGreaterThan(0)
  })

  test('populates the currentHostDaemon holder with in-process registration lifecycle callbacks', async () => {
    const holder = createCurrentHostDaemonHolder()
    daemon = await startDaemon({
      exec: fakeExec(),
      gcIntervalMs: 1_000_000,
      currentHostDaemonHolder: holder,
    })

    // then: the holder's callbacks mutate registration state in-process
    const current = await holder.ready()
    expect(current.httpPort).toBeGreaterThan(0)
    const reply = await current.register({
      containerName: 'coder',
      cwd: '/agent/coder',
      restartToken: 'tok',
      wsHostPort: 8973,
      portForward: { allow: [] },
      brokerToken: 'broker',
    })
    expect(reply).toEqual({ ok: true })
    expect(daemon.registered()).toContain('coder')

    await current.deregister('coder')
    expect(daemon.registered()).not.toContain('coder')
  })

  test('restart RPC forwards build:true to the supervisor', async () => {
    const restartCalls: Array<{ containerName: string; cwd: string; build?: boolean }> = []
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restart: async ({ containerName, cwd, build }) => {
        restartCalls.push({ containerName, cwd, build })
        return { ok: true }
      },
    })

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    const ack = await send({ kind: 'restart', containerName: 'coder', build: true })
    expect(ack.ok).toBe(true)

    await waitFor(() => restartCalls.length > 0)
    expect(restartCalls).toEqual([{ containerName: 'coder', cwd: '/agent/coder', build: true }])
  })

  test('restart RPC rejects a non-boolean build field', async () => {
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restart: async () => ({ ok: true }),
    })

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    const ack = await send({ kind: 'restart', containerName: 'coder', build: 'yes' as unknown as boolean })
    expect(ack.ok).toBe(false)
    if (ack.ok) return
    expect(ack.reason).toContain('boolean')
  })

  test('restart RPC returns preflight rejection before scheduling supervisor work', async () => {
    const restartCalls: Array<{ containerName: string; cwd: string; build?: boolean }> = []
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restartPreflight: async () => ({ ok: false, reason: 'source drift' }),
      restart: async ({ containerName, cwd, build }) => {
        restartCalls.push({ containerName, cwd, build })
        return { ok: true }
      },
    })

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    const ack = await send({ kind: 'restart', containerName: 'coder', build: true })

    expect(ack).toEqual({ ok: false, reason: 'source drift' })
    await expectStable(() => restartCalls.length > 0, { durationMs: 25, description: 'preflight-blocked restart' })
    expect(restartCalls).toEqual([])
  })

  test('HTTP restart ACKs with the registered container token', async () => {
    const restartCalls: Array<{ containerName: string; cwd: string; build?: boolean }> = []
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restart: async ({ containerName, cwd, build }) => {
        restartCalls.push({ containerName, cwd, build })
        return { ok: true }
      },
    })
    const info = await send({ kind: 'http-info' })
    expect(info.ok).toBe(true)
    if (!info.ok) return
    const port = (info.result as HttpInfoResult).port

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder', restartToken: 'secret' })
    const ack = await sendHttp(
      { kind: 'restart', containerName: 'coder' },
      { url: `http://127.0.0.1:${port}`, token: 'secret' },
    )
    expect(ack.ok).toBe(true)

    await waitFor(() => restartCalls.length > 0)
    expect(restartCalls).toEqual([{ containerName: 'coder', cwd: '/agent/coder', build: false }])
  })

  test('HTTP restart forwards build:true to the supervisor', async () => {
    const restartCalls: Array<{ containerName: string; cwd: string; build?: boolean }> = []
    daemon = await startDaemon({
      exec: fakeExec(new Set(['coder'])),
      gcIntervalMs: 1_000_000,
      restart: async ({ containerName, cwd, build }) => {
        restartCalls.push({ containerName, cwd, build })
        return { ok: true }
      },
    })
    const info = await send({ kind: 'http-info' })
    expect(info.ok).toBe(true)
    if (!info.ok) return
    const port = (info.result as HttpInfoResult).port

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder', restartToken: 'secret' })
    const ack = await sendHttp(
      { kind: 'restart', containerName: 'coder', build: true },
      { url: `http://127.0.0.1:${port}`, token: 'secret' },
    )
    expect(ack.ok).toBe(true)

    await waitFor(() => restartCalls.length > 0)
    expect(restartCalls).toEqual([{ containerName: 'coder', cwd: '/agent/coder', build: true }])
  })

  test('HTTP restart rejects an invalid container token', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, restart: async () => ({ ok: true }) })
    const info = await send({ kind: 'http-info' })
    expect(info.ok).toBe(true)
    if (!info.ok) return

    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder', restartToken: 'secret' })
    const ack = await sendHttp(
      { kind: 'restart', containerName: 'coder' },
      { url: `http://127.0.0.1:${(info.result as HttpInfoResult).port}`, token: 'wrong' },
    )
    expect(ack.ok).toBe(false)
    if (ack.ok) return
    expect(ack.reason).toContain('invalid restart token')
  })

  test('HTTP secrets-patch writes kakaotalk secrets for the registered container', async () => {
    const agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-daemon-agent-'))
    try {
      daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
      const info = await send({ kind: 'http-info' })
      expect(info.ok).toBe(true)
      if (!info.ok) return
      await send({ kind: 'register', containerName: 'coder', cwd: agentDir, restartToken: 'secret' })

      const ack = await sendHttp(
        { kind: 'secrets-patch', containerName: 'coder', patch: { channels: { kakaotalk: kakaoBlock('user-1') } } },
        { url: `http://127.0.0.1:${(info.result as HttpInfoResult).port}`, token: 'secret' },
      )

      expect(ack.ok).toBe(true)
      const raw = JSON.parse(await readFile(join(agentDir, 'secrets.json'), 'utf8')) as {
        channels: Record<string, unknown>
      }
      expect(raw.channels.kakaotalk).toEqual(kakaoBlock('user-1'))
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })

  test('HTTP secrets-patch rejects unregistered containers and wrong tokens', async () => {
    const agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-daemon-agent-'))
    try {
      daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
      const info = await send({ kind: 'http-info' })
      expect(info.ok).toBe(true)
      if (!info.ok) return
      const url = `http://127.0.0.1:${(info.result as HttpInfoResult).port}`

      const unregistered = await sendHttp(
        { kind: 'secrets-patch', containerName: 'missing', patch: { channels: { kakaotalk: kakaoBlock('user-1') } } },
        { url, token: 'secret' },
      )
      expect(unregistered.ok).toBe(false)

      await send({ kind: 'register', containerName: 'coder', cwd: agentDir, restartToken: 'secret' })
      const wrongToken = await sendHttp(
        { kind: 'secrets-patch', containerName: 'coder', patch: { channels: { kakaotalk: kakaoBlock('user-1') } } },
        { url, token: 'wrong' },
      )
      expect(wrongToken.ok).toBe(false)
      if (wrongToken.ok) return
      expect(wrongToken.reason).toContain('invalid restart token')
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })

  test('HTTP secrets-patch preserves other channels and serializes concurrent patches', async () => {
    const agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-daemon-agent-'))
    try {
      await writeFile(
        join(agentDir, 'secrets.json'),
        JSON.stringify({ version: 2, providers: {}, channels: { 'discord-bot': { token: { value: 'keep' } } } }),
      )
      daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
      const info = await send({ kind: 'http-info' })
      expect(info.ok).toBe(true)
      if (!info.ok) return
      const url = `http://127.0.0.1:${(info.result as HttpInfoResult).port}`
      await send({ kind: 'register', containerName: 'coder', cwd: agentDir, restartToken: 'secret' })

      // Bumped off sendHttp's 3s default: under an oversubscribed CI runner the
      // starved event loop can abort a still-in-flight serialized patch,
      // spuriously failing the ok-every-reply assertion below.
      const replies = await Promise.all([
        sendHttp(
          { kind: 'secrets-patch', containerName: 'coder', patch: { channels: { kakaotalk: kakaoBlock('user-1') } } },
          { url, token: 'secret', timeoutMs: 30_000 },
        ),
        sendHttp(
          { kind: 'secrets-patch', containerName: 'coder', patch: { channels: { kakaotalk: kakaoBlock('user-2') } } },
          { url, token: 'secret', timeoutMs: 30_000 },
        ),
      ])

      expect(replies.every((reply) => reply.ok)).toBe(true)
      const raw = JSON.parse(await readFile(join(agentDir, 'secrets.json'), 'utf8')) as {
        channels: Record<string, unknown>
      }
      expect(raw.channels['discord-bot']).toEqual({ token: { value: 'keep' } })
      const kakao = raw.channels.kakaotalk as KakaoChannelBlock
      expect([kakaoBlock('user-1'), kakaoBlock('user-2')]).toContainEqual(kakao)
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })

  test('HTTP secrets-patch writes MCP credentials while preserving channels and sibling servers', async () => {
    const agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-daemon-agent-'))
    try {
      await writeFile(
        join(agentDir, 'secrets.json'),
        JSON.stringify({
          version: 2,
          providers: {},
          channels: { 'discord-bot': { token: { value: 'keep' } } },
          mcp: { existing: { client: { client_id: 'existing-client' } } },
        }),
      )
      daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
      const info = await send({ kind: 'http-info' })
      expect(info.ok).toBe(true)
      if (!info.ok) return
      const url = `http://127.0.0.1:${(info.result as HttpInfoResult).port}`
      await send({ kind: 'register', containerName: 'coder', cwd: agentDir, restartToken: 'secret' })

      const ack = await sendHttp(
        {
          kind: 'secrets-patch',
          containerName: 'coder',
          patch: {
            mcp: {
              server: 'linear',
              credential: {
                client: { client_id: 'test-client' },
                tokens: { access_token: 'access-test', refresh_token: 'refresh-test' },
              },
            },
          },
        },
        { url, token: 'secret' },
      )

      expect(ack.ok).toBe(true)
      const raw = JSON.parse(await readFile(join(agentDir, 'secrets.json'), 'utf8')) as {
        channels: Record<string, unknown>
        mcp: Record<string, unknown>
      }
      expect(raw.channels['discord-bot']).toEqual({ token: { value: 'keep' } })
      expect(raw.mcp.existing).toEqual({ client: { client_id: 'existing-client' } })
      expect(raw.mcp.linear).toEqual({
        client: { client_id: 'test-client' },
        tokens: { access_token: 'access-test', refresh_token: 'refresh-test' },
      })
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })

  test('HTTP secrets-patch rejects malformed MCP credential payloads', async () => {
    const agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-daemon-agent-'))
    try {
      daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
      const info = await send({ kind: 'http-info' })
      expect(info.ok).toBe(true)
      if (!info.ok) return
      const url = `http://127.0.0.1:${(info.result as HttpInfoResult).port}`
      await send({ kind: 'register', containerName: 'coder', cwd: agentDir, restartToken: 'secret' })

      const ack = await sendHttp(
        {
          kind: 'secrets-patch',
          containerName: 'coder',
          patch: { mcp: { server: 'linear', credential: 'not-an-object' as unknown as Record<string, unknown> } },
        },
        { url, token: 'secret' },
      )

      expect(ack.ok).toBe(false)
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })

  test('HTTP restart rejects oversized unauthenticated requests before parsing JSON', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, restart: async () => ({ ok: true }) })
    const info = await send({ kind: 'http-info' })
    expect(info.ok).toBe(true)
    if (!info.ok) return

    const res = await fetch(`http://127.0.0.1:${(info.result as HttpInfoResult).port}/rpc`, {
      method: 'POST',
      body: '{'.repeat(70_000),
    })
    const body = (await res.json()) as { ok: false; reason: string }
    expect(res.status).toBe(401)
    expect(body.reason).toContain('missing bearer token')
  })

  test('restart RPC rejects unknown containerName (auth: scope by registered name)', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, restart: async () => ({ ok: true }) })

    const ack = await send({ kind: 'restart', containerName: 'never-registered' })
    expect(ack.ok).toBe(false)
    if (ack.ok) return
    expect(ack.reason).toContain('not registered')
  })

  test('restart RPC rejects when the daemon was started without restart capability', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })

    await send({ kind: 'register', containerName: 'sup-only', cwd: '/agent/sup-only' })
    const ack = await send({ kind: 'restart', containerName: 'sup-only' })
    expect(ack.ok).toBe(false)
    if (ack.ok) return
    expect(ack.reason).toContain('not enabled')
  })

  test('version RPC reports the captured version string', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, version: 'abcdef0123' })
    const reply = await send({ kind: 'version' })
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect((reply.result as VersionResult).version).toBe('abcdef0123')
  })

  test('version RPC falls back to "unversioned" when no version was provided', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
    const reply = await send({ kind: 'version' })
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect((reply.result as VersionResult).version).toBe('unversioned')
  })

  test('shutdown RPC ACKs, calls onShutdown, removes the socket file', async () => {
    let onShutdownCalls = 0
    daemon = await startDaemon({
      exec: fakeExec(),
      gcIntervalMs: 1_000_000,
      onShutdown: () => {
        onShutdownCalls += 1
      },
    })
    await expectDaemonEndpointListening()

    const ack = await send({ kind: 'shutdown' })
    expect(ack.ok).toBe(true)

    const start = Date.now()
    while (Date.now() - start < 1500) {
      if ((await daemonEndpointGone()) && onShutdownCalls === 1) {
        daemon = null
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    throw new Error(
      `shutdown did not complete in time (endpoint gone=${await daemonEndpointGone()}, onShutdown calls=${onShutdownCalls})`,
    )
  })

  test('shutdown RPC is idempotent: a second shutdown after stop is still ok', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, onShutdown: () => {} })
    await send({ kind: 'shutdown' })

    const start = Date.now()
    while (Date.now() - start < 1500) {
      if (await daemonEndpointGone()) {
        daemon = null
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    throw new Error('shutdown did not complete in time')
  })

  test('register persists the payload to registrations/<name>.json with mode 0600', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })

    const reg = await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      restartToken: 'tok-1',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'broker-1',
    })
    expect(reg.ok).toBe(true)

    const filePath = registrationFilePath('coder')
    expect(existsSync(filePath)).toBe(true)

    const stats = await stat(filePath)
    if (process.platform !== 'win32') {
      expect(stats.mode & 0o777).toBe(0o600)
    }

    const contents = JSON.parse(await readFile(filePath, 'utf8'))
    expect(contents).toEqual({
      containerName: 'coder',
      cwd: '/agent/coder',
      restartToken: 'tok-1',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'broker-1',
    })
  })

  test('deregister unlinks the persisted registration file', async () => {
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000 })
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    expect(existsSync(registrationFilePath('coder'))).toBe(true)

    await send({ kind: 'deregister', containerName: 'coder' })
    expect(existsSync(registrationFilePath('coder'))).toBe(false)
  })

  test('fatal auth failure GCs the matching registration (broker + file + list)', async () => {
    const startCalls: PortbrokerStartInput[] = []
    const stopCalls: Array<{ name: string; reason: string }> = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async (name, reason) => {
        stopCalls.push({ name, reason })
      },
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({ exec: fakeExec(new Set(['coder'])), gcIntervalMs: 1_000_000, portbroker })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'T1',
    })
    expect(existsSync(registrationFilePath('coder'))).toBe(true)

    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })

    await waitFor(() => !existsSync(registrationFilePath('coder')))
    expect(stopCalls).toEqual([{ name: 'coder', reason: 'fatal-auth' }])
    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toHaveLength(0)
  })

  test('fatal broker auth after the container died keeps the registration and lets GC restart it', async () => {
    // given: a brokered registration whose container has since been OOM-killed
    const startCalls: PortbrokerStartInput[] = []
    const stopCalls: Array<{ name: string; reason: string }> = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async (name, reason) => {
        stopCalls.push({ name, reason })
      },
      forwardedPorts: () => [],
    }
    const restartCalls: string[] = []
    let gcEnabled = false
    const exec = stoppedExec('coder', () => ({ exitCode: 137, oomKilled: true, finishedAt: '2026-12-05T15:32:23Z' }))
    daemon = await startDaemon({
      exec: async (args) => (gcEnabled || args[0] !== 'ps' ? exec(args) : { exitCode: 1, stdout: '', stderr: '' }),
      gcIntervalMs: 20,
      portbroker,
      restart: async ({ containerName }) => {
        restartCalls.push(containerName)
        return { ok: true }
      },
    })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'T1',
    })

    // when: the broker's reconnect is rejected before GC has probed the dead container
    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })
    await waitFor(() => stopCalls.length === 1)

    // then: only the broker is retired; the registration survives for GC to restart
    expect(stopCalls).toEqual([{ name: 'coder', reason: 'fatal-auth' }])
    expect(existsSync(registrationFilePath('coder'))).toBe(true)
    gcEnabled = true
    await waitFor(() => restartCalls.length === 1)
    expect(restartCalls).toEqual(['coder'])
  })

  test('fatal broker auth keeps the registration when Docker cannot inspect the container', async () => {
    const startCalls: PortbrokerStartInput[] = []
    const stopCalls: string[] = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async (_name, reason) => {
        stopCalls.push(reason)
      },
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }),
      gcIntervalMs: 1_000_000,
      portbroker,
    })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'T1',
    })

    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })

    await waitFor(() => stopCalls.length === 1)
    expect(stopCalls).toEqual(['fatal-auth'])
    expect(existsSync(registrationFilePath('coder'))).toBe(true)
  })

  test('a fatal-auth decision left pending by an inconclusive inspect is resolved by the next GC probe', async () => {
    // given: Docker cannot answer the fatal-auth inspect, then GC sees the container running
    const startCalls: PortbrokerStartInput[] = []
    let inspects = 0
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    let gcEnabled = false
    daemon = await startDaemon({
      exec: async (args) => {
        if (args[0] === 'ps')
          return gcEnabled ? { exitCode: 0, stdout: 'coder\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: '' }
        inspects += 1
        if (inspects === 1) return { exitCode: 1, stdout: '', stderr: 'docker unavailable' }
        return {
          exitCode: 0,
          stdout: `${'a'.repeat(64)}|true|false|0|0|0001-01-01T00:00:00Z|2026-12-05T15:40:00Z\n`,
          stderr: '',
        }
      },
      gcIntervalMs: 20,
      portbroker,
    })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'T1',
    })
    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })
    await waitFor(() => inspects === 1)
    await expectStable(() => !existsSync(registrationFilePath('coder')), {
      durationMs: 60,
      description: 'an inconclusive inspect dropped the registration',
    })

    // when: Docker answers again
    gcEnabled = true

    // then: the conclusive probe drops the stale registration
    await waitFor(() => !existsSync(registrationFilePath('coder')))
  })

  test('a newer registration supersedes a pending fatal-auth decision', async () => {
    const startCalls: PortbrokerStartInput[] = []
    let inspects = 0
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    let gcEnabled = false
    daemon = await startDaemon({
      exec: async (args) => {
        if (args[0] === 'ps')
          return gcEnabled ? { exitCode: 0, stdout: 'coder\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: '' }
        inspects += 1
        if (inspects === 1) return { exitCode: 1, stdout: '', stderr: 'docker unavailable' }
        return {
          exitCode: 0,
          stdout: `${'a'.repeat(64)}|true|false|0|0|0001-01-01T00:00:00Z|2026-12-05T15:40:00Z\n`,
          stderr: '',
        }
      },
      gcIntervalMs: 20,
      portbroker,
    })
    const registration = {
      kind: 'register' as const,
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' as const },
      brokerToken: 'T1',
    }
    await send(registration)
    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })
    await waitFor(() => inspects === 1)

    // when: the agent re-registers before Docker answers again
    await send({ ...registration, brokerToken: 'T2' })
    gcEnabled = true
    await waitFor(() => inspects >= 3)

    // then: the old decision does not drop the new registration
    await expectStable(() => !existsSync(registrationFilePath('coder')), {
      durationMs: 60,
      description: 'a stale fatal-auth decision dropped a newer registration',
    })
  })

  test('deregister completes while the fatal-auth Docker inspect never answers', async () => {
    const startCalls: PortbrokerStartInput[] = []
    let inspects = 0
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({
      exec: (args) => {
        if (args[0] !== 'inspect') return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
        inspects += 1
        return new Promise(() => {})
      },
      gcIntervalMs: 1_000_000,
      portbroker,
    })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'T1',
    })
    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })
    await waitFor(() => inspects === 1)

    expect((await send({ kind: 'deregister', containerName: 'coder' })).ok).toBe(true)
    expect(existsSync(registrationFilePath('coder'))).toBe(false)
  })

  test('a fatal-auth inspect that resolves after a same-token re-register does not delete it', async () => {
    // given: a fatal auth whose Docker inspect is still pending
    const startCalls: PortbrokerStartInput[] = []
    const inspect = deferred()
    let inspects = 0
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({
      exec: async (args) => {
        if (args[0] !== 'inspect') return { exitCode: 0, stdout: '', stderr: '' }
        inspects += 1
        await inspect.promise
        return {
          exitCode: 0,
          stdout: `${'a'.repeat(64)}|true|false|0|0|0001-01-01T00:00:00Z|2026-12-05T15:40:00Z\n`,
          stderr: '',
        }
      },
      gcIntervalMs: 1_000_000,
      portbroker,
    })
    const registration = {
      kind: 'register' as const,
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' as const },
      brokerToken: 'T1',
    }
    await send(registration)
    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })
    await waitFor(() => inspects === 1)

    // when: the agent re-registers with the same token, then the old inspect answers "running"
    await send(registration)
    inspect.resolve()

    // then: the stale result does not tear down the new registration
    await expectStable(() => !existsSync(registrationFilePath('coder')), {
      durationMs: 60,
      description: 'stale fatal-auth inspect deleted a newer registration',
    })
  })

  test('stale fatal auth (T_old) does not delete a freshly re-registered T_new', async () => {
    const startCalls: PortbrokerStartInput[] = []
    const stopCalls: Array<{ name: string; reason: string }> = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async (name, reason) => {
        stopCalls.push({ name, reason })
      },
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({ exec: fakeExec(new Set(['coder'])), gcIntervalMs: 1_000_000, portbroker })

    const base = {
      kind: 'register' as const,
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' as const },
    }
    await send({ ...base, brokerToken: 'T1' })
    await send({ ...base, brokerToken: 'T2' })
    expect(existsSync(registrationFilePath('coder'))).toBe(true)

    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })

    await expectStable(() => !existsSync(registrationFilePath('coder')), {
      durationMs: 60,
      description: 'T_new registration deleted by stale T_old fatal callback',
    })
    expect(stopCalls).toEqual([])
    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toEqual([{ containerName: 'coder', cwd: '/agent/coder' }])
  })

  test('persisted registrations survive daemon respawn (HTTP restart works against a fresh daemon)', async () => {
    const restartCalls: Array<{ containerName: string; cwd: string }> = []
    const restart = async ({ containerName, cwd }: { containerName: string; cwd: string }) => {
      restartCalls.push({ containerName, cwd })
      return { ok: true as const }
    }

    const d1 = await startDaemon({ exec: fakeExec(new Set(['coder'])), gcIntervalMs: 1_000_000, restart })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      restartToken: 'tok-survives',
    })
    await d1.stop()

    daemon = await startDaemon({ exec: fakeExec(new Set(['coder'])), gcIntervalMs: 1_000_000, restart })

    // status awaits restore; gate on it before asserting list, which is part of
    // the non-blocking readiness surface and otherwise races the async restore.
    const restored = await send({ kind: 'status', containerName: 'coder' })
    expect(restored.ok).toBe(true)

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toEqual([{ containerName: 'coder', cwd: '/agent/coder' }])

    const httpInfo = await send({ kind: 'http-info' })
    expect(httpInfo.ok).toBe(true)
    if (!httpInfo.ok) return
    const port = (httpInfo.result as HttpInfoResult).port

    const ack = await sendHttp(
      { kind: 'restart', containerName: 'coder' },
      { url: `http://127.0.0.1:${port}`, token: 'tok-survives' },
    )
    expect(ack.ok).toBe(true)

    await waitFor(() => restartCalls.length > 0)
    expect(restartCalls).toEqual([{ containerName: 'coder', cwd: '/agent/coder' }])
  })

  test('boot-time restore tolerates corrupted registration files (asserted after restore completes)', async () => {
    const alive = new Set(['good'])
    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000 })
    await send({ kind: 'register', containerName: 'good', cwd: '/agent/good' })
    await daemon.stop()

    await writeFile(join(registrationsDir(), 'broken.json'), '{ this is not json')
    await writeFile(join(registrationsDir(), 'mismatch.json'), JSON.stringify({ containerName: 'other', cwd: '/x' }))

    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000 })

    // `list` is part of the non-blocking readiness surface and does NOT wait for
    // restore, so the first list after boot can race the async restore and read a
    // half-built registry. Gate on a restore-aware RPC (status awaits restore)
    // before asserting authoritative registry state — otherwise this asserts
    // scheduler timing, not corrupted-file tolerance.
    const status = await send({ kind: 'status', containerName: 'good' })
    expect(status.ok).toBe(true)

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations.map((r) => r.containerName).sort()).toEqual(['good'])
  })

  test('a restored registration whose broker start throws does not block other registrations or later RPCs', async () => {
    // given: two persisted registrations; reviving the first one's broker throws
    const alive = new Set(['bad', 'good'])
    const recording: PortbrokerCallbacks = { start: async () => {}, stop: async () => {}, forwardedPorts: () => [] }
    const d1 = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, portbroker: recording })
    for (const name of ['bad', 'good']) {
      await send({
        kind: 'register',
        containerName: name,
        cwd: `/agent/${name}`,
        wsHostPort: 1,
        portForward: { allow: '*' },
        brokerToken: `tok-${name}`,
      })
    }
    await d1.stop()

    // when: a fresh daemon restores them
    const throwing: PortbrokerCallbacks = {
      start: async (input) => {
        if (input.containerName === 'bad') throw new Error('broker boom')
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, portbroker: throwing })

    // then: the other registration is restored and gated RPCs still work
    const status = await send({ kind: 'status', containerName: 'good' })
    expect(status.ok).toBe(true)
    expect((await send({ kind: 'register', containerName: 'fresh', cwd: '/agent/fresh' })).ok).toBe(true)
  })

  test('re-register without broker fields stops the old broker so its stale token cannot GC the registration', async () => {
    // given: a registration with a broker on token T1
    const startCalls: PortbrokerStartInput[] = []
    const stopCalls: Array<{ name: string; reason: string }> = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async (name, reason) => {
        stopCalls.push({ name, reason })
      },
      forwardedPorts: () => [],
    }
    daemon = await startDaemon({ exec: fakeExec(new Set(['coder'])), gcIntervalMs: 1_000_000, portbroker })
    await send({
      kind: 'register',
      containerName: 'coder',
      cwd: '/agent/coder',
      wsHostPort: 12345,
      portForward: { allow: '*' },
      brokerToken: 'T1',
    })

    // when: it re-registers without port forwarding, then the old broker reports fatal auth
    await send({ kind: 'register', containerName: 'coder', cwd: '/agent/coder' })
    expect(stopCalls).toEqual([{ name: 'coder', reason: 'deregistered' }])
    startCalls[0]?.onFatalAuthFailure?.({ brokerToken: 'T1', reason: 'invalid token' })

    // then: the live registration survives
    await expectStable(() => !existsSync(registrationFilePath('coder')), {
      durationMs: 60,
      description: 'portless re-registration deleted by stale broker fatal callback',
    })
    const list = await send({ kind: 'list' })
    expect(list.ok && (list.result as ListResult).registrations).toEqual([
      { containerName: 'coder', cwd: '/agent/coder' },
    ])
  })

  test('boot-time restore revives portbroker for persisted registrations whose container is still alive', async () => {
    const startCalls: PortbrokerStartInput[] = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    const alive = new Set(['with-broker'])

    const d1 = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, portbroker })
    await send({
      kind: 'register',
      containerName: 'with-broker',
      cwd: '/agent/with-broker',
      restartToken: 't',
      wsHostPort: 54321,
      portForward: { allow: '*' },
      brokerToken: 'btok',
    })
    await d1.stop()

    startCalls.length = 0
    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, portbroker })

    // Restore applies registrations (and fires portbroker.start) asynchronously;
    // wait for the broker-start callback rather than racing it right after boot.
    await waitFor(() => startCalls.length === 1)
    expect(startCalls[0]?.containerName).toBe('with-broker')
    expect(startCalls[0]?.cwd).toBe('/agent/with-broker')
    expect(startCalls[0]?.wsHostPort).toBe(54321)
    expect(startCalls[0]?.brokerToken).toBe('btok')
  })

  test('restore during a stopped container preserves broker, tokens, and registration', async () => {
    const startCalls: PortbrokerStartInput[] = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    const name = 'with-broker'
    const d1 = await startDaemon({ exec: fakeExec(new Set([name])), gcIntervalMs: 1_000_000, portbroker })
    await send({
      kind: 'register',
      containerName: name,
      cwd: '/agent/with-broker',
      restartToken: 't',
      wsHostPort: 54321,
      portForward: { allow: '*' },
      brokerToken: 'btok',
    })
    await d1.stop()
    startCalls.length = 0
    const exec: DockerExec = async (args) => {
      if (args[0] === 'ps') return { exitCode: 0, stdout: `${name}\n`, stderr: '' }
      if (args[0] === 'inspect')
        return {
          exitCode: 0,
          stdout: `${'a'.repeat(64)}|false|true|137|6442450944|2026-09-29T04:58:43Z|2026-09-29T04:00:00Z\n`,
          stderr: '',
        }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' }
    }
    const exits: string[] = []
    daemon = await startDaemon({
      exec,
      gcIntervalMs: 20,
      gcMissesToDeregister: 1,
      portbroker,
      onLog: (event) => {
        if (event.kind === 'container-exited') exits.push(event.reason)
      },
    })
    await waitFor(() => startCalls.length === 1)
    expect(startCalls[0]?.brokerToken).toBe('btok')
    expect(exits).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 65))
    expect(daemon.registered()).toEqual([name])
    expect(existsSync(registrationFilePath(name))).toBe(true)
    expect(startCalls).toHaveLength(1)
    expect(exits).toHaveLength(1)
  })

  test('restore seals an OOM it observes even when the container is running again by the next probe', async () => {
    // given: an agent whose run is alive on disk, and a persisted registration
    const agentDir = await mkdtemp(join(tmpdir(), 'hostd-last-words-'))
    const run = { containerId: 'aaaaaaaaaaaa', startedAt: '2026-09-29T04:10:00.000Z', typeclawVersion: '1.0.0' }
    writeLastWords(agentDir, openRun({ version: 1, entries: [] }, run, run.startedAt))
    const name = 'oom-restart'
    const d1 = await startDaemon({ exec: fakeExec(new Set([name])), gcIntervalMs: 1_000_000 })
    await send({ kind: 'register', containerName: name, cwd: agentDir })
    await d1.stop()
    // when: only the restore probe sees the OOM exit; Docker restarted it after
    let inspections = 0
    const exec: DockerExec = async (args) => {
      if (args[0] === 'ps') return { exitCode: 0, stdout: `${name}\n`, stderr: '' }
      if (args[0] === 'inspect') {
        inspections += 1
        return {
          exitCode: 0,
          stdout:
            inspections === 1
              ? `${'a'.repeat(64)}|false|true|137|6442450944|2026-09-29T04:58:43Z|2026-09-29T04:00:00Z\n`
              : `${'a'.repeat(64)}|true|false|0|6442450944|0001-01-01T00:00:00Z|2026-09-29T05:00:00Z\n`,
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' }
    }
    daemon = await startDaemon({ exec, gcIntervalMs: 20 })

    // then: the old run still ends as died with the observed OOM
    await waitFor(() => readLastWords(agentDir).entries[0]?.status === 'died')
    expect(readLastWords(agentDir).entries[0]?.death).toMatchObject({
      exitCode: 137,
      oomKilled: true,
      observedBy: 'hostd',
    })
  })

  test('boot-time restore skips persisted registrations whose container is gone, and unlinks the leftover file', async () => {
    const startCalls: PortbrokerStartInput[] = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }

    const d1 = await startDaemon({
      exec: fakeExec(new Set(['ghost'])),
      gcIntervalMs: 1_000_000,
      portbroker,
    })
    await send({
      kind: 'register',
      containerName: 'ghost',
      cwd: '/agent/ghost',
      restartToken: 't',
      wsHostPort: 54321,
      portForward: { allow: '*' },
      brokerToken: 'btok-old',
    })
    await d1.stop()

    const filePath = registrationFilePath('ghost')
    expect(existsSync(filePath)).toBe(true)

    startCalls.length = 0
    daemon = await startDaemon({ exec: fakeExec(new Set()), gcIntervalMs: 1_000_000, portbroker })

    // Restore runs async; unlinking the gone container's file is its last step,
    // so waiting on the unlink is the deterministic restore-complete signal here.
    // A bare existsSync / list right after startDaemon races restore (the CI flake).
    await waitFor(() => !existsSync(filePath))
    expect(startCalls).toHaveLength(0)

    const list = await send({ kind: 'list' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect((list.result as ListResult).registrations).toEqual([])
  })

  test('boot-time restore tolerates docker probe failures: unknown status still applies the registration', async () => {
    const startCalls: PortbrokerStartInput[] = []
    const portbroker: PortbrokerCallbacks = {
      start: async (input) => {
        startCalls.push(input)
      },
      stop: async () => {},
      forwardedPorts: () => [],
    }
    const flakyExec: DockerExec = async (args) => {
      if (args[0] === 'ps') return { exitCode: 1, stdout: '', stderr: 'docker daemon hiccup' }
      return { exitCode: 1, stdout: '', stderr: 'unknown command' }
    }

    const d1 = await startDaemon({ exec: fakeExec(new Set(['flaky'])), gcIntervalMs: 1_000_000, portbroker })
    await send({
      kind: 'register',
      containerName: 'flaky',
      cwd: '/agent/flaky',
      restartToken: 't',
      wsHostPort: 54321,
      portForward: { allow: '*' },
      brokerToken: 'btok',
    })
    await d1.stop()

    startCalls.length = 0
    daemon = await startDaemon({ exec: flakyExec, gcIntervalMs: 1_000_000, portbroker })

    // Restore is async; wait for the broker-start callback (its observable effect)
    // instead of asserting right after boot, which races the restore.
    await waitFor(() => startCalls.length === 1)
    expect(existsSync(registrationFilePath('flaky'))).toBe(true)
  })

  test('daemon is reachable before a slow boot-time restore completes', async () => {
    // given: a persisted registration whose restore probe (docker ps) blocks
    const d1 = await startDaemon({ exec: fakeExec(new Set(['slow'])), gcIntervalMs: 1_000_000 })
    await send({ kind: 'register', containerName: 'slow', cwd: '/agent/slow', restartToken: 't' })
    await d1.stop()

    const release = deferred()
    const slowExec: DockerExec = async (args) => {
      if (args[0] === 'ps') {
        await release.promise
        return { exitCode: 0, stdout: 'slow\n', stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: 'unknown command' }
    }

    daemon = await startDaemon({ exec: slowExec, gcIntervalMs: 1_000_000 })

    // when: restore is still blocked on the docker probe
    // then: the readiness surface (http-info / list) answers without waiting
    const info = await send({ kind: 'http-info' }, { timeoutMs: 1_000 })
    expect(info.ok).toBe(true)
    const list = await send({ kind: 'list' }, { timeoutMs: 1_000 })
    expect(list.ok).toBe(true)

    release.resolve()
  })

  test('register RPC waits for boot-time restore to complete before mutating the registry', async () => {
    const d1 = await startDaemon({ exec: fakeExec(new Set(['slow'])), gcIntervalMs: 1_000_000 })
    await send({ kind: 'register', containerName: 'slow', cwd: '/agent/slow', restartToken: 't' })
    await d1.stop()

    const release = deferred()
    let probeStarted = false
    const slowExec: DockerExec = async (args) => {
      if (args[0] === 'ps') {
        probeStarted = true
        await release.promise
        return { exitCode: 0, stdout: 'slow\n', stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: 'unknown command' }
    }

    daemon = await startDaemon({ exec: slowExec, gcIntervalMs: 1_000_000 })
    await waitFor(() => probeStarted)

    // given: restore is mid-probe; when a register lands, it must not resolve yet
    let resolved = false
    const registerPromise = send({ kind: 'register', containerName: 'new', cwd: '/agent/new' }).then((r) => {
      resolved = true
      return r
    })
    await expectStable(() => resolved, { durationMs: 50, description: 'register gated on restore' })
    expect(resolved).toBe(false)

    // then: once restore unblocks, the gated register completes
    release.resolve()
    const ack = await registerPromise
    expect(ack.ok).toBe(true)
  })

  test('register invokes kakaoRenewal.start with the registered container and cwd', async () => {
    const starts: KakaoRenewalStartInput[] = []
    const kakaoRenewal: KakaoRenewalCallbacks = {
      start: (input) => {
        starts.push(input)
      },
      stop: async () => {},
      drain: async () => {},
    }
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, kakaoRenewal })

    await send({ kind: 'register', containerName: 'kakao-agent', cwd: '/agent/kakao' })

    expect(starts).toEqual([{ containerName: 'kakao-agent', cwd: '/agent/kakao' }])
  })

  test('deregister calls kakaoRenewal.stop for that container', async () => {
    const stopCalls: string[] = []
    const kakaoRenewal: KakaoRenewalCallbacks = {
      start: () => {},
      stop: async (name) => {
        stopCalls.push(name)
      },
      drain: async () => {},
    }
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, kakaoRenewal })

    await send({ kind: 'register', containerName: 'kakao-agent', cwd: '/agent/kakao' })
    await send({ kind: 'deregister', containerName: 'kakao-agent' })

    expect(stopCalls).toEqual(['kakao-agent'])
  })

  test('daemon.stop() drains kakaoRenewal across all registered containers', async () => {
    const stopCalls: string[] = []
    const kakaoRenewal: KakaoRenewalCallbacks = {
      start: () => {},
      stop: async (name) => {
        stopCalls.push(name)
      },
      drain: async () => {},
    }
    const d = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, kakaoRenewal })

    await send({ kind: 'register', containerName: 'a', cwd: '/agent/a' })
    await send({ kind: 'register', containerName: 'b', cwd: '/agent/b' })
    await d.stop()

    expect(stopCalls.sort()).toEqual(['a', 'b'])
  })

  test('boot-time restore invokes kakaoRenewal.start for persisted registrations whose container is still alive', async () => {
    const starts: KakaoRenewalStartInput[] = []
    const kakaoRenewal: KakaoRenewalCallbacks = {
      start: (input) => {
        starts.push(input)
      },
      stop: async () => {},
      drain: async () => {},
    }
    const alive = new Set(['persistent-kakao'])

    const d1 = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, kakaoRenewal })
    await send({ kind: 'register', containerName: 'persistent-kakao', cwd: '/agent/pk', restartToken: 't' })
    await d1.stop()

    starts.length = 0
    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, kakaoRenewal })

    // Boot-time restore fires kakaoRenewal.start asynchronously; wait for the
    // start callback rather than racing it right after boot (the Windows CI flake).
    await waitFor(() => starts.length === 1)
    expect(starts).toEqual([{ containerName: 'persistent-kakao', cwd: '/agent/pk' }])
  })

  test('register invokes webexRenewal.start with the registered container and cwd', async () => {
    const starts: WebexRenewalStartInput[] = []
    const webexRenewal: WebexRenewalCallbacks = {
      start: (input) => {
        starts.push(input)
      },
      stop: async () => {},
      drain: async () => {},
    }
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, webexRenewal })

    await send({ kind: 'register', containerName: 'webex-agent', cwd: '/agent/webex' })

    expect(starts).toEqual([{ containerName: 'webex-agent', cwd: '/agent/webex' }])
  })

  test('deregister calls webexRenewal.stop for that container', async () => {
    const stopCalls: string[] = []
    const webexRenewal: WebexRenewalCallbacks = {
      start: () => {},
      stop: async (name) => {
        stopCalls.push(name)
      },
      drain: async () => {},
    }
    daemon = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, webexRenewal })

    await send({ kind: 'register', containerName: 'webex-agent', cwd: '/agent/webex' })
    await send({ kind: 'deregister', containerName: 'webex-agent' })

    expect(stopCalls).toEqual(['webex-agent'])
  })

  test('daemon.stop() drains webexRenewal across all registered containers', async () => {
    const stopCalls: string[] = []
    const webexRenewal: WebexRenewalCallbacks = {
      start: () => {},
      stop: async (name) => {
        stopCalls.push(name)
      },
      drain: async () => {},
    }
    const d = await startDaemon({ exec: fakeExec(), gcIntervalMs: 1_000_000, webexRenewal })

    await send({ kind: 'register', containerName: 'a', cwd: '/agent/a' })
    await send({ kind: 'register', containerName: 'b', cwd: '/agent/b' })
    await d.stop()

    expect(stopCalls.sort()).toEqual(['a', 'b'])
  })

  test('boot-time restore invokes webexRenewal.start for persisted registrations whose container is still alive', async () => {
    const starts: WebexRenewalStartInput[] = []
    const webexRenewal: WebexRenewalCallbacks = {
      start: (input) => {
        starts.push(input)
      },
      stop: async () => {},
      drain: async () => {},
    }
    const alive = new Set(['persistent-webex'])

    const d1 = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, webexRenewal })
    await send({ kind: 'register', containerName: 'persistent-webex', cwd: '/agent/pw', restartToken: 't' })
    await d1.stop()

    starts.length = 0
    daemon = await startDaemon({ exec: fakeExec(alive), gcIntervalMs: 1_000_000, webexRenewal })

    // Boot-time restore fires webexRenewal.start asynchronously; wait for the
    // start callback rather than racing it right after boot (the Windows CI flake).
    await waitFor(() => starts.length === 1)
    expect(starts).toEqual([{ containerName: 'persistent-webex', cwd: '/agent/pw' }])
  })

  test('HTTP control falls back to an ephemeral port when the preferred port is busy', async () => {
    const blocker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('blocker') })
    try {
      const events: Array<{ kind: string; preferred?: number; actual?: number }> = []
      daemon = await startDaemon({
        exec: fakeExec(),
        gcIntervalMs: 1_000_000,
        httpPort: blocker.port,
        httpHost: '127.0.0.1',
        onLog: (event) => {
          if (event.kind === 'daemon-http-port-fallback' || event.kind === 'daemon-http-listening') {
            events.push(event as { kind: string; preferred?: number; actual?: number })
          }
        },
      })

      const fallback = events.find((e) => e.kind === 'daemon-http-port-fallback')
      const listening = events.find((e) => e.kind === 'daemon-http-listening')
      expect(fallback).toBeDefined()
      expect(fallback!.preferred).toBe(blocker.port)
      expect(listening).toBeDefined()
      expect(listening!.actual ?? 0).not.toBe(blocker.port)
    } finally {
      blocker.stop(true)
    }
  })

  test('HTTP control uses the preferred port when it is free', async () => {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('probe') })
    const candidatePort = probe.port
    probe.stop(true)

    const events: Array<{ kind: string; port?: number }> = []
    daemon = await startDaemon({
      exec: fakeExec(),
      gcIntervalMs: 1_000_000,
      httpPort: candidatePort,
      httpHost: '127.0.0.1',
      onLog: (event) => {
        if (event.kind === 'daemon-http-listening') events.push(event as { kind: string; port?: number })
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]?.port).toBe(candidatePort)
  })
})
