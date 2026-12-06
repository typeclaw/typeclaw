import { describe, expect, test } from 'bun:test'

import { applyJq, JqError } from './jq'

describe('applyJq', () => {
  test('extracts a top-level field', async () => {
    const json = JSON.stringify({ name: 'typeclaw', version: '0.1' })
    const result = await applyJq(json, '.name')
    expect(result).toBe('"typeclaw"')
  })

  test('rejects non-JSON input with a JqError', async () => {
    await expect(applyJq('<html>not json</html>', '.foo')).rejects.toThrow(JqError)
  })

  test('reports jq syntax errors as JqError', async () => {
    await expect(applyJq('{}', '.[invalid')).rejects.toThrow(JqError)
  })

  // jq runs on the agent's event loop, so its cost on a near-limit response is
  // how long the whole runtime stalls. jq-wasm 1.x fed stdin through a
  // per-byte copy of the remaining input: a 3.4MB GitHub recursive tree took
  // minutes and froze every channel, cron, and heartbeat with it.
  test('queries a multi-megabyte GitHub tree listing without stalling', async () => {
    const tree = Array.from({ length: 20_000 }, (_, i) => ({
      path: `packages/pkg-${i % 50}/src/module-${i}/${i % 7 === 0 ? 'notification' : 'handler'}.ts`,
      mode: '100644',
      type: 'blob',
      sha: i.toString(16).padStart(40, '0'),
      size: i,
      url: `https://api.github.com/repos/example/repo/git/blobs/${i.toString(16).padStart(40, '0')}`,
    }))
    const json = JSON.stringify({ sha: 'root', truncated: false, tree })
    expect(json.length).toBeGreaterThan(3 * 1024 * 1024)

    const startedAt = performance.now()
    const result = await applyJq(json, '[.tree[].path | select(test("notification"))] | length')

    expect(result).toBe(String(Math.ceil(20_000 / 7)))
    expect(performance.now() - startedAt).toBeLessThan(5_000)
  })
})
