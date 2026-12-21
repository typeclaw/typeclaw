import { expect, test } from 'bun:test'

import { createChannelHandoffTool } from '@/agent/tools/channel-handoff'
import { rolesConfigSchema } from '@/permissions'
import { createHookBus } from '@/plugin'

import { ENGAGEMENT_PATTERN_NOTE } from './router'
import { handoffFixture, inbound, sourceKey, targetKey } from './session-handoff.fixture'
import type { ChannelKey, InboundMessage } from './types'

test('a conversation origin hint crosses account adapters without requiring a DM', async () => {
  // Given
  await using f = await handoffFixture()
  await f.receive(inbound(targetKey))
  // When
  await f.receive(inbound(sourceKey))
  await f.receive(inbound(sourceKey))
  // Then: machine-consumed target coordinates appear once, not on every turn.
  const prompts = f.session(sourceKey).prompts
  expect(prompts[0]).toContain('adapter="discord-bot" workspace="guild" chat="target"')
  expect(prompts[1]).not.toContain('chat="target"')
})

test('a message addressed to someone else is not talking with the agent, so it gives no origin hint', async () => {
  // Given: alice just posted in a channel to another person, without addressing the agent
  await using f = await handoffFixture()
  await f.receive(inbound(targetKey, { isBotMention: false, mentionsOthers: true }))
  // When: she then asks the agent something in another conversation
  await f.receive(inbound(sourceKey))
  // Then
  expect(f.session(sourceKey).prompts[0]).not.toContain('chat="target"')
})

test('someone who was already talking in this conversation gets no origin hint', async () => {
  // Given: alice talked here, then in another conversation
  await using f = await handoffFixture()
  await f.receive(inbound(sourceKey))
  await f.receive(inbound(targetKey))
  // When: she continues here
  await f.receive(inbound(sourceKey))
  // Then
  expect(f.session(sourceKey).prompts.at(-1)).not.toContain('chat="target"')
})

test('stale thread history fetched on cold start does not count as talking here', async () => {
  // Given: alice spoke in this thread a day ago, and just now in another conversation
  await using f = await handoffFixture()
  const thread: ChannelKey = { ...sourceKey, thread: 'old-thread' }
  const yesterday = f.clock.now
  f.router.registerHistory('discord', async () => ({
    ok: true,
    messages: [
      {
        externalMessageId: 'yesterday',
        authorId: 'alice',
        authorName: 'Alice',
        text: 'earlier',
        ts: yesterday,
        isBot: false,
        replyToBotMessageId: null,
      },
    ],
  }))
  f.clock.now += 24 * 60 * 60_000
  await f.receive(inbound(targetKey))
  // When: she returns to the thread, cold-starting its session
  await f.receive(inbound(thread))
  // Then
  expect(f.session(thread).prompts[0]).toContain('chat="target"')
})

test('recent thread history fetched on cold start counts as talking here', async () => {
  // Given: alice spoke in this thread a day ago and again five minutes ago, then in another conversation
  await using f = await handoffFixture()
  const thread: ChannelKey = { ...sourceKey, thread: 'busy-thread' }
  const yesterday = f.clock.now
  const recent = yesterday + 24 * 60 * 60_000 - 5 * 60_000
  const message = (externalMessageId: string, ts: number) => ({
    externalMessageId,
    authorId: 'alice',
    authorName: 'Alice',
    text: 'earlier',
    ts,
    isBot: false,
    replyToBotMessageId: null,
  })
  f.router.registerHistory('discord', async () => ({
    ok: true,
    messages: [message('yesterday', yesterday), message('recent', recent)],
  }))
  f.clock.now = yesterday + 24 * 60 * 60_000
  await f.receive(inbound(targetKey))
  // When: she continues in the thread, cold-starting its session
  await f.receive(inbound(thread))
  // Then
  expect(f.session(thread).prompts[0]).not.toContain('chat="target"')
})

