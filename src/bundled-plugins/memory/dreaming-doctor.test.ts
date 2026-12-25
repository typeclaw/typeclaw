import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDreamingBackoff } from './dreaming-backoff'
import { runDreamingDoctor } from './dreaming-doctor'
import { addDreamedIds, emptyState, saveDreamingState } from './dreaming-state'

const HOUR = 60 * 60_000
const T0 = Date.parse('2026-05-16T12:00:00.000Z')
const schedule = '*/30 * * * *'

let agentDir: string

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-dream-doctor-'))
  await mkdir(join(agentDir, 'memory', 'streams'), { recursive: true })
  const ts = new Date(T0).toISOString()
  await writeFile(
    join(agentDir, 'memory', 'streams', '2026-05-16.jsonl'),
    `${JSON.stringify({ type: 'fragment', id: 'f-1', ts, source: 'ses_test', entry: 'e', topic: 'topic', body: 'body' })}\n`,
  )
})

afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true })
})

describe('runDreamingDoctor', () => {
  test('warns once a fragment has waited more than a day, even with no failure on record', async () => {
    const backoff = createDreamingBackoff({ models: () => '' })

    expect((await runDreamingDoctor(agentDir, { schedule, backoff, now: T0 + 23 * HOUR })).status).toBe('ok')
    const result = await runDreamingDoctor(agentDir, { schedule, backoff, now: T0 + 25 * HOUR })

    expect(result.status).toBe('warning')
    expect(result.message).toContain('25 hours')
  })

  test('does not warn before a sparse schedule had its chance to run', async () => {
    const backoff = createDreamingBackoff({ models: () => '' })

    const result = await runDreamingDoctor(agentDir, { schedule: '0 0 1 1 *', backoff, now: T0 + 72 * HOUR })

    expect(result.status).toBe('ok')
  })

  test('warns after a day when a weekly fire has already missed the fragment', async () => {
    const backoff = createDreamingBackoff({ models: () => '' })
    // Cron fields are local time, so build a weekly fire two hours after the fragment.
    const fire = new Date(T0 + 2 * HOUR)
    const weekly = `${fire.getMinutes()} ${fire.getHours()} * * ${fire.getDay()}`

    const result = await runDreamingDoctor(agentDir, { schedule: weekly, backoff, now: T0 + 25 * HOUR })

    expect(result.status).toBe('warning')
  })

  test('gives an ambient fragment its day of waiting before counting it as stalled', async () => {
    const ts = new Date(T0).toISOString()
    await writeFile(
      join(agentDir, 'memory', 'streams', '2026-05-16.jsonl'),
      `${JSON.stringify({ type: 'fragment', id: 'f-1', ts, source: 'channel:slack:T0:C0', entry: 'e', topic: 'topic', body: 'body', kind: 'ambient' })}\n`,
    )
    const backoff = createDreamingBackoff({ models: () => '' })

    expect((await runDreamingDoctor(agentDir, { schedule, backoff, now: T0 + 47 * HOUR })).status).toBe('ok')
    expect((await runDreamingDoctor(agentDir, { schedule, backoff, now: T0 + 49 * HOUR })).status).toBe('warning')
  })

  test('includes the last error and the next try while dreaming is paused', async () => {
    const now = T0 + 25 * HOUR
    const backoff = createDreamingBackoff({ models: () => '', now: () => now })
    for (let run = 0; run < 3; run++) {
      await backoff.attempt(() => Promise.reject(new Error('model is not supported'))).catch(() => {})
    }

    const result = await runDreamingDoctor(agentDir, { schedule, backoff, now })

    expect(result.status).toBe('warning')
    expect(result.details?.join('\n')).toContain('model is not supported')
    expect(result.details?.join('\n')).toContain('paused after 3 failed runs')
  })

  test('is ok when nothing is waiting', async () => {
    await saveDreamingState(agentDir, addDreamedIds(emptyState(), '2026-05-16', ['f-1'], 'now'))
    const backoff = createDreamingBackoff({ models: () => '' })

    expect((await runDreamingDoctor(agentDir, { schedule, backoff, now: T0 + 25 * HOUR })).status).toBe('ok')
  })
})
