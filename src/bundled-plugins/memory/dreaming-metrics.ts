import { splitCitationsBySection } from './citations'
import { isPersonKind, parseShard } from './frontmatter'

export type DreamingMetrics = {
  topicsCreated: number
  topicsRemoved: number
  supersededDelta: number
  peopleLinked: number
  peopleUnlinked: number
  referencesDemoted: number
  referencesEvicted: number
}

// Snapshots are keyed by absolute shard path → file bytes (captureShardSnapshot).
// supersededDelta is the net change in citations under `superseded:` across all
// shards, i.e. how many fragments were overturned this run.
export function computeDreamingMetrics(before: Map<string, Buffer>, after: Map<string, Buffer>): DreamingMetrics {
  let topicsCreated = 0
  for (const path of after.keys()) if (!before.has(path)) topicsCreated += 1

  let topicsRemoved = 0
  for (const path of before.keys()) if (!after.has(path)) topicsRemoved += 1

  const supersededDelta = countSuperseded(after) - countSuperseded(before)

  const linksBefore = accountLinks(before)
  const linksAfter = accountLinks(after)
  const peopleLinked = [...linksAfter].filter((link) => !linksBefore.has(link)).length
  const peopleUnlinked = [...linksBefore].filter((link) => !linksAfter.has(link)).length

  return {
    topicsCreated,
    topicsRemoved,
    supersededDelta,
    peopleLinked,
    peopleUnlinked,
    referencesDemoted: 0,
    referencesEvicted: 0,
  }
}

// A link is a pair of accounts held by one human/bot record. Counting pairs
// rather than accounts keeps a record rename at zero while a merge of two
// records counts as one new link.
function accountLinks(snapshot: Map<string, Buffer>): Set<string> {
  const links = new Set<string>()
  for (const bytes of snapshot.values()) {
    let accounts: string[]
    try {
      const { frontmatter } = parseShard(bytes.toString('utf8'))
      if (!isPersonKind(frontmatter.kind)) continue
      accounts = [...new Set(frontmatter.accounts ?? [])].sort()
    } catch {
      continue
    }
    for (let i = 0; i < accounts.length; i++) {
      for (let j = i + 1; j < accounts.length; j++) links.add(`${accounts[i]} ${accounts[j]}`)
    }
  }
  return links
}

function countSuperseded(snapshot: Map<string, Buffer>): number {
  let total = 0
  for (const bytes of snapshot.values()) total += splitCitationsBySection(bytes.toString('utf8')).superseded.size
  return total
}
