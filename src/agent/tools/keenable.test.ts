import { afterEach, beforeEach, expect, test } from 'bun:test'

import { _setExaPacingForTest } from './exa'
import { _resetSearchCooldownsForTest } from './search-cooldown'
import { webSearchTool } from './websearch'

const originalFetch = globalThis.fetch
const names = ['TYPECLAW_WEB_SEARCH_PROVIDER', 'TYPECLAW_SECRET_KEENABLE_API_KEY'] as const
const originalEnv = names.map((name) => process.env[name])
let calls: { url: string; init?: RequestInit }[] = []
let respond: (url: string) => Response

beforeEach(() => {
  calls = []
  _resetSearchCooldownsForTest()
  _setExaPacingForTest({ intervalMs: 0 })
  process.env.TYPECLAW_WEB_SEARCH_PROVIDER = 'keenable'
  delete process.env.TYPECLAW_SECRET_KEENABLE_API_KEY
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    return respond(url)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  names.forEach((name, i) => {
    const value = originalEnv[i]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  })
  _resetSearchCooldownsForTest()
  _setExaPacingForTest(null)
})

const ctx = {} as Parameters<typeof webSearchTool.execute>[4]

function exaResponse(): Response {
  const text = [
    'Title: Bun docs',
    'URL: https://bun.sh/docs',
    'Published: N/A',
    'Author: N/A',
    'Highlights:',
    'Bun is a runtime.',
  ].join('\n')
  return new Response(
    'data: ' + JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }) + '\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

test('selected Keenable uses the public endpoint without a key', async () => {
  respond = () =>
    Response.json({
      results: [{ title: 'Bun', url: 'https://bun.sh/docs', snippet: 'Bun is a runtime.' }, { title: 'missing URL' }],
    })
  const result = await webSearchTool.execute('id', { query: 'bun', limit: 3 }, undefined, undefined, ctx)
  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe('https://api.keenable.ai/v1/search/public')
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ query: 'bun', max_results: 3 })
  expect(result.details).toMatchObject({
    engine: 'Keenable',
    results: [{ title: 'Bun', url: 'https://bun.sh/docs', snippet: 'Bun is a runtime.' }],
  })
})

test('selected Keenable sends a configured key', async () => {
  process.env.TYPECLAW_SECRET_KEENABLE_API_KEY = 'test-key'
  respond = () => Response.json({ results: [{ title: 'Bun', url: 'https://bun.sh', snippet: null }] })
  await webSearchTool.execute('id', { query: 'bun' }, undefined, undefined, ctx)
  expect(calls[0]?.url).toBe('https://api.keenable.ai/v1/search')
  expect(new Headers(calls[0]?.init?.headers).get('X-API-Key')).toBe('test-key')
})

test('a Keenable failure falls back to the existing chain and rate limits pause Keenable', async () => {
  respond = (url) => (url.includes('keenable.ai') ? new Response('', { status: 429 }) : exaResponse())
  const first = await webSearchTool.execute('id', { query: 'bun' }, undefined, undefined, ctx)
  expect(first.details).toMatchObject({ engine: 'Exa' })
  calls = []
  await webSearchTool.execute('id', { query: 'bun' }, undefined, undefined, ctx)
  expect(calls.some((call) => call.url.includes('keenable.ai'))).toBe(false)
})

test('a key alone leaves the default chain unchanged', async () => {
  delete process.env.TYPECLAW_WEB_SEARCH_PROVIDER
  process.env.TYPECLAW_SECRET_KEENABLE_API_KEY = 'test-key'
  respond = () => exaResponse()
  const result = await webSearchTool.execute('id', { query: 'bun' }, undefined, undefined, ctx)
  expect(result.details).toMatchObject({ engine: 'Exa' })
  expect(calls.every((call) => !call.url.includes('keenable.ai'))).toBe(true)
})
