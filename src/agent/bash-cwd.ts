import { shellQuote } from '@/sandbox/quote'

export const CWD_DESCRIPTION =
  'Every call starts in the agent folder; set `cwd` to run in another directory instead of prefixing `cd`.'
export const CWD_PARAMETER_DESCRIPTION =
  'Working directory for this command: absolute, or relative to the agent folder (default).'

// `cwd` is the `cd` the model would otherwise type itself. It is applied as that
// prefix before any hook or guard runs, so every check sees a hand-typeable
// command. `|| exit` (not `&&`) keeps a failed `cd` from running any part of a
// command with `||`, `;`, or several lines in the agent folder.
export function applyBashCwd(args: Record<string, unknown>): void {
  const { cwd } = args
  delete args.cwd
  if (cwd === undefined) return
  if (typeof cwd !== 'string' || cwd === '') throw new Error('invalid arguments: bash cwd must be a non-empty string')
  if (typeof args.command !== 'string') return
  // An explicit `./` keeps a relative name from being read as a `cd` option or resolved through CDPATH.
  const dir = cwd.startsWith('/') || cwd.startsWith('./') || cwd.startsWith('../') ? cwd : `./${cwd}`
  args.command = `cd ${shellQuote(dir)} || exit\n${args.command}`
}

// Inverse of applyBashCwd for guards that judge a command's own shape: `cd` is a
// builtin, so the prefix spawns nothing that could inherit a credential. Only the
// exact prefix shape shellQuote produces is recognized, `'\''` escapes included.
const BASH_CWD_PREFIX_RE = /^cd ([A-Za-z0-9_./:@%+=,-]+|'(?:[^']|'\\'')*') \|\| exit\n/

export function splitBashCwdPrefix(command: string): { prefix: string; dir: string; rest: string } | null {
  const match = BASH_CWD_PREFIX_RE.exec(command)
  if (match === null) return null
  const quoted = match[1] as string
  const dir = quoted.startsWith("'") ? quoted.slice(1, -1).replaceAll("'\\''", "'") : quoted
  return { prefix: match[0], dir, rest: command.slice(match[0].length) }
}
