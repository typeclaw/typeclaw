import { lstatSync } from 'node:fs'
import { join } from 'node:path'

import { z } from 'zod'

import type { WrapSystemToolOptions } from '@/agent/plugin-tools'
import type { SessionOrigin } from '@/agent/session-origin'
import { MANAGED_CONFIG_FILES } from '@/config/config-commits'

const origins = ['tui', 'channel', 'cron', 'subagent', 'system'] as const

export const codemodeConfigSchema = z
  .object({
    // Omitted means on, except in a linked-config layout (see
    // linkedManagedConfig); an explicit value always wins.
    enabled: z.boolean().optional(),
    origins: z.array(z.enum(origins)).default([...origins]),
  })
  .strict()
  .default({ origins: [...origins] })

// A raw cell can write a symlinked config's target when it sits in a writable
// zone, past the managed-config guards bash gets. `init` never links these
// files, so such a layout keeps codemode opt-in rather than on by default.
export function linkedManagedConfig(agentDir: string): boolean {
  return MANAGED_CONFIG_FILES.some(
    (file) => lstatSync(join(agentDir, file), { throwIfNoEntry: false })?.isSymbolicLink() === true,
  )
}

export function codemodeEnabledForSession(options: {
  readonly settings: z.infer<typeof codemodeConfigSchema>
  readonly origin: SessionOrigin | undefined
  readonly tools: readonly string[]
  readonly bashPolicy?: WrapSystemToolOptions['bashPolicy']
  readonly linkedConfig?: boolean
}): boolean {
  // Raw JavaScript is arbitrary code, just like unrestricted bash. The command
  // fence is NOT a filesystem policy and cannot be enforced on JavaScript.
  // Use the wrapper's actual policy source, never a list of subagent names.
  return (
    (options.settings.enabled ?? options.linkedConfig !== true) &&
    options.origin !== undefined &&
    options.settings.origins.includes(options.origin.kind) &&
    options.tools.includes('bash') &&
    options.bashPolicy === undefined
  )
}
