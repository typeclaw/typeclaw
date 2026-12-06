import { open, readFile, readdir, readlink } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { agentSocketPath, runtimeConfigRoot } from './vault'

// TypeVault 1.x serves the prompt on IPv4 loopback. Match the *server's*
// ESTABLISHED socket for our still-open connection, never the LISTEN socket:
// knowing who listened before (or after) connect doesn't identify its peer.
export async function verifyPromptPeer(agentDir: string, socket: Socket, signal: AbortSignal): Promise<void> {
  if (process.platform !== 'linux') throw new Error('prompt peer verification requires Linux procfs')
  const rpc = agentSocketPath(agentDir, runtimeConfigRoot(agentDir))
  const holder = JSON.parse(await readFile(join(dirname(rpc), 'daemon.holder'), 'utf8'))
  if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0) throw new Error('no daemon holder PID')

  // A crash can leave a holder behind and its PID can be recycled. Require
  // the private RPC peer to identify itself *after* pinning the fd directory:
  // if the daemon then exits, this handle cannot refer to a recycled PID.
  const dir = await open(`/proc/${holder.pid}/fd`, 'r')
  try {
    const response = await fetch('http://typevault/v1/ping', {
      unix: rpc,
      method: 'POST',
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    })
    const ping = await response.json()
    if (!response.ok || ping?.ok !== true || ping.pid !== holder.pid)
      throw new Error('private TypeVault RPC peer does not match daemon holder')
    const peerInode = await acceptedInode(socket, signal)
    const fds = `/proc/self/fd/${dir.fd}`
    const targets = await descriptorTargets(fds, await readdir(fds))
    if (!targets.includes(`socket:[${peerInode}]`)) {
      throw new Error('prompt connection is not owned by the serving TypeVault daemon')
    }
  } finally {
    await dir.close()
  }
}

// Every started read settles before this returns or throws, so the relay never
// frees a verification slot while reads for it are still running.
export async function descriptorTargets(
  fds: string,
  names: readonly string[],
  read: (path: string) => Promise<string> = readlink,
): Promise<(string | undefined)[]> {
  const results = await Promise.allSettled(names.map((fd) => read(join(fds, fd))))
  return results.map((result) => {
    if (result.status === 'fulfilled') return result.value
    // A descriptor closed during enumeration is simply gone; anything else fails closed.
    if ((result.reason as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw result.reason
  })
}

export async function acceptedInode(
  socket: Pick<Socket, 'remotePort' | 'localPort' | 'destroyed'>,
  signal: AbortSignal,
  {
    now = () => performance.now(),
    wait = (ms: number) => sleep(ms, undefined, { signal }),
    table = () => readFile('/proc/net/tcp', { encoding: 'utf8', signal }),
  } = {},
): Promise<string> {
  const endpoint = (port: number | undefined) => `0100007F:${port?.toString(16).padStart(4, '0').toUpperCase()}`
  const local = endpoint(socket.remotePort)
  const remote = endpoint(socket.localPort)
  // Bun uses TCP_DEFER_ACCEPT on Linux. Without sending any public bytes,
  // allow the kernel to deliver the empty connection and the daemon to accept.
  const deadline = now() + 4000
  for (let delay = 16; !socket.destroyed; delay *= 2) {
    const inode = (await table())
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .find((row) => row[1] === local && row[2] === remote && row[3] === '01')?.[9]
    if (inode && inode !== '0') return inode
    const remaining = deadline - now()
    if (remaining <= 0) break
    await wait(Math.min(delay, remaining))
  }
  throw new Error('no verifiable accepted IPv4 prompt connection')
}
