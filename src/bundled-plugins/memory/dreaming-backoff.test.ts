import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RunSession } from '@/plugin'

import { createDreamingSubagent, type DreamingLogger } from './dreaming'
import { createDreamingBackoff } from './dreaming-backoff'
import { DREAMING_STATE_FILE } from './dreaming-state'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const T0 = Date.parse('2026-05-16T12:00:00.000Z')

let agentDir: string

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-dream-backoff-'))
  await mkdir(join(agentDir, 'memory', 'streams'), { recursive: true })
  await writeFragment('f-1')
})

afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true })
})

async function writeFragment(id: string): Promise<void> {
  const ts = new Date(T0).toISOString()
  await writeFile(
    join(agentDir, 'memory', 'streams', '2026-05-16.jsonl'),
    `${JSON.stringify({ type: 'fragment', id, ts, source: 'ses_test', entry: id, topic: 'topic', body: 'body' })}\n`,
  )
}

// Fires dreaming the way cron does, under a controlled clock and model chain.
function harness() {
  const world = { now: T0, models: 'provider/rejected', session: rejectModel }
  const errors: string[] = []
  const logger: DreamingLogger = { info: () => {}, warn: () => {}, error: () => {} }
  const backoff = createDreamingBackoff({
    models: () => world.models,
    now: () => world.now,
    onStreak: ({ error }) => errors.push(error),
  })
  const subagent = createDreamingSubagent({ logger, backoff, commitMemory: async () => {} })
  let sessions = 0
  async function fire(): Promise<'ran' | 'skipped'> {
    const before = sessions
    const runSession: RunSession = async (override) => {
      sessions += 1
      await world.session(override)
    }
    await subagent.handler!({ userPrompt: '', agentDir, payload: { agentDir } }, runSession).catch(() => {})
    return sessions > before ? 'ran' : 'skipped'
  }
  // Fires every 30 minutes for the given span and returns the minutes that ran.
  async function fireEveryHalfHour(span: number): Promise<number[]> {
    const start = world.now
    const ran: number[] = []
    for (; world.now < start + span; world.now += 30 * MINUTE) {
      if ((await fire()) === 'ran') ran.push((world.now - start) / MINUTE)
    }
    return ran
  }
  return { world, errors, backoff, fire, fireEveryHalfHour }
}

const rejectModel: RunSession = async (override) => {
  override?.onProviderFailure?.(new Error('model is not supported'))
}

describe('dreaming backoff', () => {
  test('retries on the next fire, then after 1, 2, 4 and at most 6 hours', async () => {
    const { fireEveryHalfHour } = harness()

    const ran = await fireEveryHalfHour(27 * HOUR)

    expect(ran.map((minutes) => minutes / 60)).toEqual([0, 0.5, 1.5, 3.5, 7.5, 13.5, 19.5, 25.5])
  })

  test('a fire that lands slightly before its wait ends still retries', async () => {
    const { world, fire } = harness()
    await fire()
    world.now += 30 * MINUTE + 4_000
    await fire()

    world.now += HOUR - 4_000

    expect(await fire()).toBe('ran')
  })

  test('a finished run clears the streak, so the next failure retries on the next fire', async () => {
    const { world, fire, backoff } = harness()
    await fire()
    world.now += 30 * MINUTE
    world.session = async () => {}
    expect(await fire()).toBe('ran')
    expect(backoff.status()).toBeUndefined()

    await writeFragment('f-2')
    world.session = rejectModel
    world.now += 30 * MINUTE
    expect(await fire()).toBe('ran')
    world.now += 30 * MINUTE
    expect(await fire()).toBe('ran')
  })

  test('changing the dreaming models retries on the next fire', async () => {
    const { world, fire, fireEveryHalfHour } = harness()
    await fireEveryHalfHour(4 * HOUR)
    expect(await fire()).toBe('skipped')

    world.models = 'provider/supported'

    expect(await fire()).toBe('ran')
  })

  test('counts a run that ends early without an error', async () => {
    const { world, fire } = harness()
    await mkdir(join(agentDir, 'memory', 'references'), { recursive: true })
    const reference = join(agentDir, 'memory', 'references', 'ref-a.md')
    await writeFile(reference, 'original')
    world.session = async () => writeFile(reference, 'rewritten')

    await fire()
    world.now += 30 * MINUTE
    await fire()
    world.now += 30 * MINUTE

    expect(await fire()).toBe('skipped')
  })

  test('records a failure to save the dreamed ids as the cause', async () => {
    const { world, backoff, fire } = harness()
    await fire()
    world.now += 30 * MINUTE
    world.session = async () => {
      await mkdir(join(agentDir, DREAMING_STATE_FILE))
    }

    await fire()

    expect(backoff.status()?.failures).toBe(2)
    expect(backoff.status()?.error).toContain('EISDIR')
  })

  test('does not count a run that is still in progress', async () => {
    const { world, backoff, fire } = harness()
    await fire()
    world.now += 30 * MINUTE
    let during: number | undefined
    world.session = async () => {
      during = backoff.status()?.failures
    }

    await fire()

    expect(during).toBe(1)
  })

  test('tells the operator once per streak, with the last error', async () => {
    const { errors, fireEveryHalfHour } = harness()

    await fireEveryHalfHour(HOUR)
    expect(errors).toEqual([])
    await fireEveryHalfHour(27 * HOUR)

    expect(errors).toEqual(['model is not supported'])
  })
})
