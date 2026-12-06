import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createReviewerSubagent } from '@/bundled-plugins/reviewer/reviewer'
import { configSchema } from '@/config/config'

import { codemodeEnabledForSession, linkedManagedConfig } from './config'

describe('codemode eligibility', () => {
  test('omitted configuration enables unrestricted sessions', () => {
    const settings = configSchema.parse({}).codemode
    const enabled = codemodeEnabledForSession({ settings, origin: { kind: 'tui', sessionId: 'test' }, tools: ['bash'] })
    expect(enabled).toBe(true)
  })

  test('a linked-config layout keeps the default off but honors an explicit opt-in', () => {
    const origin = { kind: 'tui', sessionId: 'test' } as const
    const omitted = configSchema.parse({}).codemode
    expect(codemodeEnabledForSession({ settings: omitted, origin, tools: ['bash'], linkedConfig: true })).toBe(false)
    const optedIn = configSchema.parse({ codemode: { enabled: true } }).codemode
    expect(codemodeEnabledForSession({ settings: optedIn, origin, tools: ['bash'], linkedConfig: true })).toBe(true)
  })

  test('linkedManagedConfig detects a symlinked managed config file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'typeclaw-codemode-linked-'))
    try {
      await writeFile(join(dir, 'typeclaw.json'), '{}\n')
      expect(linkedManagedConfig(dir)).toBe(false)
      await mkdir(join(dir, 'workspace'))
      await writeFile(join(dir, 'workspace', 'cron.json'), '{"jobs":[]}\n')
      await symlink('workspace/cron.json', join(dir, 'cron.json'))
      expect(linkedManagedConfig(dir)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('explicit opt-out disables unrestricted sessions', () => {
    const settings = configSchema.parse({ codemode: { enabled: false } }).codemode
    const enabled = codemodeEnabledForSession({ settings, origin: { kind: 'tui', sessionId: 'test' }, tools: ['bash'] })
    expect(enabled).toBe(false)
  })

  test('explicit configuration enables an unrestricted session', () => {
    const settings = configSchema.parse({ codemode: { enabled: true, origins: ['cron'] } }).codemode
    const enabled = codemodeEnabledForSession({
      settings,
      origin: { kind: 'cron', jobId: 'test', jobKind: 'prompt' },
      tools: ['bash', 'read'],
    })
    expect(enabled).toBe(true)
  })

  test('reviewer remains excluded when its origin is enabled', () => {
    const reviewer = createReviewerSubagent()
    const settings = configSchema.parse({ codemode: { enabled: true, origins: ['subagent'] } }).codemode
    const enabled = codemodeEnabledForSession({
      settings,
      origin: { kind: 'subagent', subagent: 'renamed-reviewer', parentSessionId: 'test' },
      tools: (reviewer.tools ?? []).map((tool) => tool.__builtinTool),
      bashPolicy: reviewer.bashPolicy,
    })
    expect(enabled).toBe(false)
  })

  test('sessions without bash remain excluded', () => {
    const settings = configSchema.parse({ codemode: { enabled: true } }).codemode
    const enabled = codemodeEnabledForSession({ settings, origin: { kind: 'tui', sessionId: 'test' }, tools: ['read'] })
    expect(enabled).toBe(false)
  })

  test('origins outside the configured set remain excluded', () => {
    const settings = configSchema.parse({ codemode: { enabled: true, origins: ['subagent'] } }).codemode
    const enabled = codemodeEnabledForSession({ settings, origin: { kind: 'tui', sessionId: 'test' }, tools: ['bash'] })
    expect(enabled).toBe(false)
  })

  test('unknown origins remain excluded', () => {
    const settings = configSchema.parse({ codemode: { enabled: true } }).codemode
    const enabled = codemodeEnabledForSession({ settings, origin: undefined, tools: ['bash'] })
    expect(enabled).toBe(false)
  })

  test('invalid origins are rejected at the configuration boundary', () => {
    const result = configSchema.safeParse({ codemode: { enabled: true, origins: ['unknown'] } })
    expect(result.success).toBe(false)
  })
})
