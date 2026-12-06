import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TransformersHost } from './models'

type Manifest = { dependencies: Record<string, string>; overrides: Record<string, string> }

// The bundled transformers loads onnxruntime 1.24.3, which has no Intel Mac binary, so a
// real import would fail when this file runs on one. The Intel cases import by path and
// are unaffected.
mock.module('@huggingface/transformers', () => ({ loadedFrom: 'bundled' }))

// Stands in for `bun install`: records the manifest it was given and lays down a
// stub transformers package, so the real resolve-and-import path runs offline.
function fakeInstall(installs: Manifest[]): TransformersHost['install'] {
  return async (cwd) => {
    installs.push(JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')) as Manifest)
    const pkg = join(cwd, 'node_modules', '@huggingface', 'transformers')
    await mkdir(pkg, { recursive: true })
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({ name: '@huggingface/transformers', version: '4.2.0', main: 'index.js' }),
    )
    await writeFile(join(pkg, 'index.js'), `export const loadedFrom = ${JSON.stringify(cwd)}\n`)
    return { ok: true }
  }
}

function intelMac(installs: Manifest[]): TransformersHost {
  return { platform: 'darwin', arch: 'x64', install: fakeInstall(installs) }
}

describe('importTransformers', () => {
  const originalHome = process.env.TYPECLAW_HOME
  let home: string

  beforeEach(async () => {
    // A fresh home per test keeps each stub at its own path, out of the module cache.
    home = join(tmpdir(), `typeclaw-transformers-${crypto.randomUUID()}`)
    process.env.TYPECLAW_HOME = home
    await mkdir(home, { recursive: true })
  })

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.TYPECLAW_HOME
    else process.env.TYPECLAW_HOME = originalHome
    await rm(home, { recursive: true, force: true })
  })

  test('Intel Mac loads transformers from an install that pins onnxruntime 1.23.2, installing once', async () => {
    const { importTransformers } = await import('./models')
    const { intelMacTransformersDir } = await import('./paths')
    const installs: Manifest[] = []

    const first = (await importTransformers(intelMac(installs))) as unknown as { loadedFrom: string }
    await importTransformers(intelMac(installs))

    expect(first.loadedFrom).toBe(intelMacTransformersDir())
    expect(installs).toHaveLength(1)
    expect(installs[0]?.overrides).toEqual({ 'onnxruntime-node': '1.23.2', 'onnxruntime-common': '1.23.2' })
    expect(installs[0]?.dependencies['@huggingface/transformers']).toMatch(/^\d+\.\d+\.\d+/)
  })

  test('an abandoned install is rebuilt from empty instead of reused', async () => {
    const { importTransformers } = await import('./models')
    const { intelMacTransformersDir } = await import('./paths')
    // given: an install killed mid-way left a partial tree and no completion marker
    const leftover = join(intelMacTransformersDir(), 'node_modules', 'onnxruntime-node', 'partial')
    await mkdir(join(leftover, '..'), { recursive: true })
    await writeFile(leftover, '')
    const installs: Manifest[] = []

    const loaded = (await importTransformers(intelMac(installs))) as unknown as { loadedFrom: string }

    expect(installs).toHaveLength(1)
    expect(await Bun.file(leftover).exists()).toBe(false)
    expect(loaded.loadedFrom).toBe(intelMacTransformersDir())
  })

  test('a failed install surfaces the reason and the next call retries', async () => {
    const { importTransformers } = await import('./models')
    const failing: TransformersHost = {
      platform: 'darwin',
      arch: 'x64',
      install: async () => ({ ok: false, reason: 'registry unreachable' }),
    }
    const installs: Manifest[] = []

    await expect(importTransformers(failing)).rejects.toThrow('registry unreachable')
    await importTransformers(intelMac(installs))

    expect(installs).toHaveLength(1)
  })

  test('other hosts load the bundled transformers without installing', async () => {
    const { importTransformers } = await import('./models')
    const installs: Manifest[] = []

    const loaded = (await importTransformers({
      platform: 'darwin',
      arch: 'arm64',
      install: fakeInstall(installs),
    })) as unknown as { loadedFrom: string }

    expect(installs).toHaveLength(0)
    expect(loaded.loadedFrom).toBe('bundled')
  })
})
