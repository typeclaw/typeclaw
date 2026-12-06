import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import type { ReloadRegistry, ReloadResult } from '@/reload'

export type CreateReloadToolOptions = {
  registry: ReloadRegistry
}

export function createReloadTool({ registry }: CreateReloadToolOptions) {
  return defineTool({
    name: 'reload',
    label: 'Reload',
    description:
      'Reload changed on-disk subsystems without restarting. Invalid input leaves that scope unchanged; boot-only settings still require a restart. Omit `scope` to run registered scopes in order except `providers`. Explicit `providers` recreates live channel sessions; use it only after credentials change.',
    parameters: Type.Object({
      scope: Type.Optional(
        Type.String({
          description:
            'Name one scope to reload, such as `config`, `plugins`, or `cron`. Where available, `skills` reports visibility for new sessions; it does not refresh active sessions.',
        }),
      ),
    }),
    execute: async (_id, args) => {
      const items = registry.list()
      if (items.length === 0) {
        return {
          content: [{ type: 'text', text: 'nothing to reload (no reloadable subsystems registered)' }],
          details: { results: [] },
        }
      }

      const scope = (args as { scope?: string }).scope
      if (scope !== undefined && scope.length > 0) {
        const result = await registry.reloadOne(scope)
        return {
          content: [{ type: 'text', text: formatResults([result]) }],
          details: { results: [result] },
        }
      }

      const results: ReloadResult[] = []
      for (const item of items) {
        if (item.scope === 'providers') continue
        results.push(await registry.reloadOne(item.scope))
      }
      return {
        content: [{ type: 'text', text: formatResults(results) }],
        details: { results },
      }
    },
  })
}

function formatResults(results: ReloadResult[]): string {
  const lines = results.map((r) => {
    if (r.ok) return `[${r.scope}] ok: ${r.summary}`
    return `[${r.scope}] failed: ${r.reason}`
  })
  const failedCount = results.filter((r) => !r.ok).length
  const header =
    failedCount === 0
      ? `Reloaded ${results.length} subsystem(s).`
      : `Reloaded ${results.length} subsystem(s); ${failedCount} failed.`
  return [header, ...lines].join('\n')
}
