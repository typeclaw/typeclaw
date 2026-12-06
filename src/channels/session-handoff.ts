import { randomUUID } from 'node:crypto'

import type { ChannelParticipant, SessionOrigin } from '@/agent/session-origin'
import { CORE_PERMISSIONS, type PermissionService } from '@/permissions'

import { canonicalGithubRepo } from './github-repo'
import type { ConfigForAdapter } from './router'
import type { AdapterId } from './schema'
import { channelKeyId, type ChannelKey, type InboundMessage, type RouteReceipt } from './types'

export type HandoffSession = {
  readonly sessionId: string
  readonly key: ChannelKey
  readonly keyId: string
  readonly destroyed: boolean
  readonly currentTurnHandoff: boolean
  readonly lastTurnHandoff: boolean
  readonly draining: boolean
  readonly currentTurnAuthorId: string | null
  readonly lastTurnAuthorId: string | null
  readonly currentTurnAuthorAdapter: AdapterId
  readonly lastTurnAuthorAdapter: AdapterId
  readonly participants: readonly ChannelParticipant[]
  readonly room?: InboundMessage['room']
  readonly lastInboundIsDm: boolean
}

export type ChannelHandoffResult =
  | { ok: true; target: string }
  | {
      ok: false
      code:
        | 'no-source-session'
        | 'loop'
        | 'same-conversation'
        | 'no-requester'
        | 'target-not-live'
        | 'no-outreach-origin'
        | 'requester-unknown-in-target'
        | 'would-elevate'
        | 'denied'
        | 'not-engaged'
      error: string
    }

type HandoffAccess =
  | {
      ok: true
      source: HandoffSession
      target: HandoffSession
      authorId: string
      authorAdapter: AdapterId
      authorName: string
    }
  | Extract<ChannelHandoffResult, { ok: false }>

export function findHandoffSource(sessions: ReadonlyMap<string, HandoffSession>, sessionId: string) {
  return [...sessions.values()].find((session) => session.sessionId === sessionId && !session.destroyed)
}

export function checkHandoffAccess(args: {
  source: HandoffSession | undefined
  target: HandoffSession | undefined
  permissions: PermissionService
  // Only an actual handoff may use the PR fallback role. Discovery stays on
  // matched roles because search results carry conversation excerpts.
  allowPullRequestFallback?: boolean
}): HandoffAccess {
  const { source, target, permissions } = args
  if (source === undefined)
    return { ok: false, code: 'no-source-session', error: 'handoff requires a live source channel session' }
  if (source.currentTurnHandoff || (!source.draining && source.lastTurnHandoff))
    return { ok: false, code: 'loop', error: 'this turn was started by a handoff; answer with channel_reply' }
  if (target === undefined || target.destroyed)
    return { ok: false, code: 'target-not-live', error: 'no live session owns that conversation' }
  if (target.keyId === source.keyId)
    return { ok: false, code: 'same-conversation', error: 'target is this conversation; use channel_reply' }
  const authorId = source.currentTurnAuthorId ?? source.lastTurnAuthorId
  if (authorId === null)
    return { ok: false, code: 'no-requester', error: 'no authenticated requester to act on behalf of' }
  const authorAdapter =
    source.currentTurnAuthorId !== null ? source.currentTurnAuthorAdapter : source.lastTurnAuthorAdapter
  const origin = (session: HandoffSession): SessionOrigin => ({
    kind: 'channel',
    ...session.key,
    ...(session.room?.parentChat !== undefined ? { parentChat: session.room.parentChat } : {}),
    lastInboundAuthorId: authorId,
    lastInboundAuthorAdapter: authorAdapter,
  })
  const targetOrigin = origin(target)
  // Any commenter on a PR without a matching rule acts there at the fallback
  // role. A requester from another platform has no GitHub identity, so a
  // handoff gives them that same floor instead of a refusal; the dominance and
  // channel.respond checks below still bound it. The turn posts as the agent's
  // GitHub account onto the PR, so GitHub's own access control decides who
  // sees the result. Issues, review threads, and chat platforms keep
  // requireMatch: their fallback role presumes participation the requester lacks.
  const targetRole =
    args.allowPullRequestFallback === true && isGithubPullRequest(target.key)
      ? permissions.resolveRole(targetOrigin)
      : permissions.resolveRole(targetOrigin, { requireMatch: true })
  const targetPermissions = targetRole === undefined ? undefined : permissions.permissionsForRole(targetRole)
  if (targetPermissions === undefined)
    return {
      ok: false,
      code: 'requester-unknown-in-target',
      error: 'the authenticated requester has no matching known role in the target conversation',
    }
  const sourceRole = permissions.resolveRole(origin(source))
  const sourcePermissions = permissions.permissionsForRole(sourceRole)
  if (
    sourcePermissions === undefined ||
    targetPermissions.some((permission) => !sourcePermissions.includes(permission))
  )
    return {
      ok: false,
      code: 'would-elevate',
      error: 'the target grants authority the requester does not hold in the source; request there directly',
    }
  if (!permissions.has(targetOrigin, CORE_PERMISSIONS.channelRespond))
    return { ok: false, code: 'denied', error: 'the requester cannot engage the agent in the target conversation' }
  // Capability dominance already bounds every accepted handoff, including
  // owners. Recent participation adds no authority proof and blocks legitimate
  // work across accounts or after an idle period.
  return {
    ok: true,
    source,
    target,
    authorId,
    authorAdapter,
    authorName: source.participants.find((participant) => participant.authorId === authorId)?.authorName ?? authorId,
  }
}