test('someone returning to a conversation after a long gap still gets the origin hint', async () => {
  // Given: alice talked here long ago, then just now in another conversation
  await using f = await handoffFixture()
  await f.receive(inbound(sourceKey))
  f.clock.now += 31 * 60_000
  await f.receive(inbound(targetKey))
  // When
  await f.receive(inbound(sourceKey))
  // Then
  expect(f.session(sourceKey).prompts.at(-1)).toContain('chat="target"')
})

test('origin hints never link equal author IDs across platform namespaces', async () => {
  // Given
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({ member: { match: ['discord:*', 'slack:*'] } }),
  })
  await f.receive(inbound(targetKey))
  const foreign = { ...sourceKey, adapter: 'slack-bot' as const }
  // When
  await f.receive(inbound(foreign))
  // Then
  expect(f.session(foreign).prompts[0]).not.toContain('chat="target"')
})

const outreachKey: ChannelKey = { adapter: 'discord-bot', workspace: '@dm', chat: 'outreach', thread: null }
type Fixture = Awaited<ReturnType<typeof handoffFixture>>

async function reachOut(
  f: Fixture,
  from: ChannelKey = sourceKey,
  thread: string | null = null,
  to: ChannelKey = outreachKey,
): Promise<string | undefined> {
  await f.receive(inbound(from, { text: 'Say hi to Bob for me.' }))
  const sent = await f.router.send(
    { adapter: to.adapter, workspace: to.workspace, chat: to.chat, thread, text: 'Hi!' },
    { authorSessionId: f.session(from).id },
  )
  expect(sent.ok).toBe(true)
  return sent.ok ? sent.messageId : undefined
}

function reply(key: ChannelKey = outreachKey, overrides: Partial<InboundMessage> = {}): InboundMessage {
  return inbound(key, { authorId: 'bob', authorName: 'Bob', isDm: true, ...overrides })
}

async function handBack(f: Fixture, from: ChannelKey = outreachKey) {
  return await f.router.handoff({ fromSessionId: f.session(from).id, target: 'outreach', text: 'Bob says hi back.' })
}

test('a reply to an outreach learns it can hand back, without the source in its history', async () => {
  // Given
  await using f = await handoffFixture()
  await reachOut(f)
  // When
  await f.receive(reply(outreachKey, { text: 'Tell Alice hi back.' }))
  await f.receive(reply(outreachKey, { text: 'Thanks.' }))
  const result = await handBack(f)
  await f.flush(sourceKey)
  // Then
  const prompts = f.session(outreachKey).prompts
  expect(prompts[0]).toContain('outreach: true')
  expect(prompts[0]).not.toContain('chat="source"')
  expect(prompts[0]).not.toContain('alice')
  expect(prompts[1]).not.toContain('outreach: true')
  expect(result).toMatchObject({ ok: true })
  expect(JSON.stringify(result)).not.toContain('guild')
  expect(f.session(sourceKey).prompts.at(-1)).toContain('Bob says hi back.')
})

test('a pattern-woken reply to an outreach keeps both the pattern note and the hand-back instruction', async () => {
  // Given: an outreach into a group room whose engagement wakes on deploy failures
  await using f = await handoffFixture({ patterns: [{ body: 'deploy failed' }] })
  const room: ChannelKey = { adapter: 'discord-bot', workspace: 'guild', chat: 'deploys', thread: null }
  await reachOut(f, sourceKey, null, room)
  // When: Bob answers in the room without addressing the agent
  await f.receive(
    inbound(room, { authorId: 'bob', authorName: 'Bob', isBotMention: false, text: 'deploy failed again' }),
  )
  // Then
  const prompt = f.session(room).prompts[0]
  expect(prompt).toContain(ENGAGEMENT_PATTERN_NOTE)
  expect(prompt).toContain('outreach: true')
})

test('handing back reaches a source whose session went idle', async () => {
  // Given
  await using f = await handoffFixture()
  await reachOut(f)
  f.clock.now += 2 * 60 * 60_000
  await f.router.__testing!.runIdleGc()
  await f.receive(reply())
  // When
  const result = await handBack(f)
  await f.flush(sourceKey)
  // Then
  expect(result).toMatchObject({ ok: true })
  expect(f.session(sourceKey).prompts.at(-1)).toContain('Bob says hi back.')
})

