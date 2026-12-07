import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// Files in a runtime-private directory (src/sandbox/runtime-private.ts) that
// model tools cannot read or write. The directory and the file are only trusted
// as a real directory and a singly linked regular file: a link could point the
// runtime at bytes a model tool can write.

export async function readPrivateFile(path: string): Promise<string> {
  await assertRealDirectory(dirname(path))
  // lstat rejects a link on every platform; O_NOFOLLOW (where it exists) closes
  // the gap if one is swapped in before the open, and O_NONBLOCK keeps a FIFO
  // from stalling the open before the regular-file check.
  if ((await lstat(path)).isSymbolicLink()) throw new Error(`${path} is a link`)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stats = await handle.stat()
    // A second name for the same inode could sit outside the masked directory.
    if (!stats.isFile() || stats.nlink !== 1) throw new Error(`${path} is not a singly linked regular file`)
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

export async function writePrivateFile(path: string, content: string): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  await assertRealDirectory(dir)
  const tmp = `${path}.${randomUUID()}.tmp`
  // `wx` never follows a link planted at the staging name, and the rename
  // replaces a link at `path` instead of writing through it.
  await writeFile(tmp, content, { flag: 'wx' })
  try {
    await rename(tmp, path)
  } catch (error) {
    // Best effort: the rename error is what gets reported.
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

export function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

async function assertRealDirectory(dir: string): Promise<void> {
  if (!(await lstat(dir)).isDirectory()) throw new Error(`${dir} is not a directory`)
}