export function createSessionHandoff(options: {
  sessions: ReadonlyMap<string, HandoffSession>
  permissions: PermissionService
  route: (event: InboundMessage) => Promise<RouteReceipt>
  logger: { info: (message: string) => void }
  now: () => number
  configForAdapter: ConfigForAdapter
}) {
  return async (args: {
    fromSessionId: string
    target: ChannelKey
    text: string
    // Used when no live session owns the target; routing the handoff starts one.
    coldTarget?: HandoffSession
  }): Promise<ChannelHandoffResult> => {
    const targetId = channelKeyId(args.target)
    const access = checkHandoffAccess({
      source: findHandoffSource(options.sessions, args.fromSessionId),
      target:
        options.sessions.get(targetId) ??
        args.coldTarget ??
        githubPullRequestTarget(args.target, options.sessions, options.configForAdapter),
      permissions: options.permissions,
      allowPullRequestFallback: true,
    })
    if (!access.ok) {
      options.logger.info(`[channels] handoff ${args.fromSessionId} -> ${targetId}: refused ${access.code}`)
      return access
    }
    const { source, target } = access
    const fromWhere = source.lastInboundIsDm ? 'a private DM' : `another conversation (${source.keyId})`
    const receipt = await options.route({
      ...target.key,
      ...(target.room !== undefined ? { room: target.room } : {}),
      routingNote:
        `[handoff: ${access.authorName} asked you for this in ${fromWhere}. It was NOT posted in this conversation and nobody ` +
        "here has seen it. Read this conversation's latest messages first: if someone has since asked for something newer " +
        'or the result below is outdated, act on the current state instead of repeating it, or stay silent if nothing is ' +
        'needed. Share only what this conversation needs, not private details.]',
      handoff: true,
      text: args.text,
      externalMessageId: `handoff:${randomUUID()}`,
      eventKind: 'handoff',
      authorId: access.authorId,
      authorAdapter: access.authorAdapter,
      authorName: access.authorName,
      authorIsBot: false,
      isBotMention: true,
      suppressSticky: true,
      replyToBotMessageId: null,
      mentionsOthers: false,
      replyToOtherMessageId: null,
      isDm: target.lastInboundIsDm,
      ts: options.now(),
    })
    options.logger.info(`[channels] handoff ${source.keyId} -> ${target.keyId}: ${receipt.kind}`)
    switch (receipt.kind) {
      case 'accepted':
      case 'duplicate':
        return { ok: true, target: target.keyId }
      case 'denied':
        return { ok: false, code: 'denied', error: 'target authorization changed or its adapter is unavailable' }
      case 'observed':
      case 'control':
        return { ok: false, code: 'not-engaged', error: 'the target did not accept the handoff' }
    }
  }
}

function isGithubPullRequest(key: ChannelKey): boolean {
  return key.adapter === 'github' && key.thread === null && /^pr:[1-9]\d*$/.test(key.chat)
}

// GitHub starts a PR conversation's session only when a webhook event arrives,
// so a review asked for in another conversation would have no live target and
// nowhere to be posted. A PR in a watched repo is a conversation the agent
// already serves; routing the handoff there starts its session. Repo names are
// case-insensitive on GitHub, so a differently spelled slug must still reach
// the live session rather than start a second one beside it.
function githubPullRequestTarget(
  key: ChannelKey,
  sessions: ReadonlyMap<string, HandoffSession>,
  configForAdapter: ConfigForAdapter,
): HandoffSession | undefined {
  if (!isGithubPullRequest(key)) return undefined
  const repo = canonicalGithubRepo(key.workspace)
  const live = [...sessions.values()].find(
    (session) =>
      !session.destroyed &&
      isGithubPullRequest(session.key) &&
      session.key.chat === key.chat &&
      canonicalGithubRepo(session.key.workspace) === repo,
  )
  if (live !== undefined) return live
  const config = configForAdapter('github')
  if (config?.enabled !== true || !('repos' in config) || !Array.isArray(config.repos)) return undefined
  const watched = config.repos.find(
    (entry): entry is string => typeof entry === 'string' && canonicalGithubRepo(entry) === repo,
  )
  if (watched === undefined) return undefined
  // The configured spelling is what open-PR reconciliation keys this PR by.
  const coldKey: ChannelKey = { ...key, workspace: watched.trim() }
  return {
    sessionId: '',
    key: coldKey,
    keyId: channelKeyId(coldKey),
    destroyed: false,
    currentTurnHandoff: false,
    lastTurnHandoff: false,
    draining: false,
    currentTurnAuthorId: null,
    lastTurnAuthorId: null,
    currentTurnAuthorAdapter: 'github',
    lastTurnAuthorAdapter: 'github',
    participants: [],
    lastInboundIsDm: false,
  }
}
