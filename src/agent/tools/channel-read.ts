import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import type { ChannelRouter } from '@/channels/router'
import { ADAPTER_IDS, type AdapterId } from '@/channels/schema'
import type { ChannelHistoryMessage, ChannelKey, ChannelListEntry } from '@/channels/types'

import { renderHistoryMessage, renderHistoryMessages } from './channel-history-render'
import { type ChannelToolLogger, consoleChannelLogger, formatChannelToolFailure } from './channel-log'

// `chat` is absent for mode "list", which enumerates the whole workspace and
// so never counts as the speaker's own conversation.
export type ChannelReadTarget = { adapter: AdapterId; workspace: string; chat?: string; thread?: string }

export type CreateChannelReadToolOptions = {
  router: ChannelRouter
  logger?: ChannelToolLogger
  sessionId?: string
  // The calling channel session. Attachments rendered from a read of this same
  // conversation are registered here, so the attachment tools can fetch a file
  // the agent was just shown. Other chats are not registered: the registry
  // outlives the turn and lookup does not recheck the speaker's read access.
  origin?: ChannelKey
  // Decides per call whether the current speaker may read `target`. Absent
  // means no gate (composition tests without a permission service).
  canRead?: (target: ChannelReadTarget) => boolean
}

const READ_DENIED =
  "reading a conversation other than the current one requires the `fs.see.private` permission, which the current speaker's role does not have. " +
  'Hand the request to its owning session with channel_session_search and channel_handoff instead. ' +
  'An operator can grant the permission through `roles` in typeclaw.json.'

const DEFAULT_LIMIT = 20

