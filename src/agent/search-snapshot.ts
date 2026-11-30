import { lstatSync } from 'node:fs'
import path from 'node:path'

// This is a conservative pruning hint, not an authorization decision or a
// replacement gitignore parser. Both backends use --hidden. Only act on
// unambiguous literal exclusions; leave the full rule language to rg/fd.
// Positive wildcard rules can only exclude more, so they are left to the
// backend while literal rules beside them still prune; only a negation,
// which can re-include, disables pruning.
export type SearchSnapshotScope = {
  git: boolean
  files: Set<string>
  directories: Set<string>
}

export function searchIgnoreFiles(tool: string): string[] {
  return ['.gitignore', '.ignore', tool === 'find' ? '.fdignore' : '.rgignore']
}

export const SEARCH_REPO_MARKERS = ['.git', '.jj']

export function hasParentSearchRules(destination: string, tool: string): boolean {
  // The tool runs in the snapshot, not in the live checkout. A custom
  // tempRoot can have higher-priority parent rules or a different Git root.
  for (let dir = path.dirname(destination); ; dir = path.dirname(dir)) {
    if (
      [...searchIgnoreFiles(tool), ...SEARCH_REPO_MARKERS].some((name) =>
        lstatSync(path.join(dir, name), { throwIfNoEntry: false }),
      )
    )
      return true
    if (dir === path.dirname(dir)) return false
  }
}

export function extendSearchScope(
  parent: SearchSnapshotScope,
  root: string,
  gitBoundary: boolean,
  rules: string[],
): SearchSnapshotScope | undefined {
  // Any whitelist might override even an ancestor of a different rule type
  // (.ignore beats .gitignore). Never guess at glob or negation precedence.
  if (rules.some((text) => text.includes('\ufffd') || /(?:^|\n)\s*!/.test(text))) return undefined
  if (!gitBoundary && rules.length === 0) return parent
  // Parent .gitignore rules stop at a nested repository. Dropping other
  // inherited hints here too can only make us copy more than necessary.
  const files = new Set(gitBoundary ? [] : parent.files)
  const directories = new Set(gitBoundary ? [] : parent.directories)
  for (const text of rules) {
    for (const line of text.split(/\r?\n/)) {
      const match = /^(\/?)([\w.-]+)(\/?)$/.exec(line)
      if (!match || match[2] === undefined) continue
      const key = match[1] ? `${root}/${match[2]}` : match[2]
      const set = match[3] ? directories : files
      set.add(key)
      if (files.size + directories.size > 1024) return undefined
    }
  }
  return { files, directories, git: gitBoundary || parent.git }
}

export function excludedSearchEntry(
  scope: SearchSnapshotScope,
  root: string,
  name: string,
  directory: boolean,
  grepGlob: unknown,
): boolean {
  // rg's --glob can whitelist a path despite ignore files. For a simple
  // basename suffix we know which entries it can whitelist; otherwise pin.
  if (grepGlob) {
    if (typeof grepGlob !== 'string' || !/^\*\.[\w.-]+$/.test(grepGlob) || name.endsWith(grepGlob.slice(1)))
      return false
    if (!directory) return true
  }
  const absolute = `${root}/${name}`
  return (
    scope.files.has(name) ||
    scope.files.has(absolute) ||
    (directory && (scope.directories.has(name) || scope.directories.has(absolute)))
  )
}
