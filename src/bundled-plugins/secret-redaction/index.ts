import { readEnvFile } from '@/init/env-file'
import { definePlugin, type ToolAfterEvent, type ToolBeforeEvent, type ToolBeforeResult } from '@/plugin'
import { REDACT_SECRETS_ENV } from '@/sandbox/env-exposure'
import {
  bashWindow,
  exposedAtCut,
  replaceWindowPrefix,
  windowStarts,
  withholdClippedGrepLines,
  withholdResultText,
} from '@/secrets/window-cut'

import { SecretPlaceholders } from './placeholders'
import { findSecretSpans, type KnownSecret, knownEnvSecrets, type MaskSecret, redactSecrets } from './redact'

export const REDACTION_FAILED =
  '[secret-redaction: output withheld because it could not be scanned for credentials; see the operator log]'
export const DETAILS_OMITTED = '[secret-redaction: omitted]'
// Display-only: the visible part of a credential a window cut. Never restorable,
// so partial credential bytes cannot be written into a file.
export const CLIPPED_MARKER = '«secret-clipped»'
export const WINDOW_WITHHELD =
  '[secret-redaction: withheld this output because a credential at the cut of its display window could not be checked. Read the full output file in smaller pieces, or rerun with less output.]'

const MAX_DETAILS_DEPTH = 32
const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no'])

const PROMPT = `## Redacted credentials

Tool results replace credentials with placeholders like \`«secret:GH_TOKEN#3f2a9c1b7d0e»\`; the real value is never shown to you. To put one into a file, pass the placeholder unchanged to \`write\` or \`edit\` (including \`oldText\`), and the runtime substitutes the value. Other tools receive the placeholder text as is, so in bash use the environment variable (for example \`$GH_TOKEN\`) instead.`

export default definePlugin({
  plugin: async (ctx) => {
    // The switch is read once at boot from the canonical `.env` file only, which
    // model tools can neither read nor write. process.env is not consulted: Bun
    // also loads dotenv variants (`.env.local`, ...) that the agent can write.
    if (isDisabled(readEnvFile(ctx.agentDir).get(REDACT_SECRETS_ENV))) {
      ctx.logger.warn(`secret-redaction: disabled by ${REDACT_SECRETS_ENV}; tool output reaches the model unredacted`)
      return {}
    }
    const placeholders = new SecretPlaceholders()

    return {
      hooks: {
        'session.prompt': (event) => {
          event.prompt += `\n\n${PROMPT}`
        },
        'tool.before': (event) => restoreFileArguments(event, placeholders),
        'tool.after': (event) => {
          try {
            redactToolResult(event, placeholders)
          } catch (error) {
            // Fail closed: a result that could not be scanned never reaches the provider.
            ctx.logger.warn(
              `secret-redaction: withheld a ${event.tool} result that could not be scanned: ${String(error)}`,
            )
            event.result.content = [{ type: 'text', text: REDACTION_FAILED }]
            event.result.details = undefined
          }
        },
        'session.end': (event) => {
          placeholders.forget(event.sessionId)
        },
      },
    }
  },
})

export function redactToolResult(event: ToolAfterEvent, placeholders: SecretPlaceholders): void {
  const known = knownEnvSecrets(process.env)
  const mask: MaskSecret = (label, value) => placeholders.mask(event.sessionId, label, value)
  const redact = (text: string): string => redactSecrets(text, known, mask)
  if (event.tool === 'bash') protectBashWindow(event, known)
  withholdClippedGrepLines(event)
  for (const part of event.result.content) {
    if (part.type === 'text') part.text = redact(part.text)
  }
  if (event.result.details !== undefined) event.result.details = redactDetails(event.result.details, redact, 0)
}