// channel_read is the arbitrary-addressing read counterpart to channel_send:
// where channel_history is locked to the current session's chat, channel_read
// takes an explicit adapter/workspace/chat so the agent can look at a DIFFERENT
// conversation ("check the #general messages", "what's this message id"). Three
// modes share one tool to keep the per-turn tool-schema budget small, mirroring
// web_fetch's strategy union; mode-specific required params are validated at
// runtime since JSON-Schema can't express "required-if".
export function createChannelReadTool({
  router,
  logger = consoleChannelLogger,
  sessionId,
  origin,
  canRead,
}: CreateChannelReadToolOptions) {
  // Same boundary as buildChannelTools' sameConversation read gate: another
  // thread may be addressed as its own channel (Discord reads `thread ?? chat`).
  const registerAttachments: RegisterAttachments = (adapter, target, messages) => {
    if (
      origin?.adapter !== adapter ||
      origin.workspace !== target.workspace ||
      origin.chat !== target.chat ||
      (target.thread !== undefined && target.thread !== origin.thread)
    )
      return
    router.registerHistoryAttachments(origin, messages)
  }
  return defineTool({
    name: 'channel_read',
    label: 'Channel Read',
    description:
      'Read an external conversation without engaging. Supply `adapter` and `workspace`. Use `history` for recent messages (oldest first; `cursor` pages backward), `message` for one message, or `list` to discover chats. ' +
      'KakaoTalk workspaces: `@kakao-dm`, `@kakao-group`, `@kakao-open`. ' +
      'Reading outside this conversation, including `list`, requires `fs.see.private`. If denied, use `channel_session_search` and `channel_handoff` if available; do not post there directly.',
    parameters: Type.Object({
      mode: Type.Union([Type.Literal('history'), Type.Literal('message'), Type.Literal('list')], {
        description:
          'What to read: "history" (recent messages), "message" (one message by id), or "list" (discover chats).',
      }),
      adapter: Type.Union(
        ADAPTER_IDS.map((a) => Type.Literal(a)),
        { description: 'Adapter id, e.g. "discord-bot", "slack-bot".' },
      ),
      workspace: Type.String({
        description: 'Discord guild id or Slack team id (e.g. "T0ACME"); "@dm" for direct messages.',
        minLength: 1,
      }),
      chat: Type.Optional(
        Type.String({
          description: 'Channel/chat id. Required for mode "history" and "message"; omit for mode "list".',
          minLength: 1,
        }),
      ),
      thread: Type.Optional(
        Type.String({
          description: 'Optional thread id/ts to narrow history or a threaded message lookup.',
          minLength: 1,
        }),
      ),
      message_id: Type.Optional(
        Type.String({ description: 'Message id to fetch. Required for mode "message".', minLength: 1 }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: 'history/list: number of items to fetch (default 20). Adapters cap this further.',
          minimum: 1,
          maximum: 200,
        }),
      ),
      cursor: Type.Optional(
        Type.String({
          description: 'history/list: opaque cursor from a previous result to page further.',
          minLength: 1,
        }),
      ),
    }),

    async execute(_toolCallId, params) {
      const adapter = params.adapter
      const limit = params.limit ?? DEFAULT_LIMIT
      if (
        canRead !== undefined &&
        !canRead({
          adapter,
          workspace: params.workspace,
          ...(params.mode !== 'list' && params.chat !== undefined ? { chat: params.chat } : {}),
          ...(params.mode !== 'list' && params.thread !== undefined ? { thread: params.thread } : {}),
        })
      ) {
        logger.warn(
          formatChannelToolFailure(
            'channel_read',
            `${adapter}:${params.workspace}/${params.chat ?? '*'}: denied, speaker lacks fs.see.private`,
          ),
        )
        return fail(READ_DENIED)
      }

      let result: { content: { type: 'text'; text: string }[]; details: Details }
      switch (params.mode) {
        case 'history':
          result = await readHistory({ router, logger, adapter, params, limit, registerAttachments })
          break
        case 'message':
          result = await readMessage({ router, logger, adapter, params, registerAttachments })
          break
        case 'list':
          result = await readList({ router, logger, adapter, params, limit })
          break
      }
      // These are platform protocol errors, not natural-language intent matching.
      const error = result.details.error?.toLocaleLowerCase() ?? ''
      const accessDenied = [
        'missing access',
        'missing permissions',
        'access denied',
        'access_denied',
        'permission-denied',
        'forbidden',
        'http_403',
        'missing_scope',
        'not_in_channel',
      ].some((code) => error.includes(code))
      if (!result.details.ok && accessDenied && sessionId !== undefined && params.chat !== undefined) {
        const handoffTargets = router
          .searchSessions({
            fromSessionId: sessionId,
            query: '',
            conversation: { adapter, workspace: params.workspace, chat: params.chat, thread: params.thread ?? null },
          })
          .map((entry) => entry.target)
        if (handoffTargets.length > 0) {
          const hint = `Another adapter has an authorized live session for this conversation. Use channel_handoff with a target below instead of asking the user to repair this account's access:\n${JSON.stringify(handoffTargets)}`
          return {
            content: result.content.map((part) => ({ ...part, text: `${part.text}\n\n${hint}` })),
            details: { ...result.details, handoffTargets },
          }
        }
      }
      return result
    },
  })
}

type RegisterAttachments = (
  adapter: AdapterId,
  target: { workspace: string; chat: string; thread?: string },
  messages: readonly ChannelHistoryMessage[],
) => void

type Details = {
  ok: boolean
  error?: string
  count?: number
  nextCursor?: string
  handoffTargets?: readonly ChannelKey[]
}

function fail(error: string): { content: [{ type: 'text'; text: string }]; details: Details } {
  return { content: [{ type: 'text' as const, text: `channel_read error: ${error}` }], details: { ok: false, error } }
}

