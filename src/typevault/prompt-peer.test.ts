import { expect, test } from 'bun:test'
import { basename } from 'node:path'

import { acceptedInode, descriptorTargets } from './prompt-peer'

test('finds a connection accepted during the final backoff interval', async () => {
  let elapsed = 0
  const inode = await acceptedInode({ remotePort: 80, localPort: 81, destroyed: false }, new AbortController().signal, {
    now: () => elapsed,
    wait: async (ms) => {
      elapsed += ms
    },
    table: async () => (elapsed < 3900 ? '' : '0: 0100007F:0050 0100007F:0051 01 0 0 0 0 0 123'),
  })
  expect(inode).toBe('123')
  expect(elapsed).toBe(4000)
})

test('a failed descriptor read does not settle until every other started read has', async () => {
  // given: one read fails at once with a non-ENOENT error, another is still running
  const delayed = Promise.withResolvers<string>()
  const read = (path: string) =>
    basename(path) === '3'
      ? Promise.reject(Object.assign(new Error('procfs failure'), { code: 'EIO' }))
      : delayed.promise
  let settled = false
  const result = descriptorTargets('/fds', ['3', '4'], read).finally(() => {
    settled = true
  })
  result.catch(() => {})

  // when: the failing read has rejected and every microtask it queued has run
  await new Promise((resolve) => setImmediate(resolve))

  // then: still pending, and it fails closed once the other read finishes
  expect(settled).toBe(false)
  delayed.resolve('socket:[1]')
  await expect(result).rejects.toThrow('procfs failure')
})

test('a descriptor closed during enumeration is skipped', async () => {
  const read = (path: string) =>
    basename(path) === '3'
      ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))
      : Promise.resolve('socket:[9]')

  expect(await descriptorTargets('/fds', ['3', '4'], read)).toEqual([undefined, 'socket:[9]'])
})
