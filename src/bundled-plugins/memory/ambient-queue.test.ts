import { describe, expect, test } from 'bun:test'

import { type AmbientBatch, createAmbientQueue } from './ambient-queue'

const item = (text: string) => ({ anchor: text, author: 'Alice', authorIsBot: false, text, observedAt: 0 })

function setup(
  options: { maxItems?: number; failFirst?: boolean; maxQueued?: number; firstFlush?: Promise<void> } = {},
) {
  const flushed: AmbientBatch[] = []
  const errors: unknown[] = []
  const timers = new Map<string, () => void>()
  let calls = 0
  let scheduled = 0
  let markStarted!: () => void
  const firstFlushStarted = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const queue = createAmbientQueue({
    maxItems: options.maxItems ?? 3,
    maxDelayMs: 1000,
    maxQueued: options.maxQueued ?? 10,
    flush: async (batch) => {
      calls++
      if (calls === 1) {
        markStarted()
        await options.firstFlush
      }
      if (options.failFirst && calls === 1) throw new Error('spawn failed')
      flushed.push(batch)
    },
    onError: (err) => errors.push(err),
    schedule: (run) => {
      const id = String(scheduled++)
      timers.set(id, run)
      return () => timers.delete(id)
    },
  })
  const fireTimers = () => {
    for (const [id, run] of timers) {
      timers.delete(id)
      run()
    }
  }
  return { queue, flushed, errors, timers, fireTimers, firstFlushStarted }
}

describe('ambient queue', () => {
  test('flushes a source as soon as it reaches the batch size', async () => {
    // given
    const { queue, flushed, timers } = setup()

    // when
    queue.add('a', undefined, [item('1'), item('2')])
    queue.add('a', undefined, [item('3')])
    await queue.idle()

    // then
    expect(flushed.map((b) => b.items.map((i) => i.text))).toEqual([['1', '2', '3']])
    expect(timers.size).toBe(0)
  })

  test('flushes a partial batch when its delay elapses', async () => {
    // given
    const { queue, flushed, fireTimers } = setup()
    queue.add('a', { adapter: 'slack', workspace: 'T', chat: 'C' }, [item('1')])
    await queue.idle()
    expect(flushed).toEqual([])

    // when
    fireTimers()
    await queue.idle()

    // then
    expect(flushed).toEqual([
      { source: 'a', where: { adapter: 'slack', workspace: 'T', chat: 'C' }, items: [item('1')] },
    ])
  })

  test('keeps sources in separate batches', async () => {
    // given
    const { queue, flushed, fireTimers } = setup()

    // when
    queue.add('a', undefined, [item('1')])
    queue.add('b', undefined, [item('2')])
    fireTimers()
    await queue.idle()

    // then
    expect(flushed.map((b) => [b.source, b.items.length])).toEqual([
      ['a', 1],
      ['b', 1],
    ])
  })

  test('a failed flush is reported and later batches still flush', async () => {
    // given
    const { queue, flushed, errors } = setup({ maxItems: 1, failFirst: true })

    // when
    queue.add('a', undefined, [item('1')])
    queue.add('a', undefined, [item('2')])
    await queue.idle()

    // then
    expect(errors).toHaveLength(1)
    expect(flushed.map((b) => b.items[0]!.text)).toEqual(['2'])
  })

  test('dispose drops a partial batch and accepts no new work', async () => {
    // given
    const { queue, flushed, timers, fireTimers } = setup()
    queue.add('a', undefined, [item('1')])

    // when
    queue.dispose()
    fireTimers()
    queue.add('a', undefined, [item('2'), item('3'), item('4')])
    await queue.idle()

    // then
    expect(flushed).toEqual([])
    expect(timers.size).toBe(0)
  })

  test('dispose stops batches already queued behind an in-flight flush', async () => {
    // given: the first batch is still flushing when a second one queues behind it
    let finishFirst!: () => void
    const firstFlush = new Promise<void>((resolve) => {
      finishFirst = resolve
    })
    const { queue, flushed, firstFlushStarted } = setup({ maxItems: 1, firstFlush })
    queue.add('a', undefined, [item('1')])
    queue.add('b', undefined, [item('2')])
    await firstFlushStarted

    // when
    queue.dispose()
    finishFirst()
    await queue.idle()

    // then: the in-flight batch finishes, the queued one never starts
    expect(flushed.map((b) => b.source)).toEqual(['a'])
  })

  test('drops and reports batches beyond the backlog cap while a flush stalls', async () => {
    // given
    let finishFirst!: () => void
    const firstFlush = new Promise<void>((resolve) => {
      finishFirst = resolve
    })
    const { queue, flushed, errors } = setup({ maxItems: 1, maxQueued: 2, firstFlush })

    // when: two batches fill the backlog, the third is over the cap
    queue.add('a', undefined, [item('1')])
    queue.add('b', undefined, [item('2')])
    queue.add('c', undefined, [item('3')])
    finishFirst()
    await queue.idle()

    // then
    expect(errors).toHaveLength(1)
    expect(flushed.map((b) => b.source)).toEqual(['a', 'b'])
  })
})
