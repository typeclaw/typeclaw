import { join } from 'node:path'

import { z } from 'zod'

import { isMissingFileError, readPrivateFile, writePrivateFile } from '@/shared/private-file'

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
// tools cannot read or write (src/sandbox/runtime-private.ts).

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
  return {
    async load(appId, slug) {
      let raw: string
      try {
        raw = await readPrivateFile(path)
      } catch (error) {
        if (!isMissingFileError(error))
          logger.warn(`[github] stored App account unusable, looking it up again: ${describeError(error)}`)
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
        await writePrivateFile(path, JSON.stringify({ appId, slug, id: self.id, login: self.login }))
      } catch (error) {
        logger.warn(
          `[github] could not store the App account; the next start looks it up again: ${describeError(error)}`,
        )
      }
    },
  }
}
