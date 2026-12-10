// Citation format: `streams/yyyy-MM-dd#<fragment-id>`. The id is the full
// UUIDv7 of the fragment event in the daily JSONL stream. The date prefix is
// redundant with the id's timestamp (UUIDv7 encodes minting time in the first
// 48 bits) but kept for human grep-ability — readers should be able to see
// "this came from yesterday's stream" without parsing the id.
//
// The format does NOT accept line ranges. The prior `:43-45` shape is gone
// (see the "drop backward compat" decision in the PR description). Parsing
// silently ignores any line in a topic shard that doesn't match this exact shape,
// so legacy citations from before the cutover are dropped — they no longer
// pin fragments alive against compaction.

export const CITATION_FORMAT_CANONICAL = 'streams' as const
export const acceptedPrefixes = ['streams', 'memory'] as const

// Single alternation keeps line and global parsing on the same transitional
// prefix set while dropping the prefix from the public Citation shape.
// An optional `<namespace>:<authorId>` prefix marks a human/bot record's account
// evidence line; the citation after it counts like any other.
const CITATION_LINE = /^[\s-]*(?:[\w.-]+:\S+\s+)?(streams|memory)\/(\d{4}-\d{2}-\d{2})#([\w-]+)\s*$/im

const ACCOUNT_EVIDENCE_LINE = /^[\s-]*([\w.-]+:\S+)\s+(?:streams|memory)\/(\d{4}-\d{2}-\d{2})#([\w-]+)\s*$/

const CITATION_LINE_GLOBAL = /(streams|memory)\/(\d{4}-\d{2}-\d{2})#([\w-]+)/g

const LEGACY_CITATION_GLOBAL = /memory\/(\d{4}-\d{2}-\d{2})#([\w-]+)/g

export type Citation = { date: string; fragmentId: string }

export function formatCitation(date: string, fragmentId: string): string {
  return `${CITATION_FORMAT_CANONICAL}/${date}#${fragmentId}`
}

export function normalizeCitation(citation: string): string {
  return citation.replace(LEGACY_CITATION_GLOBAL, `${CITATION_FORMAT_CANONICAL}/$1#$2`)
}

// Parse every citation in `text` and return them grouped by date. The
// returned Map is empty when no citations appear. Used by:
//   - dreaming.ts compaction to decide which fragments are still referenced
//     by topic shards and must survive GC.
//   - tests pinning the format.
export function parseCitations(text: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const match of text.matchAll(CITATION_LINE_GLOBAL)) {
    const date = match[2]!
    const fragmentId = match[3]!
    let set = out.get(date)
    if (set === undefined) {
      set = new Set<string>()
      out.set(date, set)
    }
    set.add(fragmentId)
  }
  return out
}

export function isCitationLine(line: string): boolean {
  return CITATION_LINE.test(line)
}

// Drops `fragments:`/`superseded:` headings and citation lines, leaving only the
// belief prose. The embedding input must exclude them: mean-pooling a body of one
// belief sentence + dozens of `streams/<date>#<uuidv7>` lines dilutes the belief
// and pulls every topic vector toward the shared citation-list structure. The
// citations stay in the on-disk body (the load-bearing parent-child links); only
// the text handed to the embedder is stripped.
export function stripCitationLines(body: string): string {
  const kept = body.split('\n').filter((line) => !isCitationLine(line) && !SECTION_HEADING.test(line))
  return collapseBlankRuns(kept).join('\n').trim()
}

function collapseBlankRuns(lines: string[]): string[] {
  const out: string[] = []
  let prevBlank = false
  for (const line of lines) {
    const blank = line.trim() === ''
    if (blank && prevBlank) continue
    out.push(line)
    prevBlank = blank
  }
  return out
}

// Superseded citations stay cited (so the citation-superset GC invariant never
// drops them) but must be excluded from retrieval, so a superseded "uses bun"
// fragment can't surface as a hook for the current "uses pnpm" belief.
// `parseCitations` stays section-blind for GC; this is the status-aware view.
// Citations before any heading count as active (legacy shards had no section).
const SECTION_HEADING = /^[\s-]*(fragments|superseded|accounts)\s*:\s*$/i

export type SectionedCitations = { active: Set<string>; superseded: Set<string> }

export type SectionedCitationRefs = { active: Citation[]; superseded: Citation[] }

// `accounts:` citations are identity evidence only: GC and the citation-superset
// check still see them (parseCitations is section-blind), but they never make a
// fragment active for retrieval, so they cannot revive superseded facts.
export function splitCitationRefsBySection(body: string): SectionedCitationRefs {
  const active = new Map<string, Citation>()
  const superseded = new Map<string, Citation>()
  let current: 'active' | 'superseded' | 'accounts' = 'active'

  for (const line of body.split('\n')) {
    const heading = SECTION_HEADING.exec(line)
    if (heading !== null) {
      const section = heading[1]!.toLowerCase()
      current = section === 'superseded' ? 'superseded' : section === 'accounts' ? 'accounts' : 'active'
      continue
    }
    if (current === 'accounts') continue
    const match = CITATION_LINE.exec(line)
    if (match === null) continue
    const citation = { date: match[2]!, fragmentId: match[3]! }
    const canonical = formatCitation(citation.date, citation.fragmentId)
    ;(current === 'superseded' ? superseded : active).set(canonical, citation)
  }

  const activeIds = new Set([...active.values()].map((citation) => citation.fragmentId))
  for (const [canonical, citation] of superseded) {
    if (activeIds.has(citation.fragmentId)) superseded.delete(canonical)
  }
  return { active: [...active.values()], superseded: [...superseded.values()] }
}

export type AccountEvidence = { account: string; citation: Citation }

export function parseAccountEvidence(body: string): AccountEvidence[] {
  return body.split('\n').flatMap((line) => {
    const match = ACCOUNT_EVIDENCE_LINE.exec(line)
    return match === null ? [] : [{ account: match[1]!, citation: { date: match[2]!, fragmentId: match[3]! } }]
  })
}

// Turns account evidence lines that `keep` rejects into plain citations, so a
// rejected account association leaves the body while its fragment stays cited.
export function stripRejectedAccountLabels(body: string, keep: (evidence: AccountEvidence) => boolean): string {
  return body
    .split('\n')
    .map((line) => {
      const match = ACCOUNT_EVIDENCE_LINE.exec(line)
      if (match === null) return line
      const evidence = { account: match[1]!, citation: { date: match[2]!, fragmentId: match[3]! } }
      return keep(evidence) ? line : `- ${formatCitation(evidence.citation.date, evidence.citation.fragmentId)}`
    })
    .join('\n')
}

export function splitCitationsBySection(body: string): SectionedCitations {
  const refs = splitCitationRefsBySection(body)
  return {
    active: new Set(refs.active.map((citation) => citation.fragmentId)),
    superseded: new Set(refs.superseded.map((citation) => citation.fragmentId)),
  }
}
