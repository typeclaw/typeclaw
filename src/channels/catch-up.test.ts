import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { install } from '@sinonjs/fake-timers'

import { createDiscordMissedInboundCallback } from './adapters/discord-bot'
import { createSlackMissedInboundCallback } from './adapters/slack-bot'
import { CATCH_UP_HEARTBEAT_MS, CHAT_CATCH_UP_MAX_AGE_MS, createInboundCatchUp } from './catch-up'
import { readLastAlive, writeLastAlive } from './last-alive'
import { channelsSchema } from './schema'
import type { ChannelKey, InboundMessage } from './types'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'catch-up-'))
  dirs.push(dir)
  return dir
}
const at = 2_000_000
function inbound(id: string, ts = at - 1000): InboundMessage {
  return {
    adapter: 'discord-bot',
    workspace: 'guild',
    chat: 'chat',
    thread: null,
    text: '확인 부탁해요',
    externalMessageId: id,
    authorId: 'alice',
    authorName: 'Alice',
    authorIsBot: false,
    isBotMention: true,
    replyToBotMessageId: null,
    mentionsOthers: false,
    replyToOtherMessageId: null,
    isDm: false,
    ts,
  }
}
const logger = { info: (_message: string) => {}, warn: (_message: string) => {} }

test.each([
  { adapter: 'discord-bot', status: 403, code: 50001, retry: false },
  { adapter: 'discord-bot', status: 404, code: 10003, retry: false },
  { adapter: 'discord-bot', status: 429, retry: true },
  { adapter: 'discord-bot', status: 503, retry: true },
  { adapter: 'discord-bot', status: 0, retry: true },
  { adapter: 'slack-bot', status: 200, code: 'not_in_channel', retry: false },
  { adapter: 'slack-bot', status: 200, code: 'channel_not_found', retry: false },
  { adapter: 'slack-bot', status: 200, code: 'thread_not_found', retry: false },
  { adapter: 'slack-bot', status: 200, code: 'channel_is_limited_access', retry: false },
  { adapter: 'slack-bot', status: 429, code: 'ratelimited', retry: true },
  { adapter: 'slack-bot', status: 503, code: 'channel_not_found', retry: true },
  { adapter: 'slack-bot', status: 0, retry: true },
] as const)('catch-up retries only retryable history failures: %j', async (failure) => {
  const dir = await directory()
  const { adapter, status, retry } = failure
  const code = 'code' in failure ? failure.code : undefined
  const config = channelsSchema.parse({ 'discord-bot': {}, 'slack-bot': {} })[adapter]
  if (!config) throw new Error('missing test adapter config')
  const thread = code === 'thread_not_found' ? '1.000001' : null
  const target: ChannelKey = { adapter, workspace: 'workspace', chat: 'unavailable', thread }
  const warnings: string[] = []
  const log = { ...logger, warn: (message: string) => warnings.push(message), error: logger.warn }
  let requests = 0
  let readableRequests = 0
  let botUserId = 'bot'
  const fetchImpl = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('conversations.list'))
        return Response.json({ ok: true, channels: thread === null ? [{ id: target.chat, is_member: true }] : [] })
      if (new URLSearchParams(String(init?.body)).get('channel') === 'readable') {
        readableRequests++
        return Response.json({ ok: true, messages: [] })
      }
      requests++
      if (status === 0) throw new Error('connection reset')
      return Response.json(adapter === 'discord-bot' ? { code } : { ok: false, error: code }, { status })
    },
    { preconnect: fetch.preconnect },
  )
  const deps = {
    token: 'test-token',
    logger: log,
    configRef: () => config,
    targets: async () => (code === 'channel_is_limited_access' ? [target, { ...target, chat: 'readable' }] : [target]),
    fetchImpl,
  }
  const callback =
    adapter === 'discord-bot'
      ? createDiscordMissedInboundCallback({ ...deps, botUserIdRef: () => botUserId, room: async () => undefined })
      : createSlackMissedInboundCallback({
          ...deps,
          identity: () => ({ teamId: 'workspace', botUserId }),
          selfAliases: () => [],
        })
  const start = () => {
    const catchUp = createInboundCatchUp({ agentDir: dir, route: async () => ({ kind: 'observed' }), logger: log })
    catchUp.register(adapter, callback)
    return catchUp
  }
  const first = start()
  try {
    await first.run(adapter)
    expect(requests).toBe(1)
    if (code === 'channel_is_limited_access') expect(readableRequests).toBe(1)
    first.disconnect(adapter)
    await first.run(adapter)
    expect(requests).toBe(retry ? 2 : 1)
  } finally {
    await first.stop()
  }
  const restarted = start()
  try {
    await restarted.run(adapter)
    expect(requests).toBe(retry ? 3 : 1)
    if (!retry) expect(warnings).toHaveLength(1)
    if (!retry) {
      botUserId = 'replacement-bot'
      await restarted.run(adapter)
      expect(requests).toBe(2)
    }
  } finally {
    await restarted.stop()
  }
})

