import { blockGeneration, recordEngineBlock, recordEngineSuccess, type SearchBlockReason } from './search-cooldown'

export type KeenableResult = {
  title: string
  url: string
  snippet: string
}

export class KeenableSearchError extends Error {
  constructor(
    message: string,
    readonly transient = false,
  ) {
    super(message)
    this.name = 'KeenableSearchError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

export async function keenableSearch(query: string, limit: number, signal?: AbortSignal): Promise<KeenableResult[]> {
  const key = process.env.TYPECLAW_SECRET_KEENABLE_API_KEY?.trim()
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Keenable-Title': 'TypeClaw',
  }
  if (key) headers['X-API-Key'] = key
  const url = key ? 'https://api.keenable.ai/v1/search' : 'https://api.keenable.ai/v1/search/public'
  const timeout = AbortSignal.timeout(30_000)
  const generation = blockGeneration('keenable')

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, max_results: Math.min(Math.max(1, limit), 20) }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    recordEngineBlock('keenable', 'network')
    throw new KeenableSearchError('Keenable network error', true)
  }

  if (!response.ok) {
    response.body?.cancel().catch(() => {})
    const blocked: SearchBlockReason | undefined =
      response.status === 429 ? 'rate_limited' : response.status === 403 ? 'forbidden' : undefined
    if (blocked) {
      recordEngineBlock('keenable', blocked, retryAfter(response.headers.get('retry-after')))
    }
    throw new KeenableSearchError('Keenable HTTP ' + response.status, blocked !== undefined || response.status >= 500)
  }

  let data: unknown
  try {
    data = await response.json()
  } catch (error) {
    if (signal?.aborted) throw error
    throw new KeenableSearchError('Keenable returned an invalid response')
  }
  if (!isRecord(data) || !Array.isArray(data.results)) {
    throw new KeenableSearchError('Keenable returned an unexpected response')
  }
  recordEngineSuccess('keenable', generation)
  return data.results.flatMap((item: unknown): KeenableResult[] => {
    if (!isRecord(item) || typeof item.url !== 'string' || !item.url) return []
    return [
      {
        title: typeof item.title === 'string' ? item.title : '',
        url: item.url,
        snippet: typeof item.snippet === 'string' ? item.snippet.slice(0, 400) : '',
      },
    ]
  })
}
