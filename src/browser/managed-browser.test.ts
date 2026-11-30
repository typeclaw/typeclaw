import { describe, expect, test } from 'bun:test'

import { createTurns } from './managed-browser'

describe('createTurns', () => {
  test('starts each piece of work only once the previous one settled, failed ones included', async () => {
    // given work that waits for the test, then work that fails, then work queued behind both
    const takeTurn = createTurns()
    const order: string[] = []
    const first = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const running = takeTurn(async () => {
      order.push('first started')
      started.resolve()
      await first.promise
      order.push('first done')
    })
    const failing = takeTurn(async () => {
      order.push('second started')
      throw new Error('refused')
    })
    const last = takeTurn(async () => {
      order.push('third started')
      return 'third'
    })

    // when the first finishes, the others having waited while it ran
    await started.promise
    expect(order).toEqual(['first started'])
    first.resolve()

    // then the others ran after it, in order, and the failure reached only its own caller
    await running
    await expect(failing).rejects.toThrow('refused')
    expect(await last).toBe('third')
    expect(order).toEqual(['first started', 'first done', 'second started', 'third started'])
  })
})