test('a reply hands back to its own outreach when several requesters reached the conversation', async () => {
  // Given
  await using f = await handoffFixture()
  const otherSource = { ...sourceKey, chat: 'other-source' }
  await reachOut(f, sourceKey, 'first-post')
  await reachOut(f, otherSource, 'second-post')
  const olderThread = { ...outreachKey, thread: 'first-post' }
  const unanchored = { ...outreachKey, thread: 'unrelated' }
  // When
  await f.receive(reply(olderThread))
  await f.receive(reply(unanchored))
  const handedBack = await handBack(f, olderThread)
  await f.flush(sourceKey)
  // Then
  expect(handedBack).toMatchObject({ ok: true })
  expect(f.session(sourceKey).prompts.at(-1)).toContain('Bob says hi back.')
  expect(f.session(otherSource).prompts.join('\n')).not.toContain('Bob says hi back.')
  expect(f.session(unanchored).prompts[0]).not.toContain('outreach: true')
  expect(await handBack(f, unanchored)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('a replier who cannot act in the source gets no outreach note and cannot hand back', async () => {
  // Given
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/source'] },
      member: { match: ['discord:*'] },
    }),
  })
  await reachOut(f)
  // When
  await f.receive(reply())
  // Then
  expect(f.session(outreachKey).prompts[0]).not.toContain('outreach: true')
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('a reply to an inaccessible outreach never falls back to another requester', async () => {
  // Given
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/source'] },
      member: { match: ['discord:*'] },
    }),
  })
  await reachOut(f, sourceKey, 'first-post')
  await reachOut(f, { ...sourceKey, chat: 'other-source' }, 'second-post')
  const olderThread = { ...outreachKey, thread: 'first-post' }
  // When
  await f.receive(reply(olderThread))
  // Then
  expect(f.session(olderThread).prompts[0]).not.toContain('outreach: true')
})

test('an exact reply to an inaccessible outreach wins over an accessible one in the same thread', async () => {
  // Given
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/source'] },
      member: { match: ['discord:*'] },
    }),
  })
  const deniedPost = await reachOut(f, sourceKey, 'shared')
  await reachOut(f, { ...sourceKey, chat: 'other-source' }, 'shared')
  const sharedThread = { ...outreachKey, thread: 'shared' }
  // When
  await f.receive(reply(sharedThread, { replyToBotMessageId: deniedPost ?? null }))
  // Then
  expect(f.session(sharedThread).prompts[0]).not.toContain('outreach: true')
})

test('a reply derived from a Slack thread root is a thread anchor, not an exact reply', async () => {
  // Given: Slack reports any reply in a bot-rooted thread as a reply to the root
  await using single = await handoffFixture()
  const soloRoot = await reachOut(single)
  await using shared = await handoffFixture()
  const sharedRoot = await reachOut(shared)
  await reachOut(shared, { ...sourceKey, chat: 'other-source' }, sharedRoot ?? null)
  // When
  await single.receive(reply({ ...outreachKey, thread: soloRoot ?? null }, { replyToBotMessageId: soloRoot ?? null }))
  await shared.receive(
    reply({ ...outreachKey, thread: sharedRoot ?? null }, { replyToBotMessageId: sharedRoot ?? null }),
  )
  // Then: one source in the thread hands back; two are ambiguous
  expect(await handBack(single, { ...outreachKey, thread: soloRoot ?? null })).toMatchObject({ ok: true })
  expect(await handBack(shared, { ...outreachKey, thread: sharedRoot ?? null })).toMatchObject({
    ok: false,
    code: 'no-outreach-origin',
  })
})

