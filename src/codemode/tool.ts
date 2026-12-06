import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { z } from 'zod'

import type { WrapSystemToolOptions } from '@/agent/plugin-tools'
import { wrapSystemTool } from '@/agent/plugin-tools'
import { wrapToolDefinitionWithBudget, type BudgetState, type ToolResultBudget } from '@/agent/tool-result-budget'
import { noopPermissionService } from '@/permissions/permissions'

import { codemodeEnabledForSession, linkedManagedConfig, type codemodeConfigSchema } from './config'
import { createCodemodeDispatch } from './dispatch'
import { CODEMODE_LIMITS, CodemodeError } from './protocol'
import { createSandboxedCodemodeKernel } from './sandbox'

export const CODEMODE_PROMPT_HINT =
  'Use codemode to keep large tool output out of your context: fetch, filter or compute in the cell, and print only the answer; unprinted data never reaches you. ' +
  'It also runs steps where the next call depends on the last result in one call: ' +
  "const root = 'src'; const hits = await tool.grep({ pattern: 'openDoor', path: root }); " +
  "const files = [...new Set(text(hits).split('\\n').filter((l) => l.includes(':')).map((l) => root + '/' + l.split(':')[0]))].slice(0, 5); " +
  'const bodies = await parallel(files.map((f) => () => tool.read({ path: f }))); ' +
  'for (const [i, b] of bodies.entries()) print(files[i], text(b, 1500)). ' +
  'Independent reads alone do not need codemode; call those tools directly. ' +
  "text(result, maxChars) extracts a tool result's text; never print whole result objects. " +
  'JavaScript bindings persist in this session until idle expiry, authority changes, or kernel failure. ' +
  'Only printed/displayed output is returned. Await all work; no background cells, install helpers, or Python cells.'

let warnedLinkedConfig = false

function warnLinkedConfigOnce(): void {
  if (warnedLinkedConfig) return
  warnedLinkedConfig = true
  console.warn(
    '[codemode] off by default here: typeclaw.json or cron.json is a symlink, and raw cells could edit its target past the config guards. Replace it with a regular file, or set codemode.enabled to true to opt in.',
  )
}

export function registerCodemodeTool(options: {
  readonly settings: z.infer<typeof codemodeConfigSchema>
  readonly tools: ToolDefinition[]
  readonly activeNames: string[]
  readonly getActiveNames: () => readonly string[]
  readonly wrappers: WrapSystemToolOptions
  readonly budget?: ToolResultBudget
  readonly budgetState?: BudgetState
}): { dispose(): Promise<void> } | undefined {
  const eligible = () =>
    codemodeEnabledForSession({
      settings: options.settings,
      origin: options.wrappers.getOrigin?.(),
      tools: options.getActiveNames(),
      bashPolicy: options.wrappers.bashPolicy,
      linkedConfig: linkedManagedConfig(options.wrappers.agentDir),
    })
  if (!eligible()) {
    if (options.settings.enabled === undefined && linkedManagedConfig(options.wrappers.agentDir)) {
      warnLinkedConfigOnce()
    }
    return undefined
  }
  const kernel = createSandboxedCodemodeKernel({
    getGithubSelf: options.wrappers.getGithubSelf,
    agentDir: options.wrappers.agentDir,
    sessionId: options.wrappers.sessionId,
    permissions: options.wrappers.permissions ?? noopPermissionService,
    getOrigin: () => options.wrappers.getOrigin?.(),
  })
  const tool = wrapSystemTool(
    defineTool({
      name: 'codemode',
      label: 'codemode',
      description:
        'Run a foreground JavaScript cell in a persistent, bash-sandboxed Bun kernel. ' +
        'Use await tool.read/grep/find/ls/bash/write/edit/web_search/web_fetch with their normal arguments, ' +
        "parallel(thunks) (up to 8 workers), print/display(value), and text(result, maxChars = 2000) to extract a result's text. " +
        'Tool calls return the normal content/details object; print selected text, not whole results. ' +
        'A failed tool call (a nonzero bash exit such as git grep with no match, a missing path, a denial) resolves with isError: true and the error text; check result.isError before using a result. ' +
        'A tool.grep with zero matches is not a failure: it returns "No matches found". ' +
        'Only refused or unavailable tools, invalid arguments, and cancellation reject. ' +
        'tool.grep patterns are ripgrep regex: escape ( ) [ ] and . as \\\\(, lookaround is unsupported, and literal:true matches plain text. ' +
        'Only active tools are callable; recursion, orchestration, posting, role changes and MCP dispatch are refused. ' +
        '30s default, 60s hard maximum; timeout kills the kernel. Output is capped at 64 KiB / 1000 lines. ' +
        'No background cells, package installation helpers or Python. Use await import(...) for modules.',
      parameters: Type.Object({
        code: Type.String({ maxLength: CODEMODE_LIMITS.codeBytes }),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: CODEMODE_LIMITS.maxTimeoutMs })),
      }),
      async execute(_id, args, signal, _onUpdate, context) {
        if (!eligible()) {
          await kernel.dispose()
          throw new CodemodeError('refused', 'codemode requires active, unrestricted bash in an enabled origin')
        }
        const result = await kernel.run(args.code, {
          signal,
          timeoutMs: args.timeoutMs,
          dispatch: createCodemodeDispatch({
            tools: options.tools,
            getActiveNames: options.getActiveNames,
            context,
          }),
        })
        if (result.isError) throw new CodemodeError('closed', result.text)
        return {
          content: [{ type: 'text', text: result.text || '(no output)' }],
          details: {
            truncated: result.truncated,
            restarted: result.restarted,
            toolCalls: result.toolCalls,
            failedToolCalls: result.failedToolCalls,
            succeededToolCalls: result.succeededToolCalls,
          },
        }
      },
    }),
    options.wrappers,
  )
  options.tools.push(
    options.budget && options.budgetState
      ? wrapToolDefinitionWithBudget(tool, options.budget, options.budgetState)
      : tool,
  )
  options.activeNames.push('codemode')
  return { dispose: () => kernel.dispose() }
}
