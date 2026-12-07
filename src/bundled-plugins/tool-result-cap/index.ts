import { z } from 'zod'

import { definePlugin } from '@/plugin'

import { type CapOptions, capToolResult } from './cap-result'
import { isSpillPath, spillPathFor, writeSpill } from './spill'

const DEFAULT_IMAGE_MAX_BYTES = 262_144
const DEFAULT_TEXT_MAX_BYTES = 32_768
const MIN_IMAGE_MAX_BYTES = 1_024
const MIN_TEXT_MAX_BYTES = 1_024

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

export default definePlugin({
  configSchema: toolResultCapConfigSchema,
  plugin: async (ctx) => {
    const { enabled, imageMaxBytes, textMaxBytes, exemptTools } = ctx.config
    if (!enabled) return {}

    const exempt = new Set(exemptTools)
    // Reads of a spill file keep the head only, so reading one back can never
    // spill it again.
    const spillReads = new Set<string>()

    return {
      hooks: {
        'tool.before': (event, hookCtx) => {
          if (event.tool === 'read' && isSpillPath(hookCtx.agentDir, event.args.path)) spillReads.add(event.callId)
        },
        'tool.after': async (event) => {
          const readsSpill = spillReads.delete(event.callId)
          const options = {
            imageMaxBytes,
            textMaxBytes,
            exemptTools: exempt,
          }
          const original = [...event.result.content]
          const writes: Promise<void>[] = []
          let stats = capToolResult(event.tool, event.result, {
            ...options,
            ...(readsSpill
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
