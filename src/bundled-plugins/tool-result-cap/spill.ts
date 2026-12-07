import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { posix } from 'node:path'

import { createAndOpenAnchoredDirectory } from '@/agent/tool-file-safety'
import { sessionTmpDir } from '@/sandbox'

// Model-facing directory for spilled tool-result text. `/tmp` is the session's
// scratch dir in every layer the model reaches: bwrap binds it over `/tmp` for
// bash, and the file tools redirect `/tmp` paths to it. It sits outside the
// agent folder, so no canonical secret mask covers it, and it goes away with the
// session's scratch dir (release, hourly sweep, boot sweep).
export const SPILL_DIR = '/tmp/tool-results'

const SPILL_SUBDIR = posix.basename(SPILL_DIR)

// A spilled part's original text, up to the configured cap, keyed by part
// index in the result's `details`. The provider never sees `details`, so this
// costs no replay tokens, while transcript readers (the memory logger's
// full-record reader) can still recover what the transcript held before
// spilling, after the session's scratch dir is gone.
export const SPILLED_TEXT_DETAILS_KEY = 'toolResultCapSpilledText'

// The name is a content hash, so spilling the same text again (a `cat` of a
// spill file) reuses the name instead of growing a chain of copies.
export function spillPathFor(text: string): string {
  return `${SPILL_DIR}/${createHash('sha256').update(text).digest('hex').slice(0, 16)}.txt`
}

// Sandboxed bash can write the scratch dir and plant links in it, while this
// write runs in the runtime outside bwrap. So the dir is opened without
// following links, the text goes into a fresh file created exclusively, and a
// rename publishes it: rename replaces a link at the destination instead of
// writing through it.
export async function writeSpill(sessionId: string, text: string): Promise<void> {
  const name = posix.basename(spillPathFor(text))
  const dir = posix.join(sessionTmpDir(sessionId), SPILL_SUBDIR)
  if (process.platform !== 'linux') {
    await publishUnanchored(dir, name, text)
    return
  }
  const handle = await createAndOpenAnchoredDirectory(dir)
  try {
    const anchored = `/proc/self/fd/${handle.fd}`
    await publish(posix.join(anchored, `.${randomUUID()}.tmp`), posix.join(anchored, name), text)
  } finally {
    await handle.close()
  }
}

export function isSpillPath(agentDir: string, rawPath: unknown): boolean {
  if (typeof rawPath !== 'string') return false
  return posix.resolve(agentDir, rawPath).startsWith(`${SPILL_DIR}/`)
}

// Dev-stage and test hosts without `/proc/self/fd` anchoring; the runtime is
// always Linux.
async function publishUnanchored(dir: string, name: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if ((await lstat(dir)).isSymbolicLink()) throw new Error(`${dir} is a symlink`)
  await publish(posix.join(dir, `.${randomUUID()}.tmp`), posix.join(dir, name), text)
}

async function publish(temp: string, destination: string, text: string): Promise<void> {
  const file = await open(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  )
  try {
    await file.writeFile(text, 'utf8')
  } finally {
    await file.close()
  }
  try {
    await rename(temp, destination)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}