test('a native thread opened on an outreach message hands back to that outreach', async () => {
  // Given: a Discord thread is its own conversation keyed by the opening message id
  await using f = await handoffFixture()
  const otherSource = { ...sourceKey, chat: 'other-source' }
  const channel: ChannelKey = { adapter: 'discord-bot', workspace: 'guild', chat: 'outreach', thread: null }
  const opener = await reachOut(f, sourceKey, null, channel)
  await reachOut(f, otherSource, null, channel)
  const thread: ChannelKey = { ...channel, chat: opener ?? 'missing' }
  // When
  await f.receive(reply(thread, { isDm: false, room: { kind: 'thread', parentChat: channel.chat } }))
  await handBack(f, thread)
  await f.flush(sourceKey)
  // Then
  expect(f.session(sourceKey).prompts.at(-1)).toContain('Bob says hi back.')
  expect(f.session(otherSource).prompts.join('\n')).not.toContain('Bob says hi back.')
})

test('a reply that arrives during a turn does not retarget that turn', async () => {
  // Given
  await using f = await handoffFixture()
  const otherSource = { ...sourceKey, chat: 'other-source' }
  const toAlice = await reachOut(f)
  const toCarol = await reachOut(f, otherSource)
  await f.receive(reply(outreachKey, { replyToBotMessageId: toAlice ?? null }))
  const session = f.session(outreachKey)
  session.onPrompt = async () => {
    session.onPrompt = undefined
    await f.router.route(reply(outreachKey, { replyToBotMessageId: toCarol ?? null }))
    await handBack(f)
  }
  // When: the second turn answers Alice's outreach while a reply to Carol's arrives
  await f.receive(reply(outreachKey, { replyToBotMessageId: toAlice ?? null }))
  await f.flush(sourceKey)
  // Then
  expect(f.session(sourceKey).prompts.at(-1)).toContain('Bob says hi back.')
  expect(f.session(otherSource).prompts.join('\n')).not.toContain('Bob says hi back.')
})

