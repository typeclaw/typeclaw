import { describe, expect, test } from 'bun:test'

import { wrapSystemTool } from '@/agent/plugin-tools'
import { createChannelHandoffTool } from '@/agent/tools/channel-handoff'
import { createChannelReplyTool } from '@/agent/tools/channel-reply'
import { rolesConfigSchema } from '@/permissions'
import { createHookBus } from '@/plugin'

import type { ChannelHandoffResult } from './session-handoff'
import { handoffFixture, inbound, sourceKey, targetKey } from './session-handoff.fixture'
import { channelKeyId, type ChannelKey } from './types'

describe('cross-adapter handoff', () => {
  for (const thread of ['1699999999.000100', null]) {
    test(`wrapped handoff delivers path-shaped context to a Slack conversation with thread ${thread}`, async () => {
      await using f = await handoffFixture({
        roles: rolesConfigSchema.parse({ member: { match: ['slack:*'] } }),
      })
      const source = { adapter: 'slack-bot' as const, workspace: 'T0', chat: 'source', thread: null }
      const target = { ...source, chat: 'target', thread }
      await f.receive(inbound(target))
      await f.receive(inbound(source))
      const session = f.session(source)
      const tool = wrapSystemTool(createChannelHandoffTool({ router: f.router, sessionId: session.id }), {
        agentDir: f.agentDir,
        sessionId: session.id,
        hooks: createHookBus(),
        permissions: f.permissions,
        getOrigin: () => session.origin.current,
      })
      const text = 'Retry /warehouse/approval and record the result in workspace/report.md.'
      const result = await tool.execute(
        'handoff',
        {
          adapter: target.adapter,
          workspace: target.workspace,
          chat: target.chat,
          ...(thread === null ? {} : { thread }),
          text,
        },
        undefined,
        undefined,
        session.context,
      )
      await f.flush(target)

      expect(result.details).toEqual({ ok: true, target: channelKeyId(target) })
      expect(f.session(target).prompts.at(-1)).toContain(text)
      expect(f.session(target).origin.current).toMatchObject({
        lastInboundAuthorId: 'alice',
        adapter: 'slack-bot',
        chat: target.chat,
        thread,
      })
      expect(f.sent).toEqual([])
    })
  }

  test('delivers through the target bot identity without reply anchors', async () => {
    // Given: only Bob spoke in the target; Alice requested work in a user-account session.
    await using f = await handoffFixture()
    await f.receive(inbound(targetKey, { authorId: 'bob', authorName: 'Bob' }))
    await f.receive(inbound(sourceKey))
    f.session(targetKey).onPrompt = async () => {
      const tool = createChannelReplyTool({ router: f.router, origin: targetKey, sessionId: f.session(targetKey).id })
      await tool.execute(
        'reply',
        { text: 'Completed in the owning conversation.', continue_after_reply: false },
        undefined,
        undefined,
        f.session(targetKey).context,
      )
    }
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(sourceKey).id,
      target: targetKey,
      text: 'Do the work.',
    })
    await f.flush(targetKey)
    // Then
    expect(result).toEqual({ ok: true, target: channelKeyId(targetKey) })
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]).toMatchObject({ adapter: 'discord-bot', chat: 'target' })
    expect(f.sent[0]?.replyTo).toBeUndefined()
    expect(f.session(targetKey).origin.current).toMatchObject({
      lastInboundAuthorId: 'alice',
      lastInboundAuthorAdapter: 'discord',
    })
  })

  test('refuses a foreign author whose raw ID matches a privileged target author', async () => {
    // Given
    await using f = await handoffFixture({
      roles: rolesConfigSchema.parse({ owner: { match: ['discord:* author:alice', 'slack:* author:alice'] } }),
    })
    const foreign = { ...sourceKey, adapter: 'slack-bot' as const }
    await f.receive(inbound(targetKey))
    await f.receive(inbound(foreign))
    // When
    const result = await f.router.handoff({ fromSessionId: f.session(foreign).id, target: targetKey, text: '/help' })
    // Then
    expect(result).toMatchObject({ ok: false, code: 'requester-unknown-in-target' })
    expect(f.session(targetKey).prompts).toHaveLength(1)
    expect(f.sent).toEqual([])
    expect(f.logs.some((line) => line.includes('requester-unknown-in-target'))).toBe(true)
  })

  test('a foreign authorless grant stays bounded during the actual target turn', async () => {
    // Given
    await using f = await handoffFixture({
      roles: rolesConfigSchema.parse({
        owner: { match: ['discord:* author:alice'] },
        member: { match: ['slack:*', 'discord:*'] },
      }),
    })
    const foreign = { ...sourceKey, adapter: 'slack-bot' as const }
    await f.receive(inbound(targetKey, { authorId: 'bob' }))
    await f.receive(inbound(foreign))
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(foreign).id,
      target: targetKey,
      text: 'Handle this.',
    })
    await f.flush(targetKey)
    // Then: the coincident local Alice owner grant never applies.
    expect(result.ok).toBe(true)
    expect(f.permissions.resolveRole(f.session(targetKey).origin.current)).toBe('member')
    expect(f.session(targetKey).origin.current).toMatchObject({ lastInboundAuthorAdapter: 'slack-bot' })
  })

  test('refuses an elevating authorless foreign grant even for a recent participant', async () => {
    // Given
    await using f = await handoffFixture({
      roles: rolesConfigSchema.parse({ owner: { match: ['discord:*'] }, member: { match: ['slack:*'] } }),
    })
    const foreign = { ...sourceKey, adapter: 'slack-bot' as const }
    await f.receive(inbound(targetKey))
    await f.receive(inbound(foreign))
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(foreign).id,
      target: targetKey,
      text: 'Escalate.',
    })
    // Then
    expect(result).toMatchObject({ ok: false, code: 'would-elevate' })
    expect(f.sent).toEqual([])
  })

  for (const role of ['owner', 'member'] as const) {
    test(`${role} can hand off after the participation window expires`, async () => {
      // Given
      await using f = await handoffFixture({ roles: rolesConfigSchema.parse({ [role]: { match: ['discord:*'] } }) })
      await f.receive(inbound(targetKey))
      f.clock.now += 31 * 60_000
      await f.receive(inbound(sourceKey))
      // When
      const result = await f.router.handoff({
        fromSessionId: f.session(sourceKey).id,
        target: targetKey,
        text: 'Continue.',
      })
      await f.flush(targetKey)
      // Then
      expect(result.ok).toBe(true)
      expect(f.session(targetKey).prompts.at(-1)).toContain('Continue.')
    })
  }

  test('context-only handling and loop refusal survive the adapter boundary', async () => {
    // Given
    const claims: string[] = []
    await using f = await handoffFixture({
      claimHandler: async (input) => {
        claims.push(input.text)
        return { kind: 'consumed', reply: 'claimed' }
      },
    })
    await f.receive(inbound(targetKey))
    await f.receive(inbound(sourceKey))
    let nested: ChannelHandoffResult | undefined
    f.session(targetKey).onPrompt = async () => {
      nested = await f.router.handoff({ fromSessionId: f.session(targetKey).id, target: sourceKey, text: 'Loop.' })
    }
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(sourceKey).id,
      target: targetKey,
      text: '/help claim-7K9M-2X3R',
    })
    await f.flush(targetKey)
    // Then
    expect(result.ok).toBe(true)
    expect(f.session(targetKey).prompts.at(-1)).toContain('/help claim-7K9M-2X3R')
    expect(nested).toMatchObject({ ok: false, code: 'loop' })
    expect(claims).toEqual([])
    expect(f.sent).toEqual([])
  })

  test('rechecks changed target roles and keeps refusals off channels', async () => {
    // Given
    await using f = await handoffFixture()
    await f.receive(inbound(targetKey))
    await f.receive(inbound(sourceKey))
    f.permissions.replaceRoles(rolesConfigSchema.parse({ member: { match: ['discord:guild/source'] } }))
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(sourceKey).id,
      target: targetKey,
      text: 'Continue.',
    })
    // Then
    expect(result).toMatchObject({ ok: false, code: 'requester-unknown-in-target' })
    expect(f.sent).toEqual([])
  })
})

