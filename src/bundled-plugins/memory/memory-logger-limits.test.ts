import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SessionOrigin } from '@/agent/session-origin'
import { __resetConfigForTesting, reloadConfig } from '@/config/config'
import { rmTempDir } from '@/test-helpers/rm-temp-dir'

import { fastModelLimitsFor } from './memory-logger'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'memory-logger-limits-'))
})
afterEach(async () => {
  __resetConfigForTesting()
  await rmTempDir(dir)
})

test('transcript pages are sized for the chat override the logger runs on', async () => {
  // given: a large global fast model and a smaller one pinned to one Slack workspace
  await writeFile(
    join(dir, 'typeclaw.json'),
    JSON.stringify({
      models: { default: 'openai/gpt-5.4', fast: 'openai/gpt-5.4' },
      modelOverrides: { slack: { match: ['slack:T0123'], models: { fast: 'anthropic/claude-haiku-4-5' } } },
    }),
  )
  reloadConfig(dir)
  const chat = (workspace: string) =>
    ({ kind: 'channel', adapter: 'slack', workspace, chat: 'C1', thread: null }) as SessionOrigin

  // when / then
  expect(fastModelLimitsFor(chat('T0123'))[0]?.contextWindow).toBe(200_000)
  expect(fastModelLimitsFor(chat('T9999'))[0]?.contextWindow).toBe(1_050_000)
  expect(fastModelLimitsFor(undefined)[0]?.contextWindow).toBe(1_050_000)
})
