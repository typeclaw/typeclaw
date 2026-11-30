import { PRIVATE_KEY_HEADER, VENDOR_SECRET_PATTERNS } from '@/secrets/patterns'

export type KnownSecret = { readonly label: string; readonly value: string }
export type MaskSecret = (label: string, value: string) => string

// Exact values are masked wherever they appear, so a short or common value
// (`DB_PASS=postgres`) would blank out every mention of that word. Twelve
// characters keeps real credentials in and dictionary words out; shorter
// secrets still get caught when they carry a vendor prefix.
const MIN_KNOWN_SECRET_LENGTH = 12
const SECRET_ENV_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|CREDENTIALS?|PAT|DSN|AUTH)(?:_|$)|KEY$/

const VENDOR_MATCHERS = VENDOR_SECRET_PATTERNS.filter(({ pattern }) => pattern !== PRIVATE_KEY_HEADER).map(
  ({ kind, pattern }) => ({ kind, pattern: new RegExp(pattern.source, `${pattern.flags}g`) }),
)
const PRIVATE_KEY_START = new RegExp(PRIVATE_KEY_HEADER.source, 'g')
const PRIVATE_KEY_END = /-----END\s+[A-Z ]*PRIVATE\s+KEY-----/g
const KEY_BODY_LINE = /^[A-Za-z0-9+/=]+\r?$/

export function knownEnvSecrets(env: Readonly<Record<string, string | undefined>>): KnownSecret[] {
  const secrets: KnownSecret[] = []
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < MIN_KNOWN_SECRET_LENGTH) continue
    if (!SECRET_ENV_NAME.test(name.toUpperCase())) continue
    secrets.push({ label: name, value })
  }
  return secrets
}

export type SecretSpan = { readonly start: number; readonly end: number; readonly label: string }

export function redactSecrets(text: string, known: readonly KnownSecret[], mask: MaskSecret): string {
  let out = ''
  let cursor = 0
  for (const span of findSecretSpans(text, known)) {
    out += text.slice(cursor, span.start) + mask(span.label, text.slice(span.start, span.end))
    cursor = span.end
  }
  return out + text.slice(cursor)
}

// Every credential in the text as non-overlapping spans, in order. Overlapping
// matches merge into one span labelled by the earliest, longest match, so a
// known value that contains a vendor token is masked whole.
export function findSecretSpans(text: string, known: readonly KnownSecret[]): SecretSpan[] {
  const spans: SecretSpan[] = []
  for (const { label, value } of withLinePieces(known)) {
    for (const form of surfaceForms(value)) {
      for (let index = text.indexOf(form); index !== -1; index = text.indexOf(form, index + form.length)) {
        spans.push({ start: index, end: index + form.length, label })
      }
    }
  }
  spans.push(...privateKeySpans(text))
  for (const { kind, pattern } of VENDOR_MATCHERS) {
    for (const match of text.matchAll(pattern)) {
      spans.push({ start: match.index, end: match.index + match[0].length, label: kind })
    }
  }
  return mergeSpans(spans)
}

function mergeSpans(spans: SecretSpan[]): SecretSpan[] {
  const sorted = spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: SecretSpan[] = []
  for (const span of sorted) {
    const last = merged.at(-1)
    if (last !== undefined && span.start < last.end) {
      if (span.end > last.end) merged[merged.length - 1] = { ...last, end: span.end }
    } else {
      merged.push(span)
    }
  }
  return merged
}

// A line window (a bash tail, a read with an offset) can cut a multiline value
// between lines, so each long line of it is also matched on its own.
function withLinePieces(known: readonly KnownSecret[]): KnownSecret[] {
  const out = [...known]
  for (const { label, value } of known) {
    if (!value.includes('\n')) continue
    for (const line of value.split(/\r?\n/)) {
      if (line.length >= MIN_KNOWN_SECRET_LENGTH) out.push({ label, value: line })
    }
  }
  return out
}

// A value also leaves the runtime URL-encoded (path segments and query strings,
// in both encodeURIComponent and form serialization) and JSON-escaped
// (serialized configs and API bodies).
function surfaceForms(value: string): string[] {
  const forms = new Set([
    value,
    encodeURIComponent(value),
    new URLSearchParams({ v: value }).toString().slice(2),
    JSON.stringify(value).slice(1, -1),
  ])
  return [...forms]
}

// Each private key from its BEGIN line through its END line, or through the end
// of the text when the END line is missing. A window that starts below the
// BEGIN line (a read with an offset) shows an END line with nothing before it;
// the key body lines directly above that END belong to it. One forward scan, so
// repeated BEGIN lines without an END stay linear.
function privateKeySpans(text: string): SecretSpan[] {
  const spans: SecretSpan[] = []
  let cursor = 0
  PRIVATE_KEY_START.lastIndex = 0
  const firstStart = PRIVATE_KEY_START.exec(text)
  PRIVATE_KEY_END.lastIndex = 0
  const firstEnd = PRIVATE_KEY_END.exec(text)
  if (firstEnd !== null && (firstStart === null || firstEnd.index < firstStart.index)) {
    cursor = firstEnd.index + firstEnd[0].length
    spans.push({ start: keyBodyStart(text, firstEnd.index), end: cursor, label: 'private_key' })
  }
  PRIVATE_KEY_START.lastIndex = cursor
  for (let start = PRIVATE_KEY_START.exec(text); start !== null; start = PRIVATE_KEY_START.exec(text)) {
    if (start.index < cursor) continue
    PRIVATE_KEY_END.lastIndex = start.index + start[0].length
    const end = PRIVATE_KEY_END.exec(text)
    cursor = end === null ? text.length : end.index + end[0].length
    spans.push({ start: start.index, end: cursor, label: 'private_key' })
    PRIVATE_KEY_START.lastIndex = cursor
  }
  return spans
}

// Walks up from an END line over the base64 body lines directly above it.
function keyBodyStart(text: string, endIndex: number): number {
  let start = text.lastIndexOf('\n', endIndex - 1) + 1
  while (start > 0) {
    const previous = text.lastIndexOf('\n', start - 2) + 1
    if (!KEY_BODY_LINE.test(text.slice(previous, start - 1))) break
    start = previous
  }
  return start
}
