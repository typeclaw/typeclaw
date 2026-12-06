import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { createConnection, type Socket } from 'node:net'

import { MAX_PENDING_VERIFICATIONS, startPromptRelay } from './prompt-relay'

test('a full relay rejects before connecting upstream and frees a slot only once its verifier settles', async () => {
  let connections = 0
  const upstream = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open() {
        connections++
      },
      data(peer, bytes) {
        peer.write(bytes)
      },
    },
  })
  const clients: Socket[] = []
  const gates: PromiseWithResolvers<void>[] = []
  let entered = Promise.withResolvers<AbortSignal>()
  const relay = await startPromptRelay('', upstream.port, async (_, __, signal) => {
    const gate = Promise.withResolvers<void>()
    gates.push(gate)
    entered.resolve(signal)
    await gate.promise
  })
  const connect = () => {
    const client = createConnection(relay.port, '127.0.0.1')
    clients.push(client)
    client.on('error', () => {})
    client.write('page')
    return client
  }
  const admit = async () => {
    entered = Promise.withResolvers<AbortSignal>()
    const client = connect()
    const signal = await entered.promise
    return { client, signal, gate: gates.at(-1)! }
  }
  try {
    for (let n = 1; n < MAX_PENDING_VERIFICATIONS; n++) await admit()
    const first = await admit()
    const [denied] = await once(connect(), 'data')
    expect(denied.toString()).toContain('502 Bad Gateway')
    expect(connections).toBe(MAX_PENDING_VERIFICATIONS)

    const echoed = once(first.client, 'data')
    first.gate.resolve()
    expect((await echoed)[0].toString()).toBe('page')
    const second = await admit() // the verified socket is still open
    const failure = once(second.client, 'data')
    second.gate.reject(new Error('unverified peer'))
    expect((await failure)[0].toString()).toContain('502 Bad Gateway')
    const third = await admit()
    const disconnected = once(third.signal, 'abort')
    third.client.destroy()
    await disconnected
    const [stillFull] = await once(connect(), 'data') // its verifier is still running
    expect(stillFull.toString()).toContain('502 Bad Gateway')
    third.gate.resolve()
    const replacement = await admit()
    replacement.gate.resolve()
  } finally {
    for (const gate of gates) gate.resolve()
    for (const client of clients) client.destroy()
    relay.stop()
    upstream.stop(true)
  }
}, 5000)
