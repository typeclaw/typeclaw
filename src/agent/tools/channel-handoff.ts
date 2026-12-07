import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import type { ChannelHandoffResult, ChannelRouter } from '@/channels/router'
import { ADAPTER_IDS } from '@/channels/schema'

export type CreateChannelHandoffToolOptions = {
  router: Pick<ChannelRouter, 'handoff'>
  sessionId: string
}

// `channel_handoff` hands work to the session that owns another conversation
// instead of posting there with channel_send. A channel_send from here is
// written from THIS session's view of that conversation, which goes stale the
// moment people keep talking there; the owning session sees its latest
// messages and decides what (if anything) to post.
export function createChannelHandoffTool({ router, sessionId }: CreateChannelHandoffToolOptions) {
  return defineTool({
    name: 'channel_handoff',
    label: 'Channel Handoff',
    description:
      'Hand a result or request to the session that owns ANOTHER conversation, on any adapter. Not available in a turn that was itself started by a handoff (reply with `channel_reply` there). ' +
      'Find the target first with `channel_session_search` by conversation name, topic, or participant. When the work belongs there, hand it off instead of posting there yourself (`channel_read` is fine when allowed; a speaker denied the read stays on this path even when search finds nothing). ' +
      "Your `text` is a private brief of what was done and what is left, not a message to post verbatim; the target reads its latest messages before deciding what to post, and acts with the requester's permissions there without gaining authority over their source role. No recent participation is required. " +
      'A PR in a watched GitHub repo is a target even with no live session (adapter `github`, workspace `owner/repo`, chat `pr:<N>`); hand PR review requests there, because only the PR session can post a formal review. ' +
      'When a runtime note says you messaged this conversation from another one, pass `outreach: true` instead of a target to hand back there. ' +
      'After a successful handoff, briefly tell the user here.',
    parameters: Type.Object({
      outreach: Type.Optional(
        Type.Boolean({
          description:
            'Hand back to the conversation this one was opened from (see the outreach runtime note); omit the target fields.',
        }),
      ),
      adapter: Type.Optional(
        Type.Union(
          ADAPTER_IDS.map((a) => Type.Literal(a)),
          { description: 'Target adapter id from channel_session_search; it can differ from this session.' },
        ),
      ),
      workspace: Type.Optional(
        Type.String({
          description: 'Discord guild id or Slack team id; "@dm" for direct-message channels.',
          minLength: 1,
        }),
      ),
      chat: Type.Optional(Type.String({ description: 'Target channel id.', minLength: 1 })),
      thread: Type.Optional(
        Type.String({
          description: 'Optional thread id (Discord thread channel id, Slack parent thread_ts).',
          minLength: 1,
        }),
      ),
      text: Type.String({
        description:
          'What the owning session needs to know: the request, what you already did, and the result. Plain context, not a ready-to-post message.',
        minLength: 1,
      }),
    }),

    async execute(_toolCallId, params) {
      const { adapter, workspace, chat } = params
      const target =
        params.outreach === true
          ? ('outreach' as const)
          : adapter !== undefined && workspace !== undefined && chat !== undefined
            ? { adapter, workspace, chat, thread: params.thread ?? null }
            : undefined
      if (target === undefined)
        return {
          content: [
            { type: 'text' as const, text: 'channel_handoff needs adapter, workspace, and chat, or outreach: true.' },
          ],
          details: undefined,
        }
      const result: ChannelHandoffResult = await router.handoff({ fromSessionId: sessionId, target, text: params.text })
      const text = result.ok
        ? `Handed off to ${result.target}. That conversation's session will answer there with its current context; do not also post it yourself.`
        : `channel_handoff denied (${result.code}): ${result.error}`
      return { content: [{ type: 'text' as const, text }], details: result }
    },
  })
}