test('a reply carrying the participant hint still rebinds the hand-back target', async () => {
  // Given: bob hands back to Alice's outreach, then later speaks in another conversation
  await using f = await handoffFixture()
  const toAlice = await reachOut(f)
  await f.receive(reply(outreachKey, { replyToBotMessageId: toAlice ?? null }))
  expect(await handBack(f)).toMatchObject({ ok: true })
  f.clock.now += 31 * 60_000
  await f.receive(inbound(targetKey, { authorId: 'bob', authorName: 'Bob' }))
  // When: his next unanchored reply gets the participant hint and matches no outreach
  await reachOut(f, { ...sourceKey, chat: 'other-source' })
  await f.receive(reply())
  // Then
  expect(f.session(outreachKey).prompts.at(-1)).toContain('chat="target"')
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('a batch of replies to different outreaches has no hand-back target', async () => {
  // Given
  await using f = await handoffFixture()
  const toAlice = await reachOut(f)
  const toCarol = await reachOut(f, { ...sourceKey, chat: 'other-source' })
  const last = reply(outreachKey, { replyToBotMessageId: toCarol ?? null })
  // When
  await f.router.route(reply(outreachKey, { replyToBotMessageId: toAlice ?? null }))
  await f.router.route(last)
  await f.flush(last)
  // Then
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('the channel_handoff tool result for an outreach hand-back names no source', async () => {
  // Given
  await using f = await handoffFixture()
  await reachOut(f)
  await f.receive(reply())
  const handoffTool = createChannelHandoffTool({ router: f.router, sessionId: f.session(outreachKey).id })
  // When
  const result = await handoffTool.execute(
    'call-1',
    { outreach: true, text: 'Bob says hi back.' },
    undefined,
    undefined,
    f.session(outreachKey).context,
  )
  // Then
  const replayed = JSON.stringify(result)
  expect(replayed).toContain('Handed off')
  expect(replayed).not.toContain('guild')
  expect(replayed).not.toContain('source')
})

test('the hand-back target follows the latest exact reply', async () => {
  // Given
  await using f = await handoffFixture()
  const otherSource = { ...sourceKey, chat: 'other-source' }
  const toAlice = await reachOut(f)
  const toCarol = await reachOut(f, otherSource)
  // When: replies to Alice's outreach, then Carol's, then Alice's again
  for (const post of [toAlice, toCarol, toAlice])
    await f.receive(reply(outreachKey, { replyToBotMessageId: post ?? null }))
  await handBack(f)
  await f.flush(sourceKey)
  // Then
  expect(f.session(sourceKey).prompts.at(-1)).toContain('Bob says hi back.')
  expect(f.session(otherSource).prompts.join('\n')).not.toContain('Bob says hi back.')
})

test('a denied reply clears an earlier hand-back target', async () => {
  // Given: bob can act in the first source but not the second
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/other-source'] },
      member: { match: ['discord:*'] },
    }),
  })
  const allowed = await reachOut(f)
  const denied = await reachOut(f, { ...sourceKey, chat: 'other-source' })
  await f.receive(reply(outreachKey, { replyToBotMessageId: allowed ?? null }))
  expect(await handBack(f)).toMatchObject({ ok: true })
  // When
  await f.receive(reply(outreachKey, { replyToBotMessageId: denied ?? null }))
  // Then
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('an unanchored reply with several possible requesters gets no hand-back target', async () => {
  // Given: two outreaches, only one of them accessible to bob
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/other-source'] },
      member: { match: ['discord:*'] },
    }),
  })
  await reachOut(f)
  await reachOut(f, { ...sourceKey, chat: 'other-source' })
  // When
  await f.receive(reply())
  // Then
  expect(f.session(outreachKey).prompts[0]).not.toContain('outreach: true')
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('a reply withdrawn by /stop before it drains leaves the note for the next reply', async () => {
  // Given: a queued reply, then /stop before it drains
  await using f = await handoffFixture()
  await reachOut(f)
  await f.router.route(reply())
  await f.router.route(reply(outreachKey, { text: '/stop' }))
  // When
  await f.receive(reply(outreachKey, { text: 'Tell Alice hi back.' }))
  // Then
  const prompts = f.session(outreachKey).prompts
  expect(prompts.join('\n')).not.toContain('Please help.')
  expect(prompts.at(-1)).toContain('outreach: true')
})

test('a turn stopped during preparation leaves the note for the resend', async () => {
  // Given: /stop lands while the reply's turn is being prepared
  let stopOnTurnStart = false
  await using f = await handoffFixture({
    hooks: {
      ...createHookBus(),
      runSessionTurnStart: async () => {
        if (!stopOnTurnStart) return
        stopOnTurnStart = false
        await f.router.route(reply(outreachKey, { text: '/stop' }))
      },
    },
  })
  await reachOut(f)
  stopOnTurnStart = true
  // When
  await f.receive(reply())
  await f.receive(reply(outreachKey, { text: 'Tell Alice hi back.' }))
  // Then: the stopped turn never dispatched; the resend carries the note
  const prompts = f.session(outreachKey).prompts
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('outreach: true')
})

