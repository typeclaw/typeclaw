import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { z } from 'zod'

import type { AdapterId } from './schema'

const markerSchema = z.object({ at: z.number().finite() })
const exclusionsSchema = z.array(z.string())

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      return null
    throw error
  }
}

export async function readLastAlive(agentDir: string, adapter: AdapterId): Promise<number | null> {
  const dir = join(agentDir, 'channels')
  const paths = [join(dir, `${adapter}-catch-up-last-alive.json`)]
  if (adapter === 'github') paths.push(join(dir, 'github-last-alive.json'))
  for (const path of paths) {
    const marker = markerSchema.safeParse(await readJson(path))
    if (marker.success) return marker.data.at
  }
  return null
}

async function writeCatchUpJson(agentDir: string, file: string, value: unknown): Promise<void> {
  const dir = join(agentDir, 'channels')
  await mkdir(dir, { recursive: true })
  const path = join(dir, file)
  const tmp = `${path}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify(value))
  await rename(tmp, path)
}

export function writeLastAlive(agentDir: string, adapter: AdapterId, at: number): Promise<void> {
  return writeCatchUpJson(agentDir, `${adapter}-catch-up-last-alive.json`, { at })
}

export async function readCatchUpExclusions(agentDir: string, adapter: AdapterId): Promise<Set<string>> {
  const raw = await readJson(join(agentDir, 'channels', `${adapter}-catch-up-exclusions.json`))
  const parsed = exclusionsSchema.safeParse(raw)
  return new Set(parsed.success ? parsed.data : [])
}

export function writeCatchUpExclusions(agentDir: string, adapter: AdapterId, exclusions: Set<string>): Promise<void> {
  return writeCatchUpJson(agentDir, `${adapter}-catch-up-exclusions.json`, [...exclusions])
}
