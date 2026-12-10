import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { z } from 'zod'

import type { SessionOrigin } from '@/agent/session-origin'
import { adapterNamespace } from '@/channels/adapter-namespace'
import { turnAuthorsForEntry } from '@/channels/turn-authors'
import { defineTool } from '@/plugin'
import { formatLocalDate } from '@/shared'

import { appendFragment, type FragmentsAppendedHook, type ReferenceSlugResolver } from './append-fragment'
import { streamFilePath } from './paths'
import { sanitizeProvenanceName } from './provenance-sanitize'
import { newEventId, timestampFromId } from './stream-events'
import type { FragmentProvenance, WatermarkEvent } from './stream-events'
import { appendEvents } from './stream-io'
import { transcriptEntryId } from './transcript-cursor'

export type { FragmentsAppendedHook, ReferenceSlugResolver } from './append-fragment'

// Lets the memory-logger thread its spawn-time `payload.origin` into the append
// tool so `where` is stamped server-side. A provider closure (not a static
// value) because the same factory builds tools whose origin is only known later.
export type OriginProvider = () => SessionOrigin | undefined

// Returns the set of reference slugs the agent is allowed to cite from
// `references[]`: every reference that exists on disk (a `store_reference` call
// writes the file synchronously before returning the slug, so a same-run store
// is already on disk by append time). Lets the append tool strip hallucinated
// slugs the model invents without ever calling `store_reference`.
export type TranscriptPathProvider = () => string | undefined

export type CreateAppendToolOptions = {
  onFragmentsAppended?: FragmentsAppendedHook
  originProvider?: OriginProvider
  referenceSlugResolver?: ReferenceSlugResolver
  transcriptPathProvider?: TranscriptPathProvider
  validateCheckpoint?: (source: string, checkpoint: string, entry?: string) => void
  deferWatermark?: () => boolean
  beginWrite?: () => (() => void) | undefined
}

// Stamped fields are the stable channel coordinates only. Author identity is
// deliberately excluded: a channel session sees many speakers and the origin's
// `lastInboundAuthorId` is just the spawn-time one, so attributing it to every
// fragment would misattribute fragments about earlier speakers. `who` is the
// LLM's job, per fragment, from the transcript speaker line.
export function provenanceFromOrigin(origin: SessionOrigin | undefined): FragmentProvenance | undefined {
  if (origin === undefined || origin.kind !== 'channel') return undefined
  const where: FragmentProvenance = {
    adapter: origin.adapter,
    workspace: origin.workspace,
    chat: origin.chat,
    thread: origin.thread,
  }
  // workspaceName/chatName are external channel data force-committed to memory.
  // The agent cannot rewrite them (they come from the origin, not a tool arg),
  // so a credential-shaped name is dropped rather than thrown — keep the raw id,
  // never let the leaky display string reach git. Raw ids are platform-issued
  // identifiers, not free text, so they are not scanned.
  const workspaceName = sanitizeProvenanceName(origin.workspaceName)
  const chatName = sanitizeProvenanceName(origin.chatName)
  const parentChatName = sanitizeProvenanceName(origin.parentChatName)
  if (workspaceName !== undefined) where.workspaceName = workspaceName
  if (chatName !== undefined) where.chatName = chatName
  if (origin.parentChat !== undefined) where.parentChat = origin.parentChat
  if (parentChatName !== undefined) where.parentChatName = parentChatName
  return where
}

// Stamps an account only when the turn the anchor entry belongs to had exactly
// one inbound author, as recorded by the router, and `whoId` is that author.
// A coalesced multi-author turn shares one anchor, so its evidence cannot be
// attributed to one account and gets no stamp.
export async function anchoredSpeakerAccount(
  transcriptPath: string | undefined,
  entryId: string,
  whoId: string | undefined,
): Promise<string | undefined> {
  if (whoId === undefined || transcriptPath === undefined) return undefined
  const authors = turnAuthorsForEntry(await readTranscriptEntries(transcriptPath), transcriptEntryId(entryId))
  const only = authors.length === 1 ? authors[0] : undefined
  return only?.authorId === whoId ? `${adapterNamespace(only.adapter)}:${only.authorId}` : undefined
}

