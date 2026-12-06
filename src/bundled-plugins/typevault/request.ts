import { z } from 'zod'

import { getConfig } from '@/config'
import { CORE_PERMISSIONS } from '@/permissions/builtins'
import { defineTool } from '@/plugin'
import { formatCommand } from '@/sandbox/quote'
import { activeTunnelState, useActiveTunnel } from '@/tunnels/active'
import { promptTunnelName, promptTunnelStatus, type PromptTunnelStatus } from '@/typevault/prompt-tunnel'
import { agentSocketPath, isRoleTier, runtimeConfigRoot } from '@/typevault/vault'

import { vaultRuntime } from './runtime'

export const VAULT_REQUEST_TOOL = 'vault_request'

// How long a one-time value stays redeemable: TypeVault keeps the page open
// for ten minutes, then holds a submitted value ten more for its take.
const REDEEM_WINDOW_MS = 20 * 60 * 1000

const OpenedSchema = z.object({ id: z.string(), url: z.string(), code: z.string() })
const ErrorSchema = z.object({ error: z.object({ message: z.string() }) })

export type RequestStatus = 'opened' | 'tunnel-missing' | 'tunnel-starting' | 'tunnel-down' | 'failed'

// The secret-page tunnel starts on its first request, so start it and wait
// for its URL before reading its status. Aborting ends the wait, not the tunnel.
export async function promptTunnelUrl(signal?: AbortSignal): Promise<PromptTunnelStatus> {
  const runtime = vaultRuntime()
  const name = runtime && promptTunnelName(getConfig(), runtime.agentDir)
  if (name !== undefined) await useActiveTunnel(name, signal)
  return promptTunnelStatus(name, activeTunnelState)
}

export function createVaultRequestTool(tunnelUrl: typeof promptTunnelUrl = promptTunnelUrl) {
  return defineTool({
    description: [
      "Ask the user to store a secret (API key, password, token) in this agent's vault through a one-time web page, so the value never passes through chat or your context.",
      'Returns a link and a match code: send both to the user and tell them to check the code on the page before submitting.',
      "The value is stored under `name` in your role's tier when they submit; nothing comes back to you. Check later with `typevault ls`.",
      'With `ephemeral`, nothing is stored: the value goes once to one bash command you run with the returned request id.',
    ].join(' '),
    parameters: z.object({
      name: z.string().describe('Entry name, e.g. typevault://github/bot or typevault://openai'),
      preset: z
        .enum(['password', 'api_key', 'oauth', 'ssh', 'totp', 'note'])
        .optional()
        .describe('Fields the page asks for; default is a single secret value'),
      reason: z.string().min(1).max(500).describe('Shown to the user on the page: what the secret is for'),
      ephemeral: z
        .boolean()
        .optional()
        .describe(
          'Hand the value once to one command instead of storing it, e.g. a one-time code. Use an ASCII name whose variable `typevault run` can set.',
        ),
    }),
    fileOperands: { nonFile: ['name', 'preset', 'reason'] },
    execute: async (args, ctx) => {
      const runtime = vaultRuntime()
      if (runtime === undefined) return result('failed', 'TypeVault is not enabled for this agent.')
      const name = args.name.trim()
      // Only bash can take an ephemeral value, and bash gets the vault grant only with vault.use.
      if (
        args.ephemeral === true &&
        (ctx.origin === undefined || !runtime.permissions.has(ctx.origin, CORE_PERMISSIONS.vaultUse))
      ) {
        return result(
          'failed',
          'A one-time request needs the vault.use permission, because only bash with a vault grant can take the value. Ask for a stored request instead, or ask the operator for vault.use.',
        )
      }
      const tunnel = await tunnelUrl(ctx.signal)
      if (ctx.signal?.aborted) return result('failed', 'The request was cancelled before the secret page opened.')
      if (tunnel.status === 'tunnel-missing') {
        return result(
          'tunnel-missing',
          'The secret page has no public URL because TypeVault is not enabled at boot. Ask the operator to restart the agent.',
        )
      }
      if (tunnel.status === 'tunnel-starting') {
        return result('tunnel-starting', 'The tunnel for the secret page has no public URL yet; try again in a moment.')
      }
      if (tunnel.status === 'tunnel-down') {
        return result(
          'tunnel-down',
          `The secret page is unavailable because its public tunnel "${tunnel.name}" is down: ${tunnel.detail}. Do not wait for it in this turn. Tell the user you cannot open a secret link right now and why; the operator can check \`typeclaw tunnel status ${tunnel.name}\`.`,
        )
      }
      const role = runtime.roles.get(ctx.sessionId)
      if (role === undefined || !isRoleTier(role)) return result('failed', 'This session has no vault tier.')

      // An ephemeral request is taken later by bash with this same grant, so it must not be renewed meanwhile.
      const token = await runtime.grants.tokenFor(
        ctx.sessionId,
        role,
        args.ephemeral === true ? { validForMs: REDEEM_WINDOW_MS } : {},
      )
      const response = await fetch(`http://typevault/v1/request${args.ephemeral === true ? '/ephemeral' : ''}`, {
        unix: agentSocketPath(runtime.agentDir, runtimeConfigRoot(runtime.agentDir)),
        method: 'POST',
        signal: ctx.signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name, preset: args.preset, reason: args.reason }),
      })
      const body: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const error = ErrorSchema.safeParse(body)
        return result(
          'failed',
          `Could not open the request: ${error.success ? error.data.error.message : response.status}`,
        )
      }
      const opened = OpenedSchema.parse(body)
      // The daemon only knows its loopback address; the page's path and token
      // are what matter, so serve them from the tunnel's current origin.
      const local = new URL(opened.url)
      const link = new URL(`${local.pathname}${local.search}`, tunnel.url).toString()
      if (args.ephemeral === true) {
        // Waiting and taking are bound to the grant that opened the request, which is this session's bash grant too.
        const take = `${formatCommand(['typevault', 'request', name, '--id', opened.id, '--ephemeral', '--'])} <command>`
        return result(
          'opened',
          `Send the user this link and match code. Nothing is stored: once they submit, the value goes once into the env of the command you run in bash with \`${take}\` (it waits for their submission; \`--env NAME\` picks the variable). The command's output is redacted.\nLink: ${link}\nMatch code: ${opened.code}`,
          { link, code: opened.code, id: opened.id },
        )
      }
      return result(
        'opened',
        `Send the user this link and match code. It is stored as ${args.name} in tier "${role}" once they submit.\nLink: ${link}\nMatch code: ${opened.code}`,
        { link, code: opened.code },
      )
    },
  })
}

function result(status: RequestStatus, text: string, extra: Record<string, string> = {}) {
  return { content: [{ type: 'text' as const, text }], details: { status, ...extra } }
}
