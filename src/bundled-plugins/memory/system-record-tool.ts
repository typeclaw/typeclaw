import { readFile } from 'node:fs/promises'

import { z } from 'zod'

import { defineTool } from '@/plugin'

import { projectTranscriptLine } from './transcript-view'

// Parent system snapshots are often larger than `read`'s 50 KB line cap, so a
// stubbed record is served here in chunks instead. Tool results whose output the
// page clamped are served the same way, so evidence in the omitted middle stays
// reachable before the page is checkpointed. The default fits the
// default tool-result cap; a lower configured cap keeps this result's first
// line and reports its limit, so the logger can retry with a smaller maxChars.
export const SYSTEM_RECORD_CHUNK_CHARS = 30_000

export function createSystemRecordTool(options: {
  transcriptPath: () => string | undefined
  readableIds: () => ReadonlySet<string>
}) {
  return defineTool({
    description:
      'Full-record reader: returns the full text of a parent system record that the current page shows as a "repeated-system-record" stub, or of a tool result whose output the current page clamped. Pass the record id. The first line of the result names the character range and the next offset; the record text is everything after that first line, and consecutive chunks join with no separator. If the result was cut by tool-result-cap, discard that payload and call again with the same offset and a maxChars at least 200 below the textMaxBytes it reports (the header counts toward the cap); keep that maxChars for the following calls.',
    parameters: z.object({
      id: z.string().min(1),
      offset: z.number().int().nonnegative().optional(),
      maxChars: z.number().int().min(100).max(SYSTEM_RECORD_CHUNK_CHARS).optional(),
    }),
    fileOperands: { nonFile: ['id', 'offset', 'maxChars'] },
    async execute({ id, offset = 0, maxChars = SYSTEM_RECORD_CHUNK_CHARS }) {
      const path = options.transcriptPath()
      if (path === undefined || !options.readableIds().has(id)) {
        throw new Error(`${id} is not a repeated system record or clamped tool result on the current page.`)
      }
      const line = (await readFile(path, 'utf8')).split('\n').find((candidate) => lineId(candidate) === id)
      if (line === undefined) throw new Error(`${id} was not found in the parent transcript.`)
      const text = projectTranscriptLine(line, { fullToolResults: true })
      let end = Math.min(text.length, offset + maxChars)
      if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end--
      const next = end < text.length ? `next offset=${end}` : 'complete'
      const header = `[full record ${id}: characters ${offset}-${end} of ${text.length}; ${next}]`
      return { content: [{ type: 'text' as const, text: `${header}\n${text.slice(offset, end)}` }] }
    },
  })
}

function lineId(line: string): string | undefined {
  try {
    const entry: unknown = JSON.parse(line)
    if (typeof entry !== 'object' || entry === null || !('id' in entry)) return undefined
    return typeof entry.id === 'string' ? entry.id : undefined
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}
