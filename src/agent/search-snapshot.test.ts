import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createHookBus } from '@/plugin'

import { buildBuiltinPiToolOverrides } from './plugin-tools'
import { enforceAndPinToolFiles, TOOL_INPUT_MAX_BYTES, TREE_SNAPSHOT_MAX_ENTRIES } from './tool-file-safety'

function searchTools(agentDir: string) {
  const tools = buildBuiltinPiToolOverrides({ agentDir, sessionId: crypto.randomUUID(), hooks: createHookBus() })
  return async (name: 'find' | 'grep', args: Record<string, string>) => {
    const tool = tools.find((candidate) => candidate.name === name)
    if (tool === undefined) throw new Error(`missing ${name}`)
    const result = await tool.execute('call', args as never, undefined, undefined, {} as never)
    return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
  }
}

test.skipIf(process.platform !== 'linux')('outer Git exclusions do not prune a nested Jujutsu checkout', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'search-jj-'))
  try {
    const repo = path.join(agentDir, 'checkout')
    await mkdir(path.join(repo, '.git'), { recursive: true })
    await mkdir(path.join(repo, 'nested', '.jj'), { recursive: true })
    await writeFile(path.join(repo, '.gitignore'), 'notes.txt\n')
    await writeFile(path.join(repo, 'notes.txt'), 'outer needle')
    await writeFile(path.join(repo, 'nested', 'notes.txt'), 'inner needle')
    // Whether the installed rg/fd treat .jj as a boundary varies by version,
    // so assert the pruning invariant on the pinned snapshot itself.
    for (const tool of ['grep', 'find'] as const) {
      const args = { path: 'checkout', pattern: 'needle' }
      const pinned = await enforceAndPinToolFiles({ tool, toolProvenance: 'first-party', args, agentDir })
      try {
        // find pins names only, so assert presence rather than contents.
        expect(existsSync(path.join(args.path, 'nested', 'notes.txt'))).toBe(true)
        expect(existsSync(path.join(args.path, 'notes.txt'))).toBe(false)
      } finally {
        await pinned.cleanup()
      }
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux')('agent-root searches keep the non-repository view', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'search-root-view-'))
  try {
    await mkdir(path.join(agentDir, '.git'))
    await mkdir(path.join(agentDir, 'child'))
    await mkdir(path.join(agentDir, 'nested', '.git'), { recursive: true })
    await writeFile(path.join(agentDir, 'notes.txt'), 'needle')
    await writeFile(path.join(agentDir, 'child', 'notes.txt'), 'needle')
    await writeFile(path.join(agentDir, 'nested', 'notes.txt'), 'needle')
    // A fresh session per call keeps the repeated-call loop guard out of the results.
    const grep = async () => (await searchTools(agentDir)('grep', { path: '.', pattern: 'needle' })).split('\n').sort()
    const all = ['child/notes.txt:1: needle', 'nested/notes.txt:1: needle', 'notes.txt:1: needle']
    // The snapshot omits the agent root's .git, so rg applies no .gitignore:
    // literal, wildcard, and child-directory negation rules all leave results.
    await writeFile(path.join(agentDir, '.gitignore'), 'notes.txt\n')
    expect(await grep()).toEqual(all)
    await writeFile(path.join(agentDir, '.gitignore'), '*.txt\n')
    expect(await grep()).toEqual(all)
    await writeFile(path.join(agentDir, 'child', '.gitignore'), '*.txt\n!keep.txt\n')
    expect(await grep()).toEqual(all)
    // fd applies .gitignore without a repository, past the nested .git too.
    await writeFile(path.join(agentDir, '.gitignore'), 'notes.txt\n')
    expect(await searchTools(agentDir)('find', { path: '.', pattern: 'notes.txt' })).not.toContain('notes.txt')
  } finally {
    await rm(agentDir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux')(
  'checkout searches charge searchable inputs, not an ignored dependency tree',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'search-checkout-'))
    try {
      const repo = path.join(agentDir, 'checkout')
      const deps = path.join(repo, 'node_modules')
      await mkdir(deps, { recursive: true })
      await mkdir(path.join(repo, '.git'))
      await writeFile(path.join(repo, '.gitignore'), '/node_modules/\n')
      await writeFile(path.join(repo, '.source.ts'), 'searchable needle')
      // Both tools read ignore file bodies. A sparse file with a text prefix
      // crosses their byte cap without requiring a large checked-in fixture.
      await writeFile(path.join(deps, '.ignore'), '#'.repeat(8192))
      await truncate(path.join(deps, '.ignore'), TOOL_INPUT_MAX_BYTES.read + 1)
      const search = searchTools(agentDir)
      expect(await search('grep', { path: 'checkout', pattern: 'needle' })).toContain('.source.ts:1: searchable needle')
      expect(await search('find', { path: 'checkout', pattern: '*.ts' })).toBe('.source.ts')

      // Make the very same subtree searchable. Its ignore file must be pinned
      // and charged, not silently truncated or replaced with a live path.
      await rename(deps, path.join(repo, 'vendor'))
      for (const name of ['grep', 'find'] as const) {
        await expect(search(name, { path: 'checkout', pattern: 'needle' })).rejects.toThrow(/byte limit|byte budget/)
      }
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  },
  120_000,
)

test.skipIf(process.platform !== 'linux')(
  'ignored entries do not exhaust grep slots, but included entries do',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'search-entries-'))
    try {
      const repo = path.join(agentDir, 'checkout')
      const build = path.join(repo, 'build')
      await mkdir(build, { recursive: true })
      await mkdir(path.join(repo, '.git'))
      await writeFile(path.join(repo, '.gitignore'), 'build/\n')
      await writeFile(path.join(repo, 'source.ts'), 'needle')
      for (let i = 0; i < TREE_SNAPSHOT_MAX_ENTRIES; i++) await writeFile(path.join(build, `${i}.ts`), '')
      const search = searchTools(agentDir)
      expect(await search('grep', { path: 'checkout', pattern: 'needle' })).toContain('source.ts')
      // Positive wildcards only exclude more, so literal rules beside them still prune.
      await writeFile(path.join(repo, '.gitignore'), 'build/\n*.log\n')
      expect(await search('grep', { path: 'checkout', pattern: 'needle' })).toContain('source.ts')
      await writeFile(path.join(repo, '.gitignore'), 'build/\n!build/\n')
      await expect(search('grep', { path: 'checkout', pattern: 'needle' })).rejects.toThrow(/entry limit/)
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  },
  120_000,
)

