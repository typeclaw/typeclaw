import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { z } from 'zod'

import { describeError } from '../../describe-error'
import type { GithubSelfUser } from './auth'

// Resolving a GitHub App's bot account takes an unauthenticated
// GET /users/{slug}[bot], which shares the host IP's 60-per-hour unauthenticated
// limit with every agent and process on that host. Restarting several agents at
// once can exhaust it, and a failed lookup keeps the adapter down, and with it
// every brokered git/gh token. The bot account never changes for an App id and
// slug, so the first successful lookup is reused across restarts.
//
// The store never throws: a missing, unreadable, or unwritable record only means
// the next start looks the account up again. The record decides which events
// count as the bot's own, so it lives in a runtime-private directory that model
// tools cannot read or write (src/sandbox/runtime-private.ts). The directory
// and the record are only trusted as a real directory and a regular file: a link
// could point the store at bytes a model tool can write.

const recordSchema = z.object({
  appId: z.number().int(),
  slug: z.string(),
  id: z.number().int(),
  login: z.string(),
})

export type GithubAppSelfStore = {
  load: (appId: number, slug: string) => Promise<GithubSelfUser | undefined>
  save: (appId: number, slug: string, self: GithubSelfUser) => Promise<void>
}

export const GITHUB_APP_SELF_RELATIVE_DIR = '.typeclaw/github-app'

export function githubAppSelfPath(agentDir: string): string {
  return join(agentDir, GITHUB_APP_SELF_RELATIVE_DIR, 'self.json')
}

export function createGithubAppSelfStore(
  agentDir: string,
  logger: { warn: (message: string) => void },
): GithubAppSelfStore {
  const path = githubAppSelfPath(agentDir)
  const dir = dirname(path)
  return {
    async load(appId, slug) {
      let raw: string
      try {
        raw = await readRegularFile(dir, path)
      } catch (error) {
        const absent =
          error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        if (!absent) logger.warn(`[github] stored App account unusable, looking it up again: ${describeError(error)}`)
        return undefined
      }
      let value: unknown
      try {
        value = JSON.parse(raw)
      } catch {
        return undefined
      }
      const parsed = recordSchema.safeParse(value)
      if (!parsed.success || parsed.data.appId !== appId || parsed.data.slug !== slug) return undefined
      return { id: parsed.data.id, login: parsed.data.login }
    },
    async save(appId, slug, self) {
      try {
        await mkdir(dir, { recursive: true })
        await assertRealDirectory(dir)
        const tmp = `${path}.${randomUUID()}.tmp`
        // `wx` never follows a link planted at the staging name, and the rename
        // replaces a link at `path` instead of writing through it.
        await writeFile(tmp, JSON.stringify({ appId, slug, id: self.id, login: self.login }), { flag: 'wx' })
        try {
          await rename(tmp, path)
        } catch (error) {
          // Best effort: the rename error below is what gets reported.
          await unlink(tmp).catch(() => undefined)
          throw error
        }
      } catch (error) {
        logger.warn(
          `[github] could not store the App account; the next start looks it up again: ${describeError(error)}`,
        )
      }
    },
  }
}

async function assertRealDirectory(dir: string): Promise<void> {
  if (!(await lstat(dir)).isDirectory()) throw new Error(`${dir} is not a directory`)
}

async function readRegularFile(dir: string, path: string): Promise<string> {
  await assertRealDirectory(dir)
  // lstat rejects a link on every platform; O_NOFOLLOW (where it exists) closes
  // the gap if one is swapped in before the open, and O_NONBLOCK keeps a FIFO
  // from stalling the open before the regular-file check.
  if ((await lstat(path)).isSymbolicLink()) throw new Error(`${path} is a link`)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stats = await handle.stat()
    // A second name for the same inode could sit outside the masked directory.
    if (!stats.isFile() || stats.nlink !== 1) throw new Error(`${path} is not a singly linked regular file`)
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}