async function readHistory(args: {
  router: ChannelRouter
  logger: ChannelToolLogger
  adapter: AdapterId
  params: { workspace: string; chat?: string; thread?: string; cursor?: string }
  limit: number
  registerAttachments: RegisterAttachments
}) {
  const { router, logger, adapter, params, limit, registerAttachments } = args
  if (params.chat === undefined) {
    logger.warn(formatChannelToolFailure('channel_read', 'history-requires-chat'))
    return fail('mode "history" requires `chat`.')
  }
  const result = await router.fetchHistory(adapter, {
    workspace: params.workspace,
    chat: params.chat,
    thread: params.thread ?? null,
    limit,
    ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
  })
  if (!result.ok) {
    logger.warn(formatChannelToolFailure('channel_read', `${adapter}:${params.chat}: ${result.error}`))
    return fail(result.error)
  }
  registerAttachments(adapter, { ...params, chat: params.chat }, result.messages)
  const rendered = renderHistoryMessages(result.messages, adapter)
  const cursorLine =
    result.nextCursor !== undefined
      ? `\n\n(more older messages available — call channel_read again with cursor: ${JSON.stringify(result.nextCursor)})`
      : ''
  const header = `## ${adapter}:${params.workspace}/${params.chat} history (${result.messages.length} message${result.messages.length === 1 ? '' : 's'}, oldest first)`
  const details: Details =
    result.nextCursor !== undefined
      ? { ok: true, count: result.messages.length, nextCursor: result.nextCursor }
      : { ok: true, count: result.messages.length }
  return { content: [{ type: 'text' as const, text: `${header}\n${rendered}${cursorLine}` }], details }
}

async function readMessage(args: {
  router: ChannelRouter
  logger: ChannelToolLogger
  adapter: AdapterId
  params: { workspace: string; chat?: string; thread?: string; message_id?: string }
  registerAttachments: RegisterAttachments
}) {
  const { router, logger, adapter, params, registerAttachments } = args
  if (params.chat === undefined) {
    logger.warn(formatChannelToolFailure('channel_read', 'message-requires-chat'))
    return fail('mode "message" requires `chat`.')
  }
  if (params.message_id === undefined) {
    logger.warn(formatChannelToolFailure('channel_read', 'message-requires-message_id'))
    return fail('mode "message" requires `message_id`.')
  }
  const result = await router.getMessage(adapter, {
    chat: params.chat,
    thread: params.thread ?? null,
    messageId: params.message_id,
  })
  if (!result.ok) {
    logger.warn(formatChannelToolFailure('channel_read', `${adapter}:${params.chat}: ${result.error}`))
    return fail(result.error)
  }
  registerAttachments(adapter, { ...params, chat: params.chat }, [result.message])
  const header = `## ${adapter}:${params.workspace}/${params.chat} message ${params.message_id}`
  return {
    content: [{ type: 'text' as const, text: `${header}\n${renderHistoryMessage(result.message, adapter)}` }],
    details: { ok: true, count: 1 } satisfies Details,
  }
}

async function readList(args: {
  router: ChannelRouter
  logger: ChannelToolLogger
  adapter: AdapterId
  params: { workspace: string; cursor?: string }
  limit: number
}) {
  const { router, logger, adapter, params, limit } = args
  const result = await router.listChannels(adapter, {
    workspace: params.workspace,
    limit,
    ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
  })
  if (!result.ok) {
    logger.warn(formatChannelToolFailure('channel_read', `${adapter}:${params.workspace}: ${result.error}`))
    return fail(result.error)
  }
  const rendered = renderChannelList(result.entries)
  const cursorLine =
    result.nextCursor !== undefined
      ? `\n\n(more channels available — call channel_read again with cursor: ${JSON.stringify(result.nextCursor)})`
      : ''
  const header = `## ${adapter}:${params.workspace} channels (${result.entries.length})`
  const details: Details =
    result.nextCursor !== undefined
      ? { ok: true, count: result.entries.length, nextCursor: result.nextCursor }
      : { ok: true, count: result.entries.length }
  return { content: [{ type: 'text' as const, text: `${header}\n${rendered}${cursorLine}` }], details }
}

function renderChannelList(entries: readonly ChannelListEntry[]): string {
  if (entries.length === 0) return '(no channels)'
  return entries
    .map((e) => {
      const member = e.isMember === undefined ? '' : e.isMember ? ', member' : ', not-member'
      return `${e.name} (chat=${e.chat}, ${e.kind}${member})`
    })
    .join('\n')
}
