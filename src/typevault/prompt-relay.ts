import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'

import { verifyPromptPeer } from './prompt-peer'

export const MAX_PENDING_VERIFICATIONS = 8
const BAD_GATEWAY = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'

// Keep the ingress target bound for the lifetime of cloudflared. The relay
// never opens a second upstream socket after verification, even on error.
export async function startPromptRelay(
  agentDir: string,
  port: number,
  verify = verifyPromptPeer,
): Promise<{ port: number; stop(): void }> {
  const clients = new Set<Socket>()
  const pending = new Set<Socket>()
  const server = createServer((client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('error', () => client.destroy())
    // A health probe connects and closes without sending data.
    client.once('data', async (first: Buffer) => {
      client.pause()
      if (pending.size >= MAX_PENDING_VERIFICATIONS) {
        console.warn('[typevault] Blocked public prompt connection: verification limit reached; retry shortly.')
        client.end(BAD_GATEWAY)
        return
      }
      pending.add(client)
      const controller = new AbortController()
      const peer = createConnection({ host: '127.0.0.1', port })
      // The slot is released only in `finally`, once the verifier settles: some
      // of its filesystem work cannot be cancelled, so a disconnect must not let
      // a new verification start beside it.
      client.once('close', () => {
        controller.abort()
        peer.destroy()
      })
      peer.on('error', () => peer.destroy())
      try {
        await once(peer, 'connect', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]) })
        await verify(agentDir, peer, controller.signal)
        if (peer.destroyed || client.destroyed) throw new Error('prompt connection closed')
      } catch (error) {
        peer.destroy()
        if (client.destroyed) return
        console.warn(
          `[typevault] Blocked public prompt connection to port ${port}: ${error instanceof Error ? error.message : error}. Check that TypeVault can bind typevault.promptPort.`,
        )
        client.end(BAD_GATEWAY)
        return
      } finally {
        pending.delete(client)
      }
      peer.once('close', () => client.destroy())
      peer.write(first)
      client.pipe(peer).pipe(client)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('prompt relay did not bind a TCP port')
  return {
    port: address.port,
    stop() {
      server.close()
      for (const client of clients) client.destroy()
    },
  }
}
