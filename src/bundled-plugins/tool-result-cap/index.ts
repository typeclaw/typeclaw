import { z } from 'zod'

import { type ContentPart, definePlugin, type ToolResult } from '@/plugin'

import { type CapOptions, capToolResult } from './cap-result'
import { isSpillPath, SPILLED_TEXT_DETAILS_KEY, spillPathFor, writeSpill } from './spill'

const DEFAULT_IMAGE_MAX_BYTES = 262_144
const DEFAULT_TEXT_MAX_BYTES = 32_768
const MIN_IMAGE_MAX_BYTES = 1_024
const MIN_TEXT_MAX_BYTES = 1_024

// bash and read results are the bulk of replayed tool-result tokens, and with
// the full text spilled to a file a lower cap loses nothing. Over 14 days of
// production transcripts, 10,240 chars spilled 13% of bash and 16% of read
// calls and cut their replayed chars by about 37-39%; at 8,192 the read spill
// rate jumps to 22% (more follow-up reads) for about 7 more points.
const SPILL_TOOLS_TEXT_MAX_BYTES = 10_240
const SPILL_TOOLS = new Set(['bash', 'read'])

export const toolResultCapConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    imageMaxBytes: z.number().int().min(MIN_IMAGE_MAX_BYTES).default(DEFAULT_IMAGE_MAX_BYTES),
    textMaxBytes: z.number().int().min(MIN_TEXT_MAX_BYTES).default(DEFAULT_TEXT_MAX_BYTES),
    exemptTools: z.array(z.string()).default([]),
  })
  .default({
    enabled: true,
    imageMaxBytes: DEFAULT_IMAGE_MAX_BYTES,
    textMaxBytes: DEFAULT_TEXT_MAX_BYTES,
    exemptTools: [],
  })

// Helper for non-plugin call sites (e.g. channel-session-factory's load-time
// pass) to parse the same `tool-result-cap` config block and resolve it to
// the runtime options shape, or `null` when the plugin is disabled. Keeps
// the schema and the disable rule in one place.
export function resolveCapOptionsFromConfig(raw: unknown): CapOptions | null {
  const parsed = toolResultCapConfigSchema.parse(raw)
  if (!parsed.enabled) return null
  return {
    imageMaxBytes: parsed.imageMaxBytes,
    textMaxBytes: parsed.textMaxBytes,
    exemptTools: new Set(parsed.exemptTools),
  }
}

function retainSpilledText(result: ToolResult, original: ContentPart[], limit: number): void {
  const details = result.details
  if (details !== undefined && !isPlainObject(details)) return
  const spilled: Record<string, string> = {}
  original.forEach((part, index) => {
    if (part.type === 'text' && result.content[index] !== part) spilled[index] = part.text.slice(0, limit)
  })
  result.details = { ...details, [SPILLED_TEXT_DETAILS_KEY]: spilled }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
}

export default definePlugin({
  configSchema: toolResultCapConfigSchema,
  plugin: async (ctx) => {
    const { enabled, imageMaxBytes, textMaxBytes, exemptTools } = ctx.config
    if (!enabled) return {}

    const exempt = new Set(exemptTools)
    // Reads of a spill file are never spilled again and keep the configured
    // cap, so a session with read but no bash (the memory logger) still gets a
    // long single line back whole, as it did before spilling.
    const spillReads = new Set<string>()

    return {
      hooks: {
        'tool.before': (event, hookCtx) => {
          if (event.tool === 'read' && isSpillPath(hookCtx.agentDir, event.args.path)) spillReads.add(event.callId)
        },
        'tool.after': async (event) => {
          const readsSpill = spillReads.delete(event.callId)
          // A thrown result is stored from its text alone, so the original kept
          // in `details` would be lost: keep the configured cap, head only.
          const keepConfiguredCap = readsSpill || event.isError === true
          const options = {
            imageMaxBytes,
            textMaxBytes:
              SPILL_TOOLS.has(event.tool) && !keepConfiguredCap
                ? Math.min(textMaxBytes, SPILL_TOOLS_TEXT_MAX_BYTES)
                : textMaxBytes,
            exemptTools: exempt,
          }
          const original = [...event.result.content]
          const writes: Promise<void>[] = []
          let stats = capToolResult(event.tool, event.result, {
            ...options,
            ...(keepConfiguredCap
              ? {}
              : {
                  spill: (text: string) => {
                    writes.push(writeSpill(event.sessionId, text))
                    return spillPathFor(text)
                  },
                }),
          })
          const failed = (await Promise.allSettled(writes)).find((outcome) => outcome.status === 'rejected')
          if (failed?.status === 'rejected') {
            ctx.logger.warn(
              `[tool-result-cap] could not save ${event.tool} call=${event.callId} output, keeping the head only: ${failed.reason instanceof Error ? failed.reason.message : String(failed.reason)}`,
            )
            event.result.content.splice(0, event.result.content.length, ...original)
            stats = capToolResult(event.tool, event.result, options)
          }
          if (stats.textsSpilled > 0) retainSpilledText(event.result, original, textMaxBytes)
          if (stats.imagesReplaced > 0 || stats.textsTruncated > 0 || stats.textsSpilled > 0) {
            ctx.logger.info(
              `[tool-result-cap] capped ${event.tool} call=${event.callId}: imagesReplaced=${stats.imagesReplaced} textsTruncated=${stats.textsTruncated} textsSpilled=${stats.textsSpilled} bytesElided=${stats.bytesElided}`,
            )
          }
        },
      },
    }
  },
})
