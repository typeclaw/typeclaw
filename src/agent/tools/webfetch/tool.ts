import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { extractAdaptiveHtml, validateAdaptiveHtmlComplexity } from './adaptive-html'
import { fetchWithLimits, normalizeUrl, parseMimeType, WebFetchError } from './fetch'
import { applyGrep, GrepError } from './strategies/grep'
import { applyJq, JqError } from './strategies/jq'
import { applyRaw } from './strategies/raw'
import { applyReadabilityIsolated } from './strategies/readability-process'
import { applySelector, SelectorError } from './strategies/selector'
import { applySnapshot } from './strategies/snapshot'
import {
  type CompactionStrategy,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  OUTPUT_CAPS,
  type WebFetchDetails,
  type HtmlExtractionAttempt,
} from './types'

const STRATEGY_VALUES = ['readability', 'jq', 'selector', 'grep', 'snapshot', 'raw'] as const

export const webFetchTool = defineTool({
  name: 'web_fetch',
  label: 'Web Fetch',
  description:
    'Fetch one HTTP(S) URL, including a search result you need in full. Rejects private, mixed-address, and non-HTTP(S) targets. ' +
    'If `spawn_subagent` is available, prefer `scout` for multiple fetches, sources, or search-and-fetch loops. Fetch directly for one known URL or when you cannot spawn. ' +
    'Choose `strategy` or let content type decide. HTML defaults to adaptive article Markdown extraction; use the `browser` subagent if needed and available. Explicit `readability` skips adaptive fallback and can return empty output. ' +
    'Use `jq` with `query` or `raw` for JSON; `selector` with `selector` for CSS; `grep` with `pattern` and optional context for matching lines; `snapshot` for the semantic tree; `raw` for an unchanged body.',
  parameters: Type.Object({
    url: Type.String({
      description: 'URL to fetch (http:// or https://). Bare hostnames are rewritten to https://.',
    }),
    strategy: Type.Optional(
      Type.Union(
        STRATEGY_VALUES.map((value) => Type.Literal(value)),
        { description: 'How to compact the response. If omitted, auto-detected from content-type.' },
      ),
    ),
    query: Type.Optional(Type.String({ description: 'jq query (required when strategy="jq")' })),
    selector: Type.Optional(Type.String({ description: 'CSS selector (required when strategy="selector")' })),
    pattern: Type.Optional(Type.String({ description: 'Regex pattern (required when strategy="grep")' })),
    before: Type.Optional(Type.Integer({ description: 'grep -B context lines', minimum: 0 })),
    after: Type.Optional(Type.Integer({ description: 'grep -A context lines', minimum: 0 })),
    limit: Type.Optional(Type.Integer({ description: 'grep: max result lines (default 100)', minimum: 1 })),
    offset: Type.Optional(Type.Integer({ description: 'grep: pagination offset', minimum: 0 })),
    timeout: Type.Optional(
      Type.Integer({
        description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}).`,
        minimum: 1,
        maximum: MAX_TIMEOUT_SECONDS,
      }),
    ),
    antibotWarmup: Type.Optional(
      Type.Union([Type.Literal('auto'), Type.Literal('off')], {
        description:
          'Akamai Bot Manager only. Defaults to `auto`; use `off` to disable warmup. Does not solve script challenges, behavioral checks, CAPTCHAs, or IP reputation blocks.',
      }),
    ),
  }),

  async execute(_toolCallId, params, signal) {
    const startedAt = Date.now()
    const inputUrl = params.url

    let normalizedUrl: string
    try {
      normalizedUrl = normalizeUrl(inputUrl)
    } catch (error) {
      const message = error instanceof WebFetchError ? error.message : `Invalid URL: ${error}`
      return errorResult(inputUrl, message, { startedAt })
    }

    const timeout = clampTimeout(params.timeout)

    let response
    try {
      response = await fetchWithLimits(normalizedUrl, timeout, signal, params.antibotWarmup ?? 'auto')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return errorResult(normalizedUrl, message, { startedAt, finalUrl: normalizedUrl })
    }

    const mime = parseMimeType(response.contentType)
    const resolved = resolveStrategy(params.strategy, mime)
    if (resolved.kind === 'error') {
      return errorResult(normalizedUrl, resolved.message, {
        startedAt,
        finalUrl: response.finalUrl,
        contentType: response.contentType,
        httpStatus: response.httpStatus,
        bytesIn: response.bytesIn,
      })
    }
    const strategy = resolved.strategy
    const autoDetected = resolved.autoDetected

    const validation = validateStrategyArgs(strategy, params)
    if (validation) {
      return errorResult(normalizedUrl, validation, {
        startedAt,
        finalUrl: response.finalUrl,
        contentType: response.contentType,
        httpStatus: response.httpStatus,
        bytesIn: response.bytesIn,
        strategy,
        autoDetected,
      })
    }

    let output: string
    let extractionAttempts: HtmlExtractionAttempt[] | undefined
    try {
      if (strategy === 'readability' && autoDetected) {
        const extracted = await extractAdaptiveHtml(response.body, response.finalUrl, undefined, signal)
        extractionAttempts = extracted.attempts
        if (extracted.kind === 'error') {
          return errorResult(normalizedUrl, extracted.message, {
            startedAt,
            finalUrl: response.finalUrl,
            contentType: response.contentType,
            httpStatus: response.httpStatus,
            bytesIn: response.bytesIn,
            strategy,
            autoDetected,
            extractionAttempts,
          })
        }
        output = extracted.output
      } else {
        if (strategy === 'readability') {
          const complexity = validateAdaptiveHtmlComplexity(response.body)
          if (!complexity.valid) {
            return errorResult(normalizedUrl, complexity.reason, {
              startedAt,
              finalUrl: response.finalUrl,
              contentType: response.contentType,
              httpStatus: response.httpStatus,
              bytesIn: response.bytesIn,
              strategy,
              autoDetected,
            })
          }
        }
        output = await runStrategy(strategy, response.body, response.finalUrl, params, signal)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return errorResult(normalizedUrl, message, {
        startedAt,
        finalUrl: response.finalUrl,
        contentType: response.contentType,
        httpStatus: response.httpStatus,
        bytesIn: response.bytesIn,
        strategy,
        autoDetected,
      })
    }

    const capped = capOutput(output, strategy)
    const details: WebFetchDetails = {
      url: normalizedUrl,
      finalUrl: response.finalUrl,
      strategy,
      autoDetected,
      contentType: response.contentType,
      httpStatus: response.httpStatus,
      bytesIn: response.bytesIn,
      bytesOut: byteLength(capped.text),
      truncated: capped.truncated,
      durationMs: Date.now() - startedAt,
      ...(extractionAttempts === undefined ? {} : { extractionAttempts }),
      ...(response.antibotWarmup?.triggered
        ? {
            antibotWarmup: {
              triggered: true,
              initialStatus: response.antibotWarmup.initialStatus,
              initialSetCookieNames: response.antibotWarmup.initialSetCookieNames,
              replayStatus: response.antibotWarmup.replayStatus,
            },
          }
        : {}),
    }

    return {
      content: [{ type: 'text' as const, text: capped.text }],
      details,
    }
  },
})

type WebFetchParams = {
  url: string
  strategy?: CompactionStrategy
  antibotWarmup?: 'auto' | 'off'
  query?: string
  selector?: string
  pattern?: string
  before?: number
  after?: number
  limit?: number
  offset?: number
  timeout?: number
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_SECONDS
  return Math.min(Math.max(1, Math.floor(value)), MAX_TIMEOUT_SECONDS)
}

type ResolvedStrategy =
  | { kind: 'ok'; strategy: CompactionStrategy; autoDetected: boolean }
  | { kind: 'error'; message: string }

function resolveStrategy(explicit: CompactionStrategy | undefined, mime: string): ResolvedStrategy {
  if (explicit) return { kind: 'ok', strategy: explicit, autoDetected: false }

  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return { kind: 'ok', strategy: 'readability', autoDetected: true }
  }
  if (mime === 'application/json' || mime.endsWith('+json')) {
    return {
      kind: 'error',
      message: 'JSON response — pass `strategy: "jq"` with a `query`, or `strategy: "raw"` to get it untransformed.',
    }
  }
  return { kind: 'ok', strategy: 'raw', autoDetected: true }
}

function validateStrategyArgs(strategy: CompactionStrategy, params: WebFetchParams): string | null {
  if (strategy === 'jq' && !params.query) return 'Missing required arg `query` for strategy "jq".'
  if (strategy === 'selector' && !params.selector) return 'Missing required arg `selector` for strategy "selector".'
  if (strategy === 'grep' && !params.pattern) return 'Missing required arg `pattern` for strategy "grep".'
  return null
}

async function runStrategy(
  strategy: CompactionStrategy,
  body: string,
  url: string,
  params: WebFetchParams,
  signal: AbortSignal | undefined,
): Promise<string> {
  switch (strategy) {
    case 'raw':
      return applyRaw(body)
    case 'readability':
      return (await applyReadabilityIsolated(body, url, signal)).output
    case 'jq':
      try {
        return await applyJq(body, params.query ?? '')
      } catch (error) {
        if (error instanceof JqError) throw new Error(error.message)
        throw error
      }
    case 'selector':
      try {
        return await applySelector(body, params.selector ?? '')
      } catch (error) {
        if (error instanceof SelectorError) throw new Error(error.message)
        throw error
      }
    case 'grep':
      try {
        return applyGrep(body, {
          pattern: params.pattern ?? '',
          before: params.before,
          after: params.after,
          limit: params.limit,
          offset: params.offset,
        })
      } catch (error) {
        if (error instanceof GrepError) throw new Error(error.message)
        throw error
      }
    case 'snapshot':
      return await applySnapshot(body)
  }
}

function capOutput(text: string, strategy: CompactionStrategy): { text: string; truncated: boolean } {
  const cap = OUTPUT_CAPS[strategy]
  if (byteLength(text) <= cap) return { text, truncated: false }
  const head = sliceByBytes(text, cap)
  const fullKb = (byteLength(text) / 1024).toFixed(1)
  const shownKb = (byteLength(head) / 1024).toFixed(1)
  const footer = `\n\n[Output truncated: shown ${shownKb} KB of ${fullKb} KB. Use a more specific strategy or a tighter pattern.]`
  return { text: `${head}${footer}`, truncated: true }
}

function errorResult(
  url: string,
  message: string,
  partial: Partial<WebFetchDetails> & { startedAt: number },
): { content: [{ type: 'text'; text: string }]; details: WebFetchDetails } {
  const { startedAt, ...rest } = partial
  const details: WebFetchDetails = {
    url,
    finalUrl: rest.finalUrl ?? url,
    strategy: rest.strategy ?? 'none',
    autoDetected: rest.autoDetected ?? false,
    contentType: rest.contentType ?? '',
    httpStatus: rest.httpStatus ?? 0,
    bytesIn: rest.bytesIn ?? 0,
    bytesOut: byteLength(message),
    truncated: false,
    durationMs: Date.now() - startedAt,
    ...(rest.antibotWarmup === undefined ? {} : { antibotWarmup: rest.antibotWarmup }),
    ...(rest.extractionAttempts === undefined ? {} : { extractionAttempts: rest.extractionAttempts }),
    error: true,
    message,
  }
  return {
    content: [{ type: 'text' as const, text: message }],
    details,
  }
}

const ENCODER = new TextEncoder()

function byteLength(text: string): number {
  return ENCODER.encode(text).byteLength
}

function sliceByBytes(text: string, maxBytes: number): string {
  const encoded = ENCODER.encode(text)
  if (encoded.byteLength <= maxBytes) return text
  return new TextDecoder('utf-8', { fatal: false }).decode(encoded.slice(0, maxBytes))
}
