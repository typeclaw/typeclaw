import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { scaffold, writeSecrets } from '@/init'
import { rmTempDir } from '@/test-helpers/rm-temp-dir'

import { composeModelList, composeProviderList } from './list'

const MODEL = 'fireworks/accounts/fireworks/routers/kimi-k2p6-turbo'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'typeclaw-compose-list-'))
  for (const name of ['bob', 'alice']) {
    await mkdir(join(root, name))
    await scaffold(join(root, name), { model: MODEL })
  }
  await writeSecrets(join(root, 'alice'), { model: MODEL, apiKey: 'fw_test' })
})

afterEach(async () => {
  await rmTempDir(root)
})

describe('composeProviderList', () => {
  test("lists each agent's own configured providers in name order", () => {
    const { results } = composeProviderList(root, {})

    expect(results.map((r) => r.name)).toEqual(['alice', 'bob'])
    const [alice, bob] = results
    expect(alice?.ok && alice.data.map((p) => p.id)).toEqual(['fireworks'])
    expect(bob?.ok && bob.data).toEqual([])
  })
})

describe('composeModelList', () => {
  test("reports each agent's profiles with its own credential status", () => {
    const { results } = composeModelList(root, {})

    const [alice, bob] = results
    expect(alice?.ok && alice.data.profiles.map((p) => [p.profile, p.ref, p.credentialStatus])).toEqual([
      ['default', MODEL, 'available'],
    ])
    expect(bob?.ok && bob.data.profiles.map((p) => [p.profile, p.credentialStatus])).toEqual([
      ['default', 'missing-credentials'],
    ])
  })
})
