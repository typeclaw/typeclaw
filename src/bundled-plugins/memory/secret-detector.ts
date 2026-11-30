// Defense-in-depth backstop against credential leakage into memory streams.
// The memory-logger system prompt forbids quoting secret values, but the LLM
// occasionally violates that rule by quoting `env | grep` output verbatim as
// "evidence". Once a secret reaches a daily stream file, dreaming can promote it
// into memory/topics/ and the runtime force-commits both to git — at which point
// rotation is the only recourse. We deliberately avoid generic high-entropy
// heuristics: false positives here would silently lose legitimate fragments.
import { VENDOR_SECRET_PATTERNS } from '@/secrets/patterns'

export type SecretMatch = {
  readonly rule: string
  readonly index: number
}

export function detectSecrets(content: string): SecretMatch[] {
  const matches: SecretMatch[] = []
  for (const { kind, pattern } of VENDOR_SECRET_PATTERNS) {
    const match = content.match(pattern)
    if (match !== null && match.index !== undefined) {
      matches.push({ rule: kind, index: match.index })
    }
  }
  return matches
}

export function isSecretShapedToken(token: string): boolean {
  if (detectSecrets(token).length > 0) return true
  if (/^[A-Fa-f0-9]{48,}$/.test(token)) return true
  return /^[A-Za-z0-9_+-]{48,}$/.test(token)
}