export function createAppendTool(options: CreateAppendToolOptions = {}) {
  const { onFragmentsAppended, originProvider, referenceSlugResolver, transcriptPathProvider } = options
  return defineTool({
    description:
      "Append a memory fragment to today's JSONL daily stream and advance the watermark. The runtime serializes your call into a JSON line and chooses the filename — do not emit raw JSON and do not pass a path. `topic`/`body` are the fragment's substance; `source` is the parent session id; `entry` is the transcript-entry-id this fragment anchors to; `latestEntryId` is the latest transcript-entry-id you evaluated in this run (advances the watermark, may equal `entry` or be later). `references` may ONLY contain slugs returned by `store_reference` (it returns the slug it wrote) — never topic ids, PR names, stream paths, or invented labels; unknown slugs are dropped. `who` is the display name/handle of the person the fragment's evidence is attributable to — set it ONLY when one transcript speaker clearly owns the evidence; omit it when the fact is the user's own, spans multiple speakers, or is not attributable. `whoId` is that speaker's author id from the Conversation context participant list; the runtime keeps it only when that author wrote the anchored turn. The channel/room/platform (`where`) is stamped automatically from the session origin — do not pass it and do not restate it in the body. Refuses content with recognized credential patterns and refuses byte-equivalent topic+body within the same daily stream.",
    parameters: z.object({
      topic: z.string().min(1),
      body: z.string().min(1),
      source: z.string().min(1),
      entry: z.string().min(1),
      latestEntryId: z.string().min(1),
      references: z.array(z.string()).optional(),
      who: z.string().min(1).optional(),
      whoId: z.string().min(1).optional(),
    }),
    // None of these is a local path — topic/body are prose, the rest are session/
    // entry/reference ids. The runtime chooses the stream filename; the tool never
    // opens a caller path. Declared so a body carrying "/" or a slug/id that
    // collides with an agent-root dir name is not misread as a file operand.
    fileOperands: {
      nonFile: ['topic', 'body', 'source', 'entry', 'latestEntryId', 'references', 'who', 'whoId'],
    },
    async execute({ topic, body, source, entry, latestEntryId, references, who, whoId }, ctx) {
      options.validateCheckpoint?.(source, latestEntryId, entry)
      const finishWrite = options.beginWrite?.()
      try {
        const streamPath = dailyStreamPath(ctx.agentDir)
        const where = provenanceFromOrigin(originProvider?.())
        const transcriptPath = transcriptPathProvider?.()
        if (
          transcriptPath !== undefined &&
          (await anchorBelongsToOperationalIncident(transcriptPath, entry, latestEntryId))
        ) {
          throw new Error(
            'Refusing to append: the transcript anchor belongs to a deterministic operational incident sequence. ' +
              'Operational defects are owned by the incident ledger, not semantic memory.',
          )
        }
        const deferred = options.deferWatermark?.() ?? false
        const { fragment, watermark } = await appendFragment({ topic, body, source, entry, references, who }, ctx, {
          path: streamPath,
          where,
          whoAccount: await anchoredSpeakerAccount(transcriptPath, entry, whoId),
          watermarkEntry: deferred ? undefined : latestEntryId,
          onFragmentsAppended,
          referenceSlugResolver,
        })

        return {
          content: [
            {
              type: 'text' as const,
              text: `Appended memory fragment${deferred ? '; complete the page after all fragments' : ' and watermark'} to ${streamPath}`,
            },
          ],
          details: { path: streamPath, fragmentId: fragment.id, ...(deferred ? {} : { watermarkId: watermark.id }) },
        }
      } finally {
        finishWrite?.()
      }
    },
  })
}

const OPERATIONAL_INCIDENT_MARKER = 'TYPECLAW_OPERATIONAL_INCIDENT '

async function readTranscriptEntries(transcriptPath: string): Promise<unknown[]> {
  let raw: string
  try {
    raw = await readFile(transcriptPath, 'utf8')
  } catch {
    return []
  }
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .flatMap((line): unknown[] => {
      try {
        return [JSON.parse(line) as unknown]
      } catch {
        return []
      }
    })
}

export async function anchorBelongsToOperationalIncident(
  transcriptPath: string,
  entryId: string,
  latestEntryId = entryId,
): Promise<boolean> {
  const entries = await readTranscriptEntries(transcriptPath)
  const anchorIndex = entries.findIndex((entry) => entryIdOf(entry) === entryId)
  const latestIndex = entries.findIndex((entry) => entryIdOf(entry) === transcriptEntryId(latestEntryId))
  if (anchorIndex < 0 || latestIndex < anchorIndex) return false

  for (let i = anchorIndex; i <= latestIndex; i++) {
    if (entryBelongsToOperationalIncident(entries, i)) return true
  }
  return false
}

function entryBelongsToOperationalIncident(entries: unknown[], entryIndex: number): boolean {
  if (containsIncidentMarker(entries[entryIndex])) return true
  for (let i = entryIndex - 1; i >= 0; i--) {
    const entry = entries[i]
    if (containsIncidentMarker(entry)) return true
    if (messageRole(entry) === 'user') return false
  }
  return false
}

function entryIdOf(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const id = (entry as { id?: unknown }).id
  return typeof id === 'string' ? id : undefined
}

function messageRole(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const message = (entry as { message?: unknown }).message
  if (typeof message !== 'object' || message === null) return undefined
  const role = (message as { role?: unknown }).role
  return typeof role === 'string' ? role : undefined
}

function containsIncidentMarker(entry: unknown): boolean {
  return JSON.stringify(entry).includes(OPERATIONAL_INCIDENT_MARKER)
}

export const appendTool = createAppendTool()

export function createAdvanceWatermarkTool(
  options: {
    validateCheckpoint?: (source: string, checkpoint: string) => void
    onAdvanced?: () => void
    terminate?: () => boolean
  } = {},
) {
  return defineTool({
    description:
      'Advance the daily-stream watermark without writing a fragment. Use this when you evaluated transcript entries this run but decided none warranted a fragment — still call this once so the next run does not re-read the same prefix. The runtime writes the watermark line and chooses the filename.',
    parameters: z.object({
      source: z.string().min(1),
      latestEntryId: z.string().min(1),
    }),
    async execute({ source, latestEntryId }, ctx) {
      options.validateCheckpoint?.(source, latestEntryId)
      const streamPath = dailyStreamPath(ctx.agentDir)
      const watermarkId = newEventId()
      const watermark: WatermarkEvent = {
        type: 'watermark',
        id: watermarkId,
        ts: timestampFromId(watermarkId),
        source,
        entry: latestEntryId,
      }

      await mkdir(dirname(streamPath), { recursive: true })
      await appendEvents(streamPath, [watermark])
      options.onAdvanced?.()

      return {
        content: [{ type: 'text' as const, text: `Advanced memory watermark in ${streamPath}` }],
        details: { path: streamPath, watermarkId: watermark.id },
        ...(options.terminate?.() === true ? { terminate: true } : {}),
      }
    },
  })
}

export const advanceWatermarkTool = createAdvanceWatermarkTool()

function dailyStreamPath(agentDir: string): string {
  return streamFilePath(agentDir, formatLocalDate())
}
