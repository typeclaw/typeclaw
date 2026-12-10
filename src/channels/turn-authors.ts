import type { AdapterId } from './schema'

// Persisted right before a channel turn's user message so transcript readers
// know which authors wrote that turn's NEW inbound messages. The rendered user
// text cannot answer this: it also carries recent-context lines from other
// speakers, and display names are attacker-chosen.
export const TURN_AUTHORS_CUSTOM_TYPE = 'typeclaw.turn-authors'

export type TurnAuthor = { adapter: AdapterId; authorId: string }

export type TurnAuthorsData = { authors: TurnAuthor[] }

export function turnAuthorsData(
  batch: readonly { authorId: string; authorAdapter?: AdapterId }[],
  adapter: AdapterId,
): TurnAuthorsData {
  const seen = new Map<string, TurnAuthor>()
  for (const { authorId, authorAdapter } of batch) {
    if (authorId === '') continue
    const author = { adapter: authorAdapter ?? adapter, authorId }
    seen.set(`${author.adapter}\u0000${author.authorId}`, author)
  }
  return { authors: [...seen.values()] }
}

type TranscriptEntry = {
  id?: unknown
  parentId?: unknown
  type?: unknown
  customType?: unknown
  data?: unknown
  message?: { role?: unknown }
}

// Authors of the turn that contains `entryId`: walk parent links up to the
// turn's user message, then require its direct parent to be the turn-authors
// record. A retry or reminder-only turn has no such parent, so it never
// inherits an earlier turn's authors.
export function turnAuthorsForEntry(entries: readonly unknown[], entryId: string): TurnAuthor[] {
  const byId = new Map<string, TranscriptEntry>()
  for (const entry of entries) {
    if (typeof entry === 'object' && entry !== null) {
      const id = (entry as TranscriptEntry).id
      if (typeof id === 'string') byId.set(id, entry as TranscriptEntry)
    }
  }

  let cursor = byId.get(entryId)
  while (cursor !== undefined && cursor.message?.role !== 'user') {
    cursor = typeof cursor.parentId === 'string' ? byId.get(cursor.parentId) : undefined
  }
  if (cursor === undefined || typeof cursor.parentId !== 'string') return []

  const record = byId.get(cursor.parentId)
  if (record?.type !== 'custom' || record.customType !== TURN_AUTHORS_CUSTOM_TYPE) return []
  const authors = (record.data as Partial<TurnAuthorsData> | undefined)?.authors
  if (!Array.isArray(authors)) return []
  return authors.filter(
    (author): author is TurnAuthor =>
      typeof author === 'object' &&
      author !== null &&
      typeof author.adapter === 'string' &&
      typeof author.authorId === 'string',
  )
}
