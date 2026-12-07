import type { ContentPart, ToolResult } from '@/plugin'

export type CapOptions = {
  imageMaxBytes: number
  textMaxBytes: number
  exemptTools?: ReadonlySet<string>
  // Saves an oversized text part and returns the path the model can read it
  // back from, or undefined when it could not be saved. Without it (the
  // load-time JSONL pass, a read of a spill file) only the head is kept.
  spill?: (text: string) => string | undefined
}

export type CapStats = {
  imagesReplaced: number
  textsTruncated: number
  textsSpilled: number
  bytesElided: number
}

const ELIDED_MARKER = '[tool-result-cap: '

// `web_fetch` already bounds its own text via per-strategy OUTPUT_CAPS
// (src/agent/tools/webfetch/types.ts: 50KB–200KB; readability gets 200KB on
// purpose), so the flat 32KB textMaxBytes here only collides with it and clips
// every readability fetch to ~8K tokens. Skip TEXT capping for it; image parts
// still hit the image cap below, preserving the binary/base64 bloat protection.
const TEXT_CAP_EXEMPT_TOOLS = new Set(['web_fetch'])

// A capped text part is exactly the placeholder we generated: starts with
// `[tool-result-cap: `, ends with `]`, and contains no inner `]`. The shape
// check exists for idempotency so a previously-capped entry survives a second
// pass untouched — but tight enough that real tool output that merely STARTS
// with the marker (e.g. quotes a prior placeholder then continues with more
// content) still gets capped on its trailing bulk. A prefix-only check would
// be an oversized-text bypass.
const ELIDED_PLACEHOLDER_PATTERN = /^\[tool-result-cap: [^\]]*\]$/

function isElidedPlaceholderText(text: string): boolean {
  return ELIDED_PLACEHOLDER_PATTERN.test(text)
}

export function capContentParts(tool: string, content: ContentPart[], options: CapOptions): CapStats {
  const stats: CapStats = { imagesReplaced: 0, textsTruncated: 0, textsSpilled: 0, bytesElided: 0 }
  if (options.exemptTools?.has(tool)) return stats

  for (let i = 0; i < content.length; i++) {
    const part = content[i]
    if (!part) continue
    if (part.type === 'image') {
      const size = part.data.length
      if (size <= options.imageMaxBytes) continue
      content[i] = {
        type: 'text',
        text: `${ELIDED_MARKER}image ${part.mimeType} elided, ${size} bytes of base64 exceeded imageMaxBytes=${options.imageMaxBytes}]`,
      }
      stats.imagesReplaced += 1
      stats.bytesElided += size
      continue
    }
    if (part.type === 'text') {
      if (TEXT_CAP_EXEMPT_TOOLS.has(tool)) continue
      const size = part.text.length
      if (size <= options.textMaxBytes) continue
      if (isElidedPlaceholderText(part.text)) continue
      const spillPath = options.spill?.(part.text)
      if (spillPath !== undefined) {
        const spilled = spillReplacement(part.text, options.textMaxBytes, spillPath)
        content[i] = { type: 'text', text: spilled.text }
        stats.textsSpilled += 1
        stats.bytesElided += spilled.elided
        continue
      }
      const head = part.text.slice(0, options.textMaxBytes)
      const elided = size - options.textMaxBytes
      const replacement: ContentPart = {
        type: 'text',
        text: `${head}\n\n${ELIDED_MARKER}${elided} bytes truncated from text part; original was ${size} bytes, textMaxBytes=${options.textMaxBytes}]`,
      }
      content[i] = replacement
      stats.textsTruncated += 1
      stats.bytesElided += elided
    }
  }
  return stats
}

// Keeps the head and the tail around a notice naming the spill file, sized so
// the whole part fits in `limit`, so a second pass at the same limit leaves it
// alone.
function spillReplacement(text: string, limit: number, path: string): { text: string; elided: number } {
  const notice = (elided: number) =>
    `\n\n${ELIDED_MARKER}${elided} of ${text.length} chars elided from the middle. The full output is saved at ${path} for this session; read the rest with read (offset/limit), search it with grep, or take a character range of a long line in bash (e.g. tail -c +N | head -c M). textMaxBytes=${limit}]\n\n`
  const budget = Math.max(0, limit - notice(text.length).length)
  const headLength = Math.ceil(budget * 0.75)
  const tailLength = budget - headLength
  const elided = text.length - headLength - tailLength
  return {
    text: `${text.slice(0, headLength)}${notice(elided)}${tailLength > 0 ? text.slice(-tailLength) : ''}`,
    elided,
  }
}

export function capToolResult(tool: string, result: ToolResult, options: CapOptions): CapStats {
  return capContentParts(tool, result.content, options)
}
