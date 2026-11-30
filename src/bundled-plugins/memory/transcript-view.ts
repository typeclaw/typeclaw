import { transcriptDigest } from './transcript-cursor'

// This is an extractor view only. The source transcript and its replay
// signatures remain authoritative and are never rewritten.
export function projectTranscriptLine(line: string): string {
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch (error) {
    if (error instanceof SyntaxError) return line
    throw error
  }
  if (!isRecord(entry) || !isRecord(entry.message)) return line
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