test('an explicit reply to an expired outreach never falls to a newer one', async () => {
  // Given: Alice's outreach expired, Carol's is fresh
  await using f = await handoffFixture()
  const toAlice = await reachOut(f)
  f.clock.now += 24 * 60 * 60_000 + 1
  await reachOut(f, { ...sourceKey, chat: 'other-source' })
  // When: bob replies to Alice's old message
  await f.receive(reply(outreachKey, { replyToBotMessageId: toAlice ?? null }))
  // Then
  expect(f.session(outreachKey).prompts[0]).not.toContain('outreach: true')
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('an expired root outreach keeps its thread ambiguous with a fresh in-thread one', async () => {
  // Given: Alice's root outreach expired; Carol's outreach in that thread is fresh
  await using f = await handoffFixture()
  const root = await reachOut(f)
  f.clock.now += 24 * 60 * 60_000 + 1
  await reachOut(f, { ...sourceKey, chat: 'other-source' }, root ?? null)
  const rootThread = { ...outreachKey, thread: root ?? null }
  // When
  await f.receive(reply(rootThread))
  // Then
  expect(await handBack(f, rootThread)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('a reply that gets the participant hint gets no second note but can still hand back', async () => {
  // Given: bob recently spoke in another conversation
  await using f = await handoffFixture()
  await reachOut(f)
  await f.receive(inbound(targetKey, { authorId: 'bob', authorName: 'Bob' }))
  // When
  await f.receive(reply())
  // Then
  const prompt = f.session(outreachKey).prompts[0]
  expect(prompt).toContain('chat="target"')
  expect(prompt).not.toContain('outreach: true')
  expect(await handBack(f)).toMatchObject({ ok: true })
})

test('an expired native-thread opener keeps the thread ambiguous with a fresh in-thread outreach', async () => {
  // Given: Alice's outreach opened a Discord thread and expired; Carol's outreach in that thread is fresh
  await using f = await handoffFixture()
  const channel: ChannelKey = { adapter: 'discord-bot', workspace: 'guild', chat: 'outreach', thread: null }
  const opener = await reachOut(f, sourceKey, null, channel)
  const thread: ChannelKey = { ...channel, chat: opener ?? 'missing' }
  f.clock.now += 24 * 60 * 60_000 + 1
  await reachOut(f, { ...sourceKey, chat: 'other-source' }, null, thread)
  // When
  await f.receive(reply(thread, { isDm: false, room: { kind: 'thread', parentChat: channel.chat } }))
  // Then
  expect(await handBack(f, thread)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('a reply to a later message from the agent in that conversation still hands back', async () => {
  // Given: the agent answered bob after the outreach
  await using f = await handoffFixture()
  await reachOut(f)
  await f.receive(reply())
  const followUp = await f.router.send(
    { adapter: outreachKey.adapter, workspace: outreachKey.workspace, chat: outreachKey.chat, text: 'Got it.' },
    { authorSessionId: f.session(outreachKey).id },
  )
  // When: bob replies to that follow-up
  await f.receive(reply(outreachKey, { replyToBotMessageId: followUp.ok ? (followUp.messageId ?? null) : null }))
  await handBack(f)
  await f.flush(sourceKey)
  // Then
  expect(f.session(sourceKey).prompts.at(-1)).toContain('Bob says hi back.')
})

test('a reply to a message no outreach record knows gets no hand-back target', async () => {
  // Given: one fresh outreach, and a reply to a message from before a restart
  await using f = await handoffFixture()
  await reachOut(f)
  // When
  await f.receive(reply(outreachKey, { replyToBotMessageId: 'message-from-before-restart' }))
  // Then
  expect(f.session(outreachKey).prompts[0]).not.toContain('outreach: true')
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('a reply in an unknown agent-rooted Slack thread gets no hand-back target', async () => {
  // Given: a fresh outreach in the channel, and a thread under an agent post no record knows
  await using f = await handoffFixture()
  await reachOut(f)
  const unknownThread = { ...outreachKey, thread: 'agent-post-from-before-restart' }
  // When
  await f.receive(reply(unknownThread, { replyToBotMessageId: 'agent-post-from-before-restart' }))
  // Then
  expect(await handBack(f, unknownThread)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('the outreach origin expires after a day', async () => {
  // Given
  await using f = await handoffFixture()
  await reachOut(f)
  // When
  f.clock.now += 24 * 60 * 60_000 + 1
  await f.receive(reply())
  // Then
  expect(f.session(outreachKey).prompts[0]).not.toContain('outreach: true')
  expect(await handBack(f)).toMatchObject({ ok: false, code: 'no-outreach-origin' })
})

test('origin hints omit a recently visited target that would elevate authority', async () => {
  // Given
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/target'] },
      member: { match: ['discord:guild/source'] },
    }),
  })
  await f.receive(inbound(targetKey))
  // When
  await f.receive(inbound(sourceKey))
  // Then
  expect(f.session(sourceKey).prompts[0]).not.toContain('chat="target"')
})