describe('missed inbound catch-up', () => {
  test('composes watermark, listing, filtering and the unchanged inbound route', async () => {
    // Given a persisted downtime boundary and missed messages of several ages.
    const dir = await directory()
    await writeLastAlive(dir, 'discord-bot', at - CHAT_CATCH_UP_MAX_AGE_MS * 2)
    const steps: string[] = []
    const routed: InboundMessage[] = []
    const current = inbound('current')
    const core = createInboundCatchUp({
      agentDir: dir,
      now: () => at,
      logger,
      route: async (message) => {
        steps.push('route')
        routed.push(message)
        return { kind: 'observed' }
      },
    })
    core.register('discord-bot', async (since) => {
      steps.push(`list:${since}`)
      return [
        { message: inbound('stale', at - CHAT_CATCH_UP_MAX_AGE_MS - 1), latestTs: 0 },
        { message: inbound('moved-on'), latestTs: at },
        { message: current, latestTs: current.ts },
      ]
    })
    try {
      // When boot catches up.
      await core.run('discord-bot')
      // Then stale/moved-on messages never route; the original Korean message does.
      expect(steps).toEqual([`list:${at - CHAT_CATCH_UP_MAX_AGE_MS}`, 'route'])
      expect(routed).toEqual([current])
      expect(routed[0]).toBe(current)
      expect(await readLastAlive(dir, 'discord-bot')).toBe(at)
    } finally {
      await core.stop()
    }
  })

  test('does not replay live-observed messages or adapters without capability', async () => {
    const dir = await directory()
    await writeLastAlive(dir, 'discord-bot', at - 2000)
    let routes = 0
    const message = inbound('seen')
    const core = createInboundCatchUp({
      agentDir: dir,
      now: () => at,
      logger,
      route: async () => {
        routes++
        return { kind: 'observed' }
      },
    })
    core.register('discord-bot', async () => [{ message, latestTs: message.ts }])
    core.noteObserved(message)
    try {
      await core.run('discord-bot')
      await core.run('slack')
      expect(routes).toBe(0)
    } finally {
      await core.stop()
    }
  })

  test('heartbeats only while connected and never polls history', async () => {
    const clock = install({ now: at, toFake: ['setInterval', 'clearInterval'] })
    const dir = await directory()
    let now = at
    let lists = 0
    const core = createInboundCatchUp({
      agentDir: dir,
      now: () => now,
      logger,
      route: async () => ({ kind: 'observed' }),
    })
    core.register('discord-bot', async () => {
      lists++
      return []
    })
    try {
      await core.run('discord-bot')
      core.disconnect('discord-bot')
      now += CATCH_UP_HEARTBEAT_MS
      await clock.tickAsync(CATCH_UP_HEARTBEAT_MS)
      expect(await readLastAlive(dir, 'discord-bot')).toBe(at)
      await core.run('discord-bot')
      expect(lists).toBe(2)
      expect(await readLastAlive(dir, 'discord-bot')).toBe(now)
    } finally {
      await core.stop()
      clock.uninstall()
    }
  })

  test('cancels a disconnected lifecycle before routing and reruns on reconnect', async () => {
    const dir = await directory()
    await writeLastAlive(dir, 'discord-bot', at - 2000)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let calls = 0
    const routed: string[] = []
    const core = createInboundCatchUp({
      agentDir: dir,
      now: () => at,
      logger,
      route: async (message) => {
        routed.push(message.externalMessageId)
        return { kind: 'observed' }
      },
    })
    core.register('discord-bot', async () => {
      calls++
      if (calls === 1) {
        started.resolve()
        await release.promise
      }
      return [{ message: inbound('missed'), latestTs: at - 1000 }]
    })
    try {
      const boot = core.run('discord-bot')
      await started.promise
      core.disconnect('discord-bot')
      const reconnect = core.run('discord-bot')
      release.resolve()
      await Promise.all([boot, reconnect])
      expect(calls).toBe(2)
      expect(routed).toEqual(['missed'])
    } finally {
      await core.stop()
    }
  })

  test('keeps the old watermark after listing fails', async () => {
    const dir = await directory()
    await writeLastAlive(dir, 'discord-bot', at - 2000)
    const warnings: string[] = []
    const core = createInboundCatchUp({
      agentDir: dir,
      now: () => at,
      logger: { ...logger, warn: (line) => warnings.push(line) },
      route: async () => ({ kind: 'observed' }),
    })
    core.register('discord-bot', async () => {
      throw new Error('history unavailable')
    })
    try {
      await core.run('discord-bot')
      expect(await readLastAlive(dir, 'discord-bot')).toBe(at - 2000)
      expect(warnings).toHaveLength(1)
    } finally {
      await core.stop()
    }
  })

  test('migrates GitHub legacy liveness without sharing another adapter marker', async () => {
    const dir = await directory()
    await mkdir(join(dir, 'channels'))
    await writeFile(join(dir, 'channels', 'github-last-alive.json'), JSON.stringify({ at: 123 }))
    expect(await readLastAlive(dir, 'github')).toBe(123)
    expect(await readLastAlive(dir, 'slack-bot')).toBeNull()
    await writeLastAlive(dir, 'github', 456)
    expect(await readLastAlive(dir, 'github')).toBe(456)
  })
})
