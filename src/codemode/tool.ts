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
    // A fenced session's tool.bash still goes through its fence; raw code gets
    // no writes outside the session /tmp and no network.
    readOnly: options.wrappers.bashPolicy !== undefined,
  })
  const tool = wrapSystemTool(
    defineTool({
      name: 'codemode',
      label: 'codemode',
      description:
        'Run foreground JavaScript in a persistent, sandboxed Bun kernel. Await active `tool.*` calls with their normal arguments. Use `parallel(thunks)` (up to 8 workers) and `text(result, maxChars = 2000)`; `print` or `display` only selected output. ' +
        'Check `result.isError` for ordinary tool failures; only refused or unavailable calls, invalid arguments, and cancellation reject. `tool.grep` returns `No matches found` on zero matches; use `literal: true` for plain text. Ripgrep regex requires escaping metacharacters and does not support lookaround. ' +
        'No recursive calls, orchestration, posting, role changes, or MCP dispatch. Timeout defaults to 30s, caps at 60s, and resets the kernel. Load modules with `await import(...)`. ' +
        "Each `tool.*` result keeps its tool's size cap; fetch large inputs in bounded pieces." +
        (options.wrappers.bashPolicy === undefined
          ? ''
          : ' Here raw code is read-only except /tmp, and `tool.bash` keeps its command restrictions.'),
      parameters: Type.Object({
        code: Type.String({ maxLength: CODEMODE_LIMITS.codeBytes }),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: CODEMODE_LIMITS.maxTimeoutMs })),
      }),
      async execute(_id, args, signal, _onUpdate, context) {
        if (!eligible()) {
          await kernel.dispose()
          throw new CodemodeError('refused', 'codemode requires active bash in an enabled origin')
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