test.skipIf(process.platform !== 'linux')(
  'a positive grep glob can reveal ignored files but cannot reveal a masked inode',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'search-masks-'))
    try {
      await writeFile(path.join(agentDir, '.gitignore'), '.env\n')
      await writeFile(path.join(agentDir, '.ignore'), '.env\n*.txt\n')
      await writeFile(path.join(agentDir, '.env'), 'private needle')
      await writeFile(path.join(agentDir, 'public.txt'), 'public needle')
      await symlink('.env', path.join(agentDir, 'alias.txt'))
      const search = searchTools(agentDir)
      const args = { path: '.', pattern: 'needle', glob: '**/*' }
      const result = await search('grep', args)
      expect(result).toContain('public.txt:1: public needle')
      expect(result).not.toContain('private needle')
      for (const operand of ['.env', 'alias.txt']) {
        await expect(search('grep', { path: operand, pattern: 'needle' })).rejects.toThrow(/blocked/)
      }
      await link(path.join(agentDir, '.env'), path.join(agentDir, 'linked.txt'))
      await expect(search('grep', args)).rejects.toThrow(/blocked/)
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'a nested checkout retains its searchable pinned files and Git metadata',
  async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'search-nested-'))
    try {
      const repo = path.join(agentDir, 'checkout')
      const nested = path.join(repo, 'nested')
      await mkdir(path.join(repo, '.git'), { recursive: true })
      await mkdir(nested)
      await writeFile(path.join(nested, '.git'), '')
      await writeFile(path.join(repo, '.git', 'config'), '# metadata needle')
      await writeFile(path.join(repo, '.gitignore'), 'source.ts\n')
      await writeFile(path.join(nested, 'source.ts'), 'pinned needle')
      const search = searchTools(agentDir)
      const result = await search('grep', { path: 'checkout', pattern: 'needle' })
      expect(result).toContain('nested/source.ts:1: pinned needle')
      expect(result).toContain('.git/config:1: # metadata needle')

      const args = { path: 'checkout', pattern: 'needle', glob: '*.ts' }
      const pinned = await enforceAndPinToolFiles({ tool: 'grep', toolProvenance: 'first-party', args, agentDir })
      try {
        await writeFile(path.join(nested, 'source.ts'), 'new content')
        expect(await readFile(path.join(args.path, 'nested', 'source.ts'), 'utf8')).toBe('pinned needle')
      } finally {
        await pinned.cleanup()
      }
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  },
)