const discordThread: ChannelKey = { adapter: 'discord-bot', workspace: 'guild', chat: 'thread', thread: null }
const pullRequest: ChannelKey = { adapter: 'github', workspace: 'acme/widgets', chat: 'pr:5', thread: null }
const owner = { authorId: 'owner-discord', authorName: 'Owner' }

describe('handoff to an idle GitHub pull request', () => {
  const repoMember = rolesConfigSchema.parse({
    owner: { match: ['discord:* author:owner-discord'] },
    member: { match: ['github:acme/widgets'] },
  })

  test('starts the session of a PR in a watched repo', async () => {
    // Given: no GitHub event has opened a session for the PR yet.
    await using f = await handoffFixture({ roles: repoMember, githubRepos: ['acme/widgets'] })
    await f.receive(inbound(discordThread, owner))
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(discordThread).id,
      target: pullRequest,
      text: 'Owner asked for a review of PR #5.',
    })
    await f.flush(pullRequest)
    // Then
    expect(result).toEqual({ ok: true, target: channelKeyId(pullRequest) })
    expect(f.session(pullRequest).prompts.at(-1)).toContain('Owner asked for a review of PR #5.')
    expect(f.session(pullRequest).origin.current).toMatchObject({
      adapter: 'github',
      chat: 'pr:5',
      lastInboundAuthorId: 'owner-discord',
    })
    expect(f.sent).toEqual([])
  })

  test('a differently cased repo reaches the live PR session instead of starting another', async () => {
    // Given: the PR session was opened under the webhook's spelling.
    await using f = await handoffFixture({ roles: repoMember, githubRepos: ['acme/widgets'] })
    await f.receive(inbound(pullRequest, { authorId: 'maintainer-github', authorName: 'maintainer' }))
    await f.receive(inbound(discordThread, owner))
    const sessionCount = f.sessions.size
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(discordThread).id,
      target: { ...pullRequest, workspace: 'Acme/Widgets' },
      text: 'Owner asked for a review of PR #5.',
    })
    await f.flush(pullRequest)
    // Then
    expect(result).toEqual({ ok: true, target: channelKeyId(pullRequest) })
    expect(f.sessions.size).toBe(sessionCount)
    expect(f.session(pullRequest).prompts.at(-1)).toContain('Owner asked for a review of PR #5.')
  })

  for (const target of [
    { ...pullRequest, workspace: 'acme/other' },
    { ...pullRequest, chat: 'issue:5' },
    { ...pullRequest, thread: '123' },
  ]) {
    test(`does not start a session for ${channelKeyId(target)}`, async () => {
      // Given
      await using f = await handoffFixture({ roles: repoMember, githubRepos: ['acme/widgets'] })
      await f.receive(inbound(discordThread, owner))
      // When
      const result = await f.router.handoff({ fromSessionId: f.session(discordThread).id, target, text: 'Review.' })
      // Then
      expect(result).toMatchObject({ ok: false, code: 'target-not-live' })
      expect(f.sessions.has(channelKeyId(target))).toBe(false)
    })
  }
})

