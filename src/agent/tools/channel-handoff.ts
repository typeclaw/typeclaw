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
      'Hand a result or request to the session that owns ANOTHER conversation, on any adapter. First use ' +
      '`channel_session_search` to find its target by conversation name, topic, or participant. When the work ' +
      'belongs there, hand it off instead of posting there from this session (reading it with `channel_read` is fine ' +
      'when that read is allowed; a speaker denied the read stays on this handoff path even when the search finds nothing). ' +
      'The session that owns that conversation receives your `text` as a private note from ' +
      'the user, reads its own latest messages, and then decides what to post, so newer requests there are not ' +
      'answered with a stale result. Your `text` is not posted verbatim: write what was done and what is left, ' +
      'not a finished channel message. It acts on behalf of the user who asked you this turn, with their permissions ' +
      'in the target conversation, without gaining authority over their source role. No recent participation is required. ' +
      'A pull request in a watched GitHub repo is a target even with no live session (adapter `github`, ' +
      'workspace `owner/repo`, chat `pr:<N>`); hand PR review requests there, because only the PR session can post a formal review. ' +
      'After a successful handoff, briefly tell the user here that it was passed on. ' +
      'Not available in a turn that was itself started by a handoff (reply with `channel_reply` there).',
    parameters: Type.Object({
      adapter: Type.Union(
        ADAPTER_IDS.map((a) => Type.Literal(a)),
        { description: 'Target adapter id from channel_session_search; it can differ from this session.' },
      ),
      workspace: Type.String({
        description: 'Discord guild id or Slack team id; "@dm" for direct-message channels.',
        minLength: 1,
      }),
      chat: Type.String({ description: 'Target channel id.', minLength: 1 }),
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
      const result: ChannelHandoffResult = await router.handoff({
        fromSessionId: sessionId,
        target: {
          adapter: params.adapter,
          workspace: params.workspace,
          chat: params.chat,
          thread: params.thread ?? null,
        },
        text: params.text,
      })
      const text = result.ok
        ? `Handed off to ${result.target}. That conversation's session will answer there with its current context; do not also post it yourself.`
        : `channel_handoff denied (${result.code}): ${result.error}`
      return { content: [{ type: 'text' as const, text }], details: result }
    },
  })
}
