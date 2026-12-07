import { SPILLED_TEXT_DETAILS_KEY } from '@/bundled-plugins/tool-result-cap/spill'

import { transcriptDigest } from './transcript-cursor'

// This is an extractor view only. The source transcript and its replay
// signatures remain authoritative and are never rewritten.
// `fullToolResults` skips the tool-result clamp, for the reader tool that
// serves the omitted text of records clamped on the current page.
export function projectTranscriptLine(line: string, options: { fullToolResults?: boolean } = {}): string {
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch (error) {
    if (error instanceof SyntaxError) return line
    throw error
  }
  if (!isRecord(entry) || !isRecord(entry.message)) return line
  if (entry.message.role === 'toolResult') {
    const restored = restoreSpilledText(entry, entry.message)
    const full = restored === null ? line : JSON.stringify(restored)
    if (options.fullToolResults === true) return full
    const source = restored ?? entry
    return projectToolResult(source, source.message as Record<string, unknown>) ?? full
  }
  if (entry.message.role !== 'assistant') return line

  const message = { ...entry.message }
  for (const key of ['usage', 'api', 'provider', 'model', 'responseId']) delete message[key]
  if (Array.isArray(message.content)) {
    message.content = message.content.map((block: unknown) => {
      if (!isRecord(block)) return block
      if (block.type === 'toolCall') {
        const content = { ...block }
        delete content.thoughtSignature
        return content
      }
      if (block.type !== 'text' && block.type !== 'thinking') return block
      const content = { ...block }
      delete content.thinkingSignature
      delete content.textSignature
      return content
    })
  }
  return JSON.stringify({ ...entry, message })
}

// The logger extracts durable facts, not full command output. Most tool results
// are well under this (median under 1 KB, three quarters under 4 KB in production
// transcripts); the long tail is raw bash output. The head keeps the start of the
// output and the tail keeps exit status and errors.
export const TOOL_RESULT_HEAD_CHARS = 2048
export const TOOL_RESULT_TAIL_CHARS = 2048

// tool-result-cap keeps the text it spilled in `details`. The logger reads that
// original in place of the spill preview, whose path points into another
// session's scratch dir.
function restoreSpilledText(
  entry: Record<string, unknown>,
  message: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!isRecord(message.details) || !isRecord(message.details[SPILLED_TEXT_DETAILS_KEY])) return null
  const { [SPILLED_TEXT_DETAILS_KEY]: spilled, ...details } = message.details
  const content = Array.isArray(message.content)
    ? message.content.map((block: unknown, index) => {
        const original = spilled[String(index)]
        return isRecord(block) && block.type === 'text' && typeof original === 'string'
          ? { ...block, text: original }
          : block
      })
    : message.content
  return { ...entry, message: { ...message, content, details } }
}

function projectToolResult(entry: Record<string, unknown>, message: Record<string, unknown>): string | null {
  if (!Array.isArray(message.content)) return null
  let clamped = false
  const content = message.content.map((block: unknown) => {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return block
    const text = clampToolOutput(block.text)
    if (text === block.text) return block
    clamped = true
    return { ...block, text }
  })
  return clamped ? JSON.stringify({ ...entry, message: { ...message, content } }) : null
}

function clampToolOutput(text: string): string {
  if (text.length <= TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS) return text
  let headEnd = TOOL_RESULT_HEAD_CHARS
  if (isInsideSurrogatePair(text, headEnd)) headEnd--
  let tailStart = text.length - TOOL_RESULT_TAIL_CHARS
  if (isInsideSurrogatePair(text, tailStart)) tailStart++
  const omitted = text.slice(headEnd, tailStart)
  const dropped = Buffer.byteLength(omitted, 'utf8')
  const notice = `[memory-logger view: ${dropped} bytes of tool output omitted]`
  return `${text.slice(0, headEnd)}\n${notice}\n${keptIncidentLine(omitted)}${text.slice(tailStart)}`
}

// The logger skips incident sequences by this marker. Diagnostics of unbounded
// length can follow it (the sandbox policy note lists every withheld env name),
// so it is not guaranteed to land in the tail. The marker is one JSON line.
const OPERATIONAL_INCIDENT_MARKER = 'TYPECLAW_OPERATIONAL_INCIDENT '

function keptIncidentLine(omitted: string): string {
  const start = omitted.lastIndexOf(OPERATIONAL_INCIDENT_MARKER)
  if (start === -1) return ''
  const end = omitted.indexOf('\n', start)
  return `${omitted.slice(start, end === -1 ? omitted.length : end)}\n`
}

function isInsideSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

// Parent sessions open with the same system-prompt snapshot, so pages would
// otherwise resend it again and again. The fingerprint ignores the record's own
// id, links and timestamps so byte-identical prompts in different sessions match.
export function systemRecordFingerprint(projected: string): string | null {
  let entry: unknown
  try {
    entry = JSON.parse(projected)
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
  if (!isRecord(entry) || !isRecord(entry.message) || entry.message.role !== 'system') return null
  const record: Record<string, unknown> = { ...entry }
  const message: Record<string, unknown> = { ...entry.message }
  for (const key of ['id', 'parentId', 'timestamp']) delete record[key]
  delete message.timestamp
  return transcriptDigest(JSON.stringify({ ...record, message }))
}

export function repeatedSystemRecordStub(id: string, projected: string): string {
  return JSON.stringify({ type: 'repeated-system-record', id, bytes: Buffer.byteLength(projected, 'utf8') })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
