import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  bodyFingerprint,
  createCronRunStatsStore,
  CRON_RUN_WINDOW,
  promptFingerprint,
  readCronJobRunStats,
} from './run-stats'

const quiet = { warn: () => {} }
let agentDir: string

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-cron-run-stats-'))
})

afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true })
})

const run = (at: number) => ({ at, tokens: 10, calls: 1, noop: true, prompt: 'p' })

test('the record survives a new store and keeps only the last runs', async () => {
  const first = createCronRunStatsStore(agentDir, quiet)
  for (let i = 0; i < CRON_RUN_WINDOW + 3; i++) void first.record('feed', run(i))
  await first.record('feed', run(100), { selfRevisedAt: 500 })
  await first.record('other', run(1))

  const reopened = createCronRunStatsStore(agentDir, quiet)
  const stats = await reopened.get('feed')
  expect(stats.runs).toHaveLength(CRON_RUN_WINDOW)
  expect(stats.runs.at(-1)?.at).toBe(100)
  expect(stats.lastSelfRevisionAt).toBe(500)

  // A later run without a revision keeps the marker.
  await reopened.record('feed', run(101))
  expect((await readCronJobRunStats(agentDir, 'feed')).lastSelfRevisionAt).toBe(500)
  expect((await readCronJobRunStats(agentDir, 'other')).runs).toHaveLength(1)
})

test('begin marks the launched prompt until the run is recorded', async () => {
  const store = createCronRunStatsStore(agentDir, quiet)
  await store.begin('feed', { prompt: 'check the feed' }, 1)
  expect((await store.get('feed')).activePrompt).toBeString()
  await store.record('feed', run(1))
  expect((await store.get('feed')).activePrompt).toBeUndefined()
})

test('a run that stopped after revising its prompt is charged the revision on the next start', async () => {
  // given: a run began with the old prompt and never recorded its end
  const store = createCronRunStatsStore(agentDir, quiet)
  await store.begin('feed', { prompt: 'old prompt' }, 1)

  // when: the next run starts with the revised prompt
  await createCronRunStatsStore(agentDir, quiet).begin('feed', { prompt: 'new prompt' }, 500)

  // then
  expect((await store.get('feed')).lastSelfRevisionAt).toBe(500)
})

test('an unreadable record leaves no mark, and the next recorded run replaces it', async () => {
  const path = join(agentDir, '.typeclaw', 'cron-runs', 'stats.json')
  await Bun.write(path, '{not json')
  const store = createCronRunStatsStore(agentDir, quiet)

  await store.begin('feed', { prompt: 'check the feed' }, 1)
  expect(await Bun.file(path).text()).toBe('{not json')

  await store.record('feed', run(2))
  expect((await store.get('feed')).runs).toHaveLength(1)
})

test('a missing or malformed record reads as empty', async () => {
  expect(await readCronJobRunStats(agentDir, 'feed')).toEqual({ runs: [] })
  await Bun.write(join(agentDir, '.typeclaw', 'cron-runs', 'stats.json'), '{not json')
  expect(await readCronJobRunStats(agentDir, 'feed')).toEqual({ runs: [] })
})

test('a job without a check keeps its prompt fingerprint; a check makes it a different body', () => {
  expect(bodyFingerprint({ prompt: 'p' })).toBe(promptFingerprint('p'))
  expect(bodyFingerprint({ prompt: 'p', check: ['true'] })).not.toBe(promptFingerprint('p'))
  expect(bodyFingerprint({ prompt: 'p', check: ['true'] })).not.toBe(bodyFingerprint({ prompt: 'p', check: ['false'] }))
})

test('quiet check fires are counted in a row until the next recorded run', async () => {
  const store = createCronRunStatsStore(agentDir, quiet)

  expect(await store.recordQuiet('feed')).toBe(1)
  expect(await store.recordQuiet('feed')).toBe(2)
  await store.record('feed', run(1))
  expect((await store.get('feed')).quietFires).toBeUndefined()
  expect(await store.recordQuiet('feed')).toBe(1)
})

test('failed check fires are counted in a row until a quiet fire or a recorded run', async () => {
  const store = createCronRunStatsStore(agentDir, quiet)

  expect(await store.recordFailedCheck('feed')).toBe(1)
  expect(await store.recordFailedCheck('feed')).toBe(2)
  await store.recordQuiet('feed')
  expect((await store.get('feed')).failedChecks).toBeUndefined()
  expect(await store.recordFailedCheck('feed')).toBe(1)
  await store.record('feed', run(1))
  expect((await store.get('feed')).failedChecks).toBeUndefined()
  expect(await store.recordFailedCheck('feed')).toBe(1)
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a quiet fire whose count cannot be saved reports an unknown count',
  async () => {
    // given: a readable record in a directory that no longer accepts writes
    const store = createCronRunStatsStore(agentDir, quiet)
    expect(await store.recordQuiet('feed')).toBe(1)
    const dir = join(agentDir, '.typeclaw', 'cron-runs')
    await chmod(dir, 0o500)
    try {
      // when / then
      expect(await store.recordQuiet('feed')).toBeUndefined()
    } finally {
      await chmod(dir, 0o700)
    }
  },
)