describe('handoff to a GitHub pull request without a matching rule', () => {
  // Only a GitHub-authored rule exists, and the fallback role may respond.
  const respondingGuest = rolesConfigSchema.parse({
    owner: { match: ['discord:* author:owner-discord'] },
    trusted: { match: ['github:* author:maintainer-github'] },
    guest: { permissions: ['channel.respond', 'subagent.spawn'] },
  })
  const maintainer = { authorId: 'maintainer-github', authorName: 'maintainer' }

  for (const target of [
    { ...pullRequest, chat: 'issue:7' },
    { ...pullRequest, thread: '123' },
  ]) {
    test(`keeps requiring a matching rule for live ${channelKeyId(target)}`, async () => {
      // Given
      await using f = await handoffFixture({ roles: respondingGuest, githubRepos: ['acme/widgets'] })
      await f.receive(inbound(target, maintainer))
      await f.receive(inbound(discordThread, owner))
      // When
      const result = await f.router.handoff({ fromSessionId: f.session(discordThread).id, target, text: 'Review.' })
      // Then
      expect(result).toMatchObject({ ok: false, code: 'requester-unknown-in-target' })
    })
  }

  test('session search does not disclose the PR to the unmatched requester', async () => {
    // Given
    await using f = await handoffFixture({ roles: respondingGuest, githubRepos: ['acme/widgets'] })
    await f.receive(inbound(pullRequest, { ...maintainer, text: 'Private rollout notes.' }))
    await f.receive(inbound(discordThread, owner))
    // When
    const targets = f.router.searchSessions({ fromSessionId: f.session(discordThread).id, query: 'rollout' })
    // Then
    expect(targets).toEqual([])
  })

  test('acts at the PR fallback role', async () => {
    // Given
    await using f = await handoffFixture({ roles: respondingGuest, githubRepos: ['acme/widgets'] })
    await f.receive(inbound(pullRequest, maintainer))
    await f.receive(inbound(discordThread, owner))
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(discordThread).id,
      target: pullRequest,
      text: 'Owner asked for a review of PR #5.',
    })
    // Then
    expect(result).toEqual({ ok: true, target: channelKeyId(pullRequest) })
  })

  test('refuses when strangers cannot engage the agent on the PR', async () => {
    // Given: the stock guest role grants nothing.
    await using f = await handoffFixture({
      roles: rolesConfigSchema.parse({ owner: { match: ['discord:* author:owner-discord'] } }),
      githubRepos: ['acme/widgets'],
    })
    await f.receive(inbound(discordThread, owner))
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(discordThread).id,
      target: pullRequest,
      text: 'Review.',
    })
    // Then
    expect(result).toMatchObject({ ok: false, code: 'denied' })
    expect(f.sessions.has(channelKeyId(pullRequest))).toBe(false)
  })

  test('the PR fallback role cannot exceed the requester source role', async () => {
    // Given: the fallback role grants session.admin, which a Discord member lacks.
    await using f = await handoffFixture({
      roles: rolesConfigSchema.parse({
        member: { match: ['discord:*'] },
        guest: { permissions: ['channel.respond', 'session.admin'] },
      }),
      githubRepos: ['acme/widgets'],
    })
    await f.receive(inbound(discordThread))
    // When
    const result = await f.router.handoff({
      fromSessionId: f.session(discordThread).id,
      target: pullRequest,
      text: 'Review.',
    })
    // Then
    expect(result).toMatchObject({ ok: false, code: 'would-elevate' })
  })
})
