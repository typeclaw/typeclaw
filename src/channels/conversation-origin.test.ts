import { expect, test } from 'bun:test'

import { rolesConfigSchema } from '@/permissions'

import { handoffFixture, inbound, sourceKey, targetKey } from './session-handoff.fixture'
import type { ChannelKey } from './types'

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

const outreachKey = { ...sourceKey, chat: 'outreach' }

async function reachOut(
  f: Awaited<ReturnType<typeof handoffFixture>>,
  from: ChannelKey = sourceKey,
  thread: string | null = null,
) {
  await f.receive(inbound(from, { text: 'Say hi to Bob for me.' }))
  const sent = await f.router.send(
    { adapter: outreachKey.adapter, workspace: outreachKey.workspace, chat: outreachKey.chat, thread, text: 'Hi!' },
    { authorSessionId: f.session(from).id },
  )
  expect(sent.ok).toBe(true)
}

test('a reply to an agent-initiated message learns where the outreach came from, once', async () => {
  // Given
  await using f = await handoffFixture()
  await reachOut(f)
  // When
  await f.receive(inbound(outreachKey, { authorId: 'bob', authorName: 'Bob', text: 'Tell Alice hi back.' }))
  await f.receive(inbound(outreachKey, { authorId: 'bob', authorName: 'Bob', text: 'Thanks.' }))
  // Then
  const prompts = f.session(outreachKey).prompts
  expect(prompts[0]).toContain('adapter="discord" workspace="guild" chat="source"')
  expect(prompts[0]).toContain('<@alice>')
  expect(prompts[1]).not.toContain('chat="source"')
})

test('a reply names its own outreach when several requesters reached the conversation', async () => {
  // Given
  await using f = await handoffFixture()
  const otherSource = { ...sourceKey, chat: 'other-source' }
  await reachOut(f, sourceKey, 'first-post')
  await reachOut(f, otherSource, 'second-post')
  const olderThread = { ...outreachKey, thread: 'first-post' }
  const unanchored = { ...outreachKey, thread: 'unrelated' }
  // When
  await f.receive(inbound(olderThread, { authorId: 'bob', authorName: 'Bob' }))
  await f.receive(inbound(unanchored, { authorId: 'bob', authorName: 'Bob' }))
  // Then
  expect(f.session(olderThread).prompts[0]).toContain('chat="source"')
  expect(f.session(olderThread).prompts[0]).not.toContain('chat="other-source"')
  expect(f.session(unanchored).prompts[0]).not.toContain('source"')
})

test('the outreach origin is withheld from a replier who cannot act in the source', async () => {
  // Given
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/source'] },
      member: { match: ['discord:guild/outreach'] },
    }),
  })
  await reachOut(f)
  // When
  await f.receive(inbound(outreachKey, { authorId: 'bob', authorName: 'Bob' }))
  // Then
  expect(f.session(outreachKey).prompts[0]).not.toContain('chat="source"')
})

test('a reply to an inaccessible outreach never falls back to another requester', async () => {
  // Given
  await using f = await handoffFixture({
    roles: rolesConfigSchema.parse({
      owner: { match: ['discord:guild/source'] },
      member: { match: ['discord:guild/other-source', 'discord:guild/outreach'] },
    }),
  })
  await reachOut(f, sourceKey, 'first-post')
  await reachOut(f, { ...sourceKey, chat: 'other-source' }, 'second-post')
  const olderThread = { ...outreachKey, thread: 'first-post' }
  // When
  await f.receive(inbound(olderThread, { authorId: 'bob', authorName: 'Bob' }))
  // Then
  expect(f.session(olderThread).prompts[0]).not.toContain('source"')
})

test('the outreach origin expires after a day', async () => {
  // Given
  await using f = await handoffFixture()
  await reachOut(f)
  // When
  f.clock.now += 24 * 60 * 60_000 + 1
  await f.receive(inbound(outreachKey, { authorId: 'bob', authorName: 'Bob' }))
  // Then
  expect(f.session(outreachKey).prompts[0]).not.toContain('chat="source"')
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
