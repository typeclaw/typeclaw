// Pi shows only the tail of long bash output, and a credential can straddle the
// cut. These helpers let a redaction hook locate the cut in the complete output
// the bash wrapper hands to `tool.after`, and measure what of a credential is
// left visible at the start of the window.
import type { ToolAfterEvent, ToolResult } from '@/plugin'

export type Span = { readonly start: number; readonly end: number }

// Pi's window metadata (`details.truncation`) when the output was cut.
export function bashWindow(details: unknown): { content?: string } | undefined {
  if (details === null || typeof details !== 'object') return undefined
  const truncation = (details as { truncation?: unknown }).truncation
  if (truncation === null || typeof truncation !== 'object') return undefined
  const { truncated, content } = truncation as { truncated?: unknown; content?: unknown }
  return truncated === true && typeof content === 'string' ? (truncation as { content?: string }) : undefined
}

// Where the window can start in the complete output; empty when it is not the
// output's tail. Pi's line truncator drops one terminal newline before joining
// the kept lines, but its rolling buffer can hand over a tail that keeps it, so
// both readings are returned and callers treat every candidate as the cut.
export function windowStarts(complete: string, window: string): number[] {
  const starts = new Set<number>()
  if (complete.endsWith(window)) starts.add(complete.length - window.length)
  if (complete.endsWith('\n') && complete.slice(0, -1).endsWith(window)) starts.add(complete.length - 1 - window.length)
  return [...starts]
}

// Characters at the start of the window that belong to a span crossing any of
// the candidate cuts.
export function exposedAtCut(spans: readonly Span[], cuts: readonly number[]): number {
  let exposed = 0
  for (const cut of cuts) {
    for (const span of spans) {
      if (span.start < cut && span.end > cut) exposed = Math.max(exposed, span.end - cut)
    }
  }
  return exposed
}

// Replaces the first `exposed` characters of pi's window wherever the window sits
// in a text part: on a failed bash the wrapper can join a notice in front of it.
// When an earlier hook rewrote part of the window, a part that still starts with
// the exposed characters is the window. False when neither locates it, so the
// caller withholds instead.
export function replaceWindowPrefix(
  content: ToolResult['content'],
  window: string,
  exposed: number,
  replacement: string,
): boolean {
  const visible = window.slice(0, exposed)
  for (const part of content) {
    if (part.type !== 'text') continue
    const whole = part.text.indexOf(window)
    const at = whole !== -1 ? whole : part.text.startsWith(visible) ? 0 : -1
    if (at === -1) continue
    part.text = part.text.slice(0, at) + replacement + part.text.slice(at + exposed)
    return true
  }
  return false
}

// Pi's bash status lines, fixed vocabulary that carries no command output.
const PI_STATUS_LINE =
  /^Command (?:exited with code \d+|timed out after \d+ seconds|aborted|terminated without an exit code)/gm

// Replaces every text part with `notice`, keeping only pi's status line and the
// full-output path from pi's structured details. For output whose window cut
// cannot be checked.
export function withholdResultText(event: ToolAfterEvent, notice: string): void {
  const texts = event.result.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
  const status = texts.flatMap((text) => [...text.matchAll(PI_STATUS_LINE)].map((match) => match[0])).at(-1)
  const fullOutputPath = (event.result.details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath
  const text = [notice, typeof fullOutputPath === 'string' ? `Full output: ${fullOutputPath}` : undefined, status]
    .filter((line) => line !== undefined)
    .join('\n\n')
  event.result.content = [{ type: 'text', text }, ...event.result.content.filter((part) => part.type !== 'text')]
}

export const GREP_LINE_WITHHELD = '[long line withheld: a credential may cross its cut; read the file instead]'
const GREP_CLIPPED_SUFFIX = '... [truncated]'
const GREP_LOCATION = /^[^\n]*?[:-]\d+[:-] ?/

// Pi's grep cuts each long line at 500 characters before any hook runs, and
// keeps no complete copy, so a credential crossing that cut cannot be
// recognized. Each clipped row (pi joins rows with LF; a row can hold a lone
// CR) is withheld whole, keeping only its file and line number.
export function withholdClippedGrepLines(event: ToolAfterEvent): void {
  if (event.tool !== 'grep') return
  const details = event.result.details as { linesTruncated?: unknown } | undefined
  if (details?.linesTruncated !== true) return
  for (const part of event.result.content) {
    if (part.type !== 'text') continue
    part.text = part.text
      .split('\n')
      .map((row) =>
        row.endsWith(GREP_CLIPPED_SUFFIX) ? `${GREP_LOCATION.exec(row)?.[0] ?? ''}${GREP_LINE_WITHHELD}` : row,
      )
      .join('\n')
  }
}