// Only `write` and `edit` get real values back: both put the bytes into a file
// the agent already controls, and a later read of that file is redacted again.
// Every other tool sees the placeholder text, so a placeholder can never be
// turned back into a credential inside a message, URL, or shell command.
export function restoreFileArguments(event: ToolBeforeEvent, placeholders: SecretPlaceholders): ToolBeforeResult {
  if (event.tool !== 'write' && event.tool !== 'edit') return undefined
  const unknown = new Set<string>()
  const restore = (target: Record<string, unknown>, key: string): void => {
    const value = target[key]
    if (typeof value !== 'string') return
    const restored = placeholders.restore(event.sessionId, value)
    for (const placeholder of restored.unknown) unknown.add(placeholder)
    target[key] = restored.text
  }

  const args = event.args
  restore(args, 'content')
  restore(args, 'oldText')
  restore(args, 'newText')
  if (Array.isArray(args.edits)) {
    args.edits = args.edits.map((edit: unknown) => {
      if (edit === null || typeof edit !== 'object') return edit
      const copy = { ...(edit as Record<string, unknown>) }
      restore(copy, 'oldText')
      restore(copy, 'newText')
      return copy
    })
  }

  const clipped = [args.content, args.oldText, args.newText, ...(Array.isArray(args.edits) ? args.edits : [])].some(
    (value) => JSON.stringify(value ?? '').includes(CLIPPED_MARKER),
  )
  if (clipped) {
    return {
      block: true,
      reason: `\`${event.tool}\` was not run: it contains ${CLIPPED_MARKER}, the visible part of a credential that an output window cut. It cannot be restored. Read the complete value (for example from its source file, or by printing less output) to get a full placeholder.`,
    }
  }
  if (unknown.size === 0) return undefined
  return {
    block: true,
    reason: [
      `\`${event.tool}\` was not run: it contains secret placeholders this session cannot restore (${[...unknown].join(', ')}).`,
      'A placeholder only restores in the session whose tool output produced it, and not after a runtime restart.',
      'Read the source again in this session to get a current placeholder, or use the environment variable in bash.',
    ].join(' '),
  }
}

function isDisabled(value: string | undefined): boolean {
  return value !== undefined && DISABLED_VALUES.has(value.trim().toLowerCase())
}

// Pi shows only the tail of long bash output, so a credential can straddle the
// cut: its visible part no longer matches anything. The wrapper hands over pi's
// complete bounded output; any secret found there that crosses the cut has its
// visible part masked, in the display text and in pi's `details.truncation`
// copy. The wrapper supplies the window metadata on every path, timeouts
// included. When the cut cannot be verified (more than pi keeps, or another hook
// already rewrote the window) the result's text is withheld, keeping only pi's
// status line and the structured full-output path.
function protectBashWindow(event: ToolAfterEvent, known: readonly KnownSecret[]): void {
  const truncation = bashWindow(event.result.details)
  if (truncation === undefined) return
  const window = truncation.content ?? ''
  // The raw window duplicates the display text, which an earlier hook may have
  // redacted further, so it only locates the cut and is never stored.
  delete truncation.content
  const exposed = exposedPrefix(event.completeOutput, window, known)
  if (exposed === 0) return
  if (exposed !== undefined && replaceWindowPrefix(event.result.content, window, exposed, CLIPPED_MARKER)) return
  withholdResultText(event, WINDOW_WITHHELD)
}

// Characters at the start of the window that belong to a secret cut by the
// window, 0 when nothing crosses the cut, or undefined when the cut cannot be
// checked. Spans are found in the original complete output.
function exposedPrefix(
  complete: string | undefined,
  window: string,
  known: readonly KnownSecret[],
): number | undefined {
  if (complete === undefined) return undefined
  const cuts = windowStarts(complete, window)
  if (cuts.length === 0) return undefined
  return exposedAtCut(findSecretSpans(complete, known), cuts)
}

// Details are persisted with the transcript, so anything the walker cannot
// scan (a function such as an own `toJSON`, a class instance, an array subclass, a subtree past the
// depth limit) is replaced rather
// than passed through, and object keys are scanned like values.
function redactDetails(value: unknown, redact: (text: string) => string, depth: number): unknown {
  if (typeof value === 'string') return redact(value)
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return DETAILS_OMITTED
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DETAILS_DEPTH) return DETAILS_OMITTED
  const prototype = Object.getPrototypeOf(value)
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype) return DETAILS_OMITTED
    const items: unknown[] = []
    for (let index = 0; index < value.length; index++) items.push(redactDetails(value[index], redact, depth + 1))
    return items
  }
  if (prototype !== Object.prototype && prototype !== null) return DETAILS_OMITTED
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redact(key), redactDetails(item, redact, depth + 1)]),
  )
}
