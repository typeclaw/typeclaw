import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import { githubReviewChecks } from '@/channels/github-review-check'
import { observeVerifiedDismissals } from '@/channels/github-review-turn-ledger'
import type { GithubTokenBridge } from '@/channels/github-token-bridge'
import type { ChannelRouter } from '@/channels/router'
import type { ChannelAdapterConfig, GithubAdapterConfig } from '@/channels/schema'
import type {
  ChannelSelfIdentityResolver,
  InboundMessage,
  RecoveryAdapterCallbacks,
  RouteReceipt,
} from '@/channels/types'
import { resolveSecret } from '@/secrets/resolve'
import type { GithubSecretsBlock } from '@/secrets/schema'

import { describeError } from '../../describe-error'
import { canonicalGithubRepo } from '../../github-repo'
import { withOutboundAccount } from '../outbound-account'
import { createGithubAppSelfStore } from './app-self-store'
import { buildAuthStrategy, type GithubAuthContext } from './auth'
import { GITHUB_API_BASE, githubJsonHeaders } from './auth-pat'
import { createGithubChannelNameResolver } from './channel-resolver'
import { createDeliveryDedup } from './dedup'
import { findPermissionGaps } from './event-permissions'
import { createGithubFetchAttachmentCallback } from './fetch-attachment'
import { createChatWorkspaceIndex, createGithubHistoryCallback } from './history'
import {
  createGithubWebhookHandler,
  processVerifiedGithubDelivery,
  resolveBotMentionLogins,
  type GithubWebhookHandlerOptions,
} from './inbound'
import { readGithubLastAlive, writeGithubLastAlive } from './last-alive'
import { applyManagedPath, buildManagedPath, resolveAgentId } from './managed-path'
import { createGithubMembershipResolver } from './membership'
import { createGithubOutboundCallback } from './outbound'
import { loadPendingReviewStore, type PendingReviewStore } from './pending-review-store'
import {
  buildAppPermissionPreflightGuidance,
  buildPermissionGuidance,
  parseListHooksPermissionStatus,
} from './permission-guidance'
import { createGithubReactionCallback, createGithubRemoveReactionCallback } from './reactions'
import { createGithubOwnReactionCallbacks } from './reactions'
import { loadReconcileCooldownStore, type ReconcileCooldownStore } from './reconcile-cooldown-store'
import { completePendingReview, reconcileOpenPrs, replayPendingReviews } from './reconcile-open-prs'
import { createRecoveredGuidLog, recoverFailedGithubDeliveries } from './recover-failed-deliveries'
import { createGithubRecoveryCallbacks } from './recovery'
import {
  createGithubReviewCheckPublisher,
  createReviewCheckLeaseStore,
  reviewCheckDetails,
  reviewCheckName,
} from './review-check'
import { createGithubReviewStateResolver } from './review-state'
import { createGithubReviewSubmitter } from './review-submitter'
import { createGithubReviewThreadResolver } from './review-thread-resolver'
import { createTeamMembershipChecker } from './team-membership'
import { deregisterGithubWebhooks, registerGithubWebhooks, type WebhookRegistrationResult } from './webhook-register'

export type GithubAdapterLogger = {
  info: (m: string) => void
  warn: (m: string) => void
  error: (m: string) => void
}

export type GithubAdapterOptions = {
  router: ChannelRouter
  configRef: () => ChannelAdapterConfig & GithubAdapterConfig
  secrets: GithubSecretsBlock
  agentDir: string
  logger?: GithubAdapterLogger
  fetchImpl?: typeof fetch
  httpListenImpl?: (port: number, handler: (req: Request) => Promise<Response>) => { stop: () => Promise<void> }
  tunnelUrl?: () => string | null
  // Whether a channel-bound tunnel exists in typeclaw.json#tunnels[] for the
  // github channel. Used to distinguish "no tunnel configured (operator opted
  // out)" from "tunnel configured but not producing a URL (something is
  // wrong)" so the skip-registration log can be precise and actionable.
  // Optional so tests that don't exercise the tunnel-status path can omit it.
  tunnelConfiguredForChannel?: () => boolean
  // Sleep between learning the public webhook URL and telling GitHub about
  // it. cloudflared prints the trycloudflare.com URL as soon as the control
  // connection comes up, but the Cloudflare edge needs a beat to start
  // routing traffic for that hostname. If we register with GitHub the
  // instant we know the URL, GitHub's automatic `ping` delivery races the
  // edge and lands "failed to connect to host". 2s is enough on every
  // network we've tested; tests pass 0 to skip.
  webhookRegistrationDelayMs?: number
  // Test-only: replaces the wall-clock sleep used for the registration
  // delay above. Production leaves it undefined and we use `setTimeout`.
  sleep?: (ms: number) => Promise<void>
  // How often to proactively refresh a PAT and update GH_TOKEN
  // when the adapter is running but has not made an outbound API call
  // recently. Zero disables the background refresh entirely.
  // Default: 30 minutes.
  tokenRefreshIntervalMs?: number
  // Test-only: replaces `setInterval` so tests can control when the
  // background refresh fires without waiting on real wall-clock time.
  setInterval?: (handler: () => void, ms: number) => { clear: () => void }
  // How often to sweep each managed hook's GitHub delivery log for events whose
  // inbound delivery failed (and that GitHub never redelivered), re-injecting
  // them through the live event path. Zero disables the sweep. Default: 5 min.
  deliveryRecoveryIntervalMs?: number
  // How often to re-run the open-PR reconcile pass after the initial start()
  // pass, so a genuinely-missed PR recovers without another restart. Per-PR
  // replay is bounded by the durable cooldown store. Zero disables the periodic
  // re-run (the start() pass still fires). Default: 30 min.
  reconcileIntervalMs?: number
  // Write-side of the GithubTokenBridge. On App-auth start the adapter
  // registers a per-repo minter here so runtime consumers can resolve a token
  // for validated `gh` commands and backup; it unregisters on stop. PAT auth
  // does not register (the seeded GH_TOKEN already covers every repo a
  // classic PAT can reach, and a fine-grained PAT cannot be re-minted per repo).
  githubTokenBridge?: GithubTokenBridge
}

export type GithubAdapter = {
  start: () => Promise<void>
  stop: () => Promise<void>
  isConnected: () => boolean
}

const consoleLogger: GithubAdapterLogger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
}

const DEFAULT_WEBHOOK_REGISTRATION_DELAY_MS = 2_000
const DEFAULT_TOKEN_REFRESH_INTERVAL_MS = 30 * 60 * 1000
const DEFAULT_DELIVERY_RECOVERY_INTERVAL_MS = 5 * 60 * 1000
// GitHub retains the delivery log for 3 days; sweep a little under that so a
// failed delivery is always still listable on the next interval.
const DELIVERY_RECOVERY_LOOKBACK_MS = 70 * 60 * 60 * 1000
// Bounds an LLM-session storm if a bad tunnel window drops a large burst.
const MAX_RECOVERED_PER_SWEEP = 50
// The reconcile pass reruns on this cadence so a genuinely-missed `opened`
// recovers without waiting for another restart. Per-PR replay is bounded by the
// durable cooldown store, so a tick is cheap when nothing new needs review.
const DEFAULT_RECONCILE_INTERVAL_MS = 30 * 60 * 1000

// Pending reviews admitted during this process, keyed by its router. A tunnel URL change
// rebuilds and restarts the adapter seconds after boot, but the router and the review
// turns it already admitted keep running. The boot replay exists for work an earlier
// process lost, so a later start in the same process must not admit that work again.
const pendingAdmissionsByRouter = new WeakMap<object, Set<string>>()

function pendingAdmissionKey(repo: string, prNumber: number, work: { headSha: string; kind: string }): string {
  return `${canonicalGithubRepo(repo)}#${prNumber}@${work.headSha}:${work.kind}`
}

export function createGithubAdapter(options: GithubAdapterOptions): GithubAdapter {
  const logger = options.logger ?? consoleLogger
  const fetchImpl = options.fetchImpl ?? fetch
  const webhookRegistrationDelayMs = options.webhookRegistrationDelayMs ?? DEFAULT_WEBHOOK_REGISTRATION_DELAY_MS
  const sleep = options.sleep ?? defaultSleep
  const auth = buildAuthStrategy({
    auth: options.secrets.auth,
    fetchImpl,
    appSelfStore: createGithubAppSelfStore(options.agentDir, logger),
  })
  const webhookSecret = resolveSecret(options.secrets.webhookSecret, undefined, process.env)
  if (webhookSecret === undefined || webhookSecret.trim() === '') throw new Error('GitHub webhookSecret is missing')

  let server: { stop: () => Promise<void> } | null = null
  let selfId: string | null = null
  let selfLogin: string | null = null
  let started = false
  let managedHooks: ReadonlyArray<{ repo: string; hookId: number }> = []
  let tokenRefreshTimer: { clear: () => void } | null = null
  let deliveryRecoveryTimer: { clear: () => void } | null = null
  let reconcileTimer: { clear: () => void } | null = null
  let reconcileCooldownStore: ReconcileCooldownStore | null = null
  let pendingReviewStore: PendingReviewStore | null = null
  let stopObservingDismissals: (() => void) | null = null
  let lifecycleGeneration = 0
  let unregisterTokenBridge: (() => void) | null = null
  let unregisterSelfBridge: (() => void) | null = null
  const workspaceByChat = createChatWorkspaceIndex()
  const pendingAdmissions = pendingAdmissionsByRouter.get(options.router) ?? new Set<string>()
  pendingAdmissionsByRouter.set(options.router, pendingAdmissions)
  const setIntervalFn =
    options.setInterval ??
    ((handler: () => void, ms: number) => {
      const timer = setInterval(handler, ms)
      return { clear: () => clearInterval(timer) }
    })

  const rememberWorkspace = (workspace: string, chat: string): void => {
    workspaceByChat.remember(workspace, chat)
  }

  // Repo/owner-aware token resolver. A single GitHub App can span multiple
  // installations (one per owner); each consumer passes its repo/owner so the
  // right installation token is minted. Unlike the old single-token path, this
  // does NOT mutate process.env.GH_TOKEN. App credentials stay behind this
  // repo-scoped resolver instead of entering the ambient process environment.
  const authToken = (context?: GithubAuthContext) => auth.token(context)
  // The boot reconcile pass re-admits review work a restart killed, so a restart notice for an
  // interrupted review would wrongly tell the author it was dropped. Only a replay the router
  // newly accepted counts: a duplicate may be the very admission that was interrupted.
  let firstReconcilePending = true
  const reconcileReplayedPrs = new Set<string>()
  const recoveryCallbacks: RecoveryAdapterCallbacks = {
    ...createGithubRecoveryCallbacks(auth, fetchImpl, () => (selfId !== null ? `github:${selfId}` : undefined)),
    redelivery: (record, eventKinds) => {
      if (!eventKinds.every((kind) => REVIEW_TRIGGER_EVENT_KINDS.has(kind))) return 'not-redelivered'
      const prNumber = /^pr:(\d+)$/.exec(record.target.chat)?.[1]
      if (prNumber !== undefined && pendingReviewStore?.has(record.target.workspace, Number(prNumber)))
        return 'redelivered'
      // A fresh-review reconcile replay is runtime-synthesized: nobody asked, so a restart notice
      // would only announce system state. The next periodic pass after the cooldown retries it.
      // Held re-reviews (`pull_request:reconcile:rereview`) replay only on boot, so they keep the
      // normal notice path below.
      if (eventKinds.every((kind) => kind === 'pull_request:reconcile')) return 'redelivered'
      if (reconcileReplayedPrs.has(prReplayKey(record.target.workspace, record.target.chat))) return 'redelivered'
      return firstReconcilePending ? 'pending' : 'not-redelivered'
    },
  }
  const outbound = withOutboundAccount(
    createGithubOutboundCallback({
      token: authToken,
      authType: options.secrets.auth.type,
      logger,
      fetchImpl,
      accountIdentity: recoveryCallbacks.accountIdentity,
    }),
    () => recoveryCallbacks.cachedAccountIdentity?.(),
  )
  const ownReaction = createGithubOwnReactionCallbacks({
    token: authToken,
    getSelf: () => auth.getSelf(),
    authType: options.secrets.auth.type,
    fetchImpl,
  })
  const reaction = createGithubReactionCallback({
    token: authToken,
    authType: options.secrets.auth.type,
    fetchImpl,
  })
  const removeReaction = createGithubRemoveReactionCallback({
    token: authToken,
    authType: options.secrets.auth.type,
    fetchImpl,
  })
  const history = createGithubHistoryCallback({
    token: authToken,
    fetchImpl,
    workspaceForChat: workspaceByChat.resolve,
  })
  const membership = createGithubMembershipResolver({ token: authToken, fetchImpl })
  const reviewThreadResolver = createGithubReviewThreadResolver({
    token: authToken,
    selfLogin: () => selfLogin,
    fetchImpl,
  })
  const reviewStateResolver = createGithubReviewStateResolver({
    token: authToken,
    selfLogin: () => selfLogin,
    approve: () => options.configRef().review.approve,
    fetchImpl,
  })
  const reviewCheckPublisher = createGithubReviewCheckPublisher({
    token: authToken,
    authType: options.secrets.auth.type,
    enabled: () => options.configRef().review.check,
    checkName: () => reviewCheckName(selfLogin),
    logger,
    fetchImpl,
  })
  const reviewSubmitter = createGithubReviewSubmitter({
    token: authToken,
    allowApprove: () => options.configRef().review.approve,
    accountIdentity: recoveryCallbacks.accountIdentity,
    onReviewPosted: async (posted) => {
      if (pendingReviewStore !== null) {
        try {
          await completePendingReview(pendingReviewStore, { ...posted, submittedAt: Date.now() }, authToken, fetchImpl)
        } catch (error) {
          logger.warn(`[github] pending review completion persist failed: ${describeError(error)}`)
        }
      }
      void githubReviewChecks.reviewPosted(
        { repo: posted.repo, pullRequest: posted.prNumber, headSha: posted.headSha },
        posted.state,
        reviewCheckDetails(posted.reviewId, posted.comments),
      )
    },
    fetchImpl,
  })
  const channelNameResolver = createGithubChannelNameResolver({ token: authToken, fetchImpl })
  // GitHub addresses by `@login`, not the numeric id, so `username` carries
  // the login the model should type; the id is kept for completeness.
  const selfIdentityResolver: ChannelSelfIdentityResolver = () =>
    selfLogin !== null ? { id: selfId ?? selfLogin, username: selfLogin } : null
  const fetchAttachment = createGithubFetchAttachmentCallback()
  // No-op typing callback: GitHub has no typing indicator API.
  const typing = async (): Promise<void> => {}
  const dedup = createDeliveryDedup()
  const isBotInTeam = createTeamMembershipChecker({ token: authToken, fetchImpl })
  const isCurrentlyAssigned = async (workspace: string, prNumber: number): Promise<boolean> => {
    const token = await authToken({ repoSlug: workspace })
    const response = await fetchImpl(`${GITHUB_API_BASE}/repos/${workspace}/pulls/${prNumber}`, {
      headers: githubJsonHeaders(token),
    })
    if (!response.ok) throw new Error(`GitHub pending assignees ${response.status}`)
    const current = z
      .object({ state: z.enum(['open', 'closed']), assignees: z.array(z.object({ login: z.string() })) })
      .parse(await response.json())
    const logins = resolveBotMentionLogins(selfLogin, options.secrets.auth.type)
    return current.state === 'open' && current.assignees.some((assignee) => logins.includes(assignee.login))
  }
  const isCurrentlyRequested = async (workspace: string, prNumber: number): Promise<boolean> => {
    const token = await authToken({ repoSlug: workspace })
    const response = await fetchImpl(`${GITHUB_API_BASE}/repos/${workspace}/pulls/${prNumber}/requested_reviewers`, {
      headers: githubJsonHeaders(token),
    })
    if (!response.ok) throw new Error(`GitHub pending reviewers ${response.status}`)
    const current = z
      .object({
        users: z.array(z.object({ login: z.string() })),
        teams: z.array(z.object({ slug: z.string() })),
      })
      .parse(await response.json())
    const logins = resolveBotMentionLogins(selfLogin, options.secrets.auth.type)
    if (current.users.some((user) => logins.includes(user.login))) return true
    for (const team of current.teams) {
      if (
        selfLogin !== null &&
        (await isBotInTeam({ org: workspace.split('/')[0]!, slug: team.slug, login: selfLogin, requireCurrent: true }))
      )
        return true
    }
    return false
  }
  // Shared inbound entry. Both the live webhook handler and the startup
  // reconciliation pass route through this so a replayed PR takes the exact
  // same path a real delivery would.
  const routeInbound = async (
    message: InboundMessage,
    validateAdmission?: () => Promise<boolean>,
  ): Promise<RouteReceipt> => {
    rememberWorkspace(message.workspace, message.chat)
    const store = pendingReviewStore
    const pending = message.githubPendingReview
    const prNumber = /^pr:(\d+)$/.exec(message.chat)?.[1]
    const pendingEntry =
      pending !== undefined && prNumber !== undefined
        ? {
            repo: message.workspace,
            prNumber: Number(prNumber),
            ...pending,
            admittedAt: Date.now(),
            authorId: message.authorId,
            authorName: message.authorName,
            authorIsBot: message.authorIsBot,
            ...(message.eventKind === 'pull_request:assigned' ? { assignmentTriggered: true as const } : {}),
          }
        : undefined
    const route = (onAdmitted?: () => Promise<void>) =>
      options.router.route(
        {
          ...message,
          accountIdentity: message.accountIdentity ?? (selfId === null ? undefined : `github:${selfId}`),
          eventKind: message.eventKind ?? 'review-followup',
          revision: message.revision ?? 'original',
        },
        onAdmitted,
      )
    // Recovered validation may fail transiently: it must precede the router's
    // journal, and finish before the sweep records this delivery as recovered.
    const receipt =
      store !== null && pendingEntry !== undefined && validateAdmission !== undefined
        ? ((await store.admit(pendingEntry, validateAdmission, route)) ?? { kind: 'denied' as const })
        : await route(store !== null && pendingEntry !== undefined ? () => store.record(pendingEntry) : undefined)
    // Only newly accepted work runs in this process. The router also invokes the admission
    // callback for an open duplicate, such as a redelivered trigger from a process that died.
    if (receipt.kind === 'accepted' && pending !== undefined && prNumber !== undefined)
      pendingAdmissions.add(pendingAdmissionKey(message.workspace, Number(prNumber), pending))
    return receipt
  }
  const handlerOptions: GithubWebhookHandlerOptions = {
    webhookSecret,
    dedup,
    allowlist: () => options.configRef().eventAllowlist,
    selfId: () => selfId,
    selfLogin: () => selfLogin,
    authType: () => options.secrets.auth.type,
    allowApprove: () => options.configRef().review.approve,
    reviewOn: () => options.configRef().review.on,
    isBotInTeam,
    authToken,
    fetchImpl,
    logger,
    route: routeInbound,
    isCurrentlyAssigned,
    abortGithubPrTurn: options.router.abortGithubPrTurn,
    clearPendingReview: async (workspace, prNumber, reason) =>
      pendingReviewStore?.clear(
        workspace,
        prNumber,
        undefined,
        reason !== undefined ? () => isCurrentlyAssigned(workspace, prNumber) : undefined,
        reason === 'assignment-removed' ? () => isCurrentlyRequested(workspace, prNumber) : undefined,
      ),
    reviewSubmitted: async (review) => {
      if (pendingReviewStore !== null) await completePendingReview(pendingReviewStore, review, authToken, fetchImpl)
    },
    clearReconcileCooldown: async (workspace, prId) => {
      if (reconcileCooldownStore === null) return 'not-initialized'
      await reconcileCooldownStore.clear(workspace, prId)
      return 'cleared'
    },
  }
  const handler = createGithubWebhookHandler(handlerOptions)

  return {
    async start(): Promise<void> {
      if (started) return
      firstReconcilePending = true
      reconcileReplayedPrs.clear()
      const self = await auth.getSelf()
      selfId = String(self.id)
      selfLogin = self.login
      // Ready before binding HTTP: the first live webhook can create pending work.
      const loadedPendingReviewStore = await loadPendingReviewStore(options.agentDir, logger)
      pendingReviewStore = loadedPendingReviewStore
      // Keep suppression through the boot even when API verification clears an
      // entry as already completed or closed: there is no lost work to announce.
      for (const pending of await loadedPendingReviewStore.list())
        reconcileReplayedPrs.add(prReplayKey(pending.repo, `pr:${pending.prNumber}`))
      stopObservingDismissals = observeVerifiedDismissals(async (dismissal) => {
        if (dismissal.commitSha === undefined || dismissal.startedAt === undefined) return
        const pending = (await loadedPendingReviewStore.list()).find(
          (entry) =>
            canonicalGithubRepo(entry.repo) === canonicalGithubRepo(dismissal.workspace) &&
            entry.prNumber === dismissal.prNumber,
        )
        if (
          pending?.kind !== 'rereview' ||
          pending.headSha !== dismissal.commitSha ||
          pending.admittedAt > dismissal.startedAt
        )
          return
        await loadedPendingReviewStore.clear(pending.repo, pending.prNumber, pending)
      })
      // Register all callbacks before binding the HTTP listener so the router
      // is fully wired before any webhook can arrive.
      options.router.registerOutbound('github', outbound)
      options.router.registerRecoveryAdapter('github', recoveryCallbacks)
      options.router.registerReaction('github', reaction)
      options.router.registerRemoveReaction('github', removeReaction)
      options.router.registerPrepareOwnReaction('github', ownReaction.prepare)
      options.router.registerRemoveOwnReaction('github', ownReaction.remove)
      options.router.registerTyping('github', typing)
      options.router.registerHistory('github', history)
      options.router.registerMembership('github', membership)
      options.router.registerChannelNameResolver('github', channelNameResolver)
      options.router.registerSelfIdentity('github', selfIdentityResolver)
      options.router.registerReviewThreadResolver('github', reviewThreadResolver)
      options.router.registerReviewStateResolver('github', reviewStateResolver)
      options.router.registerReviewSubmitter('github', reviewSubmitter)
      options.router.registerFetchAttachment('github', fetchAttachment)
      try {
        server = (options.httpListenImpl ?? listenWithBun)(options.configRef().webhookPort, handler)
      } catch (err) {
        stopObservingDismissals?.()
        stopObservingDismissals = null
        // Listener failed — roll back all registrations so stop() is a no-op
        // and the manager can report the failure cleanly.
        options.router.unregisterOutbound('github', outbound)
        options.router.unregisterRecoveryAdapter('github', recoveryCallbacks)
        options.router.unregisterReaction('github', reaction)
        options.router.unregisterRemoveReaction('github', removeReaction)
        options.router.unregisterPrepareOwnReaction('github', ownReaction.prepare)
        options.router.unregisterRemoveOwnReaction('github', ownReaction.remove)
        options.router.unregisterTyping('github', typing)
        options.router.unregisterHistory('github', history)
        options.router.unregisterMembership('github', membership)
        options.router.unregisterChannelNameResolver('github', channelNameResolver)
        options.router.unregisterSelfIdentity('github', selfIdentityResolver)
        options.router.unregisterReviewThreadResolver('github', reviewThreadResolver)
        options.router.unregisterReviewStateResolver('github', reviewStateResolver)
        options.router.unregisterReviewSubmitter('github', reviewSubmitter)
        options.router.unregisterFetchAttachment('github', fetchAttachment)
        await auth.dispose()
        if (options.secrets.auth.type === 'pat') delete process.env.GH_TOKEN
        selfId = null
        selfLogin = null
        throw err
      }
      started = true
      // PAT mode retains its process-wide token behavior. App credentials never
      // enter process.env; App consumers mint through the repo-scoped bridge.
      if (options.secrets.auth.type === 'pat') {
        const seedGhToken = async (): Promise<void> => {
          const token = await auth.token()
          if (started) process.env.GH_TOKEN = token
        }
        // The channel PAT is the agent's own GitHub identity, so lend it to a git push
        // for a configured repo instead of making the operator duplicate it in `.env`.
        // repos[] is enforced here because this adapter owns it; the broker adds the
        // role gate, so sandboxed roles still never receive the long-lived PAT.
        if (options.githubTokenBridge !== undefined) {
          unregisterTokenBridge = options.githubTokenBridge.registerPatResolver(async (repoSlug) => {
            const allowed = new Set((options.configRef().repos ?? []).map(canonicalGithubRepo))
            if (!allowed.has(canonicalGithubRepo(repoSlug))) {
              throw new Error(
                `repo \`${repoSlug}\` is not in this agent's configured \`channels.github.repos[]\`; ` +
                  'refusing to lend the GitHub channel PAT for it. Add it to `repos[]` if the agent is meant to push there.',
              )
            }
            return { token: await auth.token() }
          })
        }
        // Keep the scope resolver registered for the entire time the channel
        // PAT is exposed in GH_TOKEN, including across async start/stop.
        await seedGhToken()
        const tokenRefreshIntervalMs = options.tokenRefreshIntervalMs ?? DEFAULT_TOKEN_REFRESH_INTERVAL_MS
        if (tokenRefreshIntervalMs > 0) {
          const refresh = () => {
            seedGhToken().catch((err) => {
              logger.error(`[github] periodic token refresh failed: ${describeError(err)}`)
            })
          }
          tokenRefreshTimer = setIntervalFn(refresh, tokenRefreshIntervalMs)
        }
      }
      if (options.secrets.auth.type === 'app' && options.githubTokenBridge !== undefined) {
        // Gate ad-hoc `gh` minting on the configured repos[]. The slug arrives
        // from an attacker-controllable -R/--repo flag (untrusted PR/issue
        // content can prompt-inject it); without this an injected `-R any/repo`
        // would mint an installation-wide token for any repo the App is installed
        // on — a cross-tenant leak under a multi-owner App. Enforced here, not in
        // the parser, because this adapter is the authority that owns repos[].
        unregisterTokenBridge = options.githubTokenBridge.registerResolver(
          async (repoSlug) => {
            const capturedSelfId = selfId
            if (capturedSelfId === null) throw new Error('GitHub authenticated account is unavailable')
            const allowed = new Set((options.configRef().repos ?? []).map(canonicalGithubRepo))
            if (!allowed.has(canonicalGithubRepo(repoSlug))) {
              throw new Error(
                `repo \`${repoSlug}\` is not in this agent's configured \`channels.github.repos[]\`; ` +
                  'refusing to mint a GitHub App token for it. Target a configured repo, ' +
                  'or add it to `repos[]` if the agent is meant to operate there.',
              )
            }
            const token = await auth.token({ repoSlug })
            return { token, accountIdentity: `github:${capturedSelfId}` }
          },
          () => selfLogin,
        )
      }
      unregisterSelfBridge = options.githubTokenBridge?.registerSelf(self) ?? null
      logger.info(`[github] webhook listening on port ${options.configRef().webhookPort} as @${self.login}`)
      // Attach before any webhook can start a review, and close checks a
      // previous process left in progress.
      await githubReviewChecks.attach({
        publisher: reviewCheckPublisher,
        store: createReviewCheckLeaseStore(options.agentDir),
        logger,
      })
      // Best-effort: App-only preflight that compares the installation's granted
      // permissions against the configured eventAllowlist and warns about gaps.
      // Catches the most common misconfiguration (App installed with the default
      // metadata-only permission set) before any event fires a 403.
      await runAppPermissionPreflight(
        logger,
        auth,
        options.configRef().eventAllowlist,
        options.configRef().repos ?? [],
        options.configRef().review.check,
      )
      // Repository webhook registration is best-effort: failures are logged
      // per-repo, the adapter stays up. A misconfigured PAT or App that
      // can't manage hooks must not prevent the adapter from accepting
      // events for repos whose hooks are already registered.
      const cfg = options.configRef()
      const repos = cfg.repos ?? []
      const tunnelUrl = options.tunnelUrl?.() ?? null
      if (cfg.webhookUrl !== undefined && tunnelUrl !== null) {
        logger.warn('[github] webhookUrl configured; ignoring tunnel URL for webhook registration')
      }
      const rawUrl = cfg.webhookUrl ?? tunnelUrl
      const managedPath = buildManagedPath(
        resolveAgentId({ containerName: process.env.TYPECLAW_CONTAINER_NAME, agentDir: options.agentDir }),
      )
      const effectiveUrl = rawUrl === null ? null : applyManagedPath(rawUrl, managedPath)
      if (effectiveUrl === null) {
        logSkippedRegistration(logger, {
          tunnelConfigured: options.tunnelConfiguredForChannel?.() ?? false,
          reposCount: repos.length,
        })
      } else if (repos.length > 0) {
        const legacyProviderHostSuffix = detectLegacyProviderHostSuffix(effectiveUrl)
        logger.info(
          `[github] registering webhook for ${repos.length} repo(s) [${repos.join(', ')}] -> ${effectiveUrl} (events: ${cfg.eventAllowlist.join(', ')})`,
        )
        if (webhookRegistrationDelayMs > 0) {
          logger.info(
            `[github] waiting ${webhookRegistrationDelayMs}ms before registering webhook so the Cloudflare edge can warm up`,
          )
          await sleep(webhookRegistrationDelayMs)
        }
        const registration = await registerGithubWebhooks({
          token: (repoSlug: string) => auth.token({ repoSlug }),
          webhookUrl: effectiveUrl,
          webhookSecret,
          repos,
          events: cfg.eventAllowlist,
          managedPath,
          ...(legacyProviderHostSuffix !== undefined ? { legacyProviderHostSuffix } : {}),
          fetchImpl,
        })
        managedHooks = registration.repos.flatMap((r) =>
          r.action === 'created' || r.action === 'updated' ? [{ repo: r.repo, hookId: r.hookId }] : [],
        )
        logRegistrationOutcome(logger, registration, options.secrets.auth.type)
      }
      // Catch up on PRs whose opened/ready_for_review/review_requested delivery
      // was missed (tunnel-URL churn, dropped delivery, downtime). Best-effort
      // so a failure here never blocks the adapter from coming up; the helper
      // swallows per-repo errors internally. `off` short-circuits inside. A
      // durable per-PR cooldown store bounds replay to at most once per window,
      // so the many restarts a churning tunnel causes don't re-review the same
      // PRs; the periodic tick below retries genuinely-missed PRs after the
      // cooldown without needing a restart.
      const loadedReconcileCooldownStore =
        repos.length > 0 ? await loadReconcileCooldownStore(options.agentDir, logger) : null
      reconcileCooldownStore = loadedReconcileCooldownStore
      const bootAt = Date.now()
      // First boot has no marker: only PRs opened from now on qualify, never the backlog.
      const createdSince =
        loadedReconcileCooldownStore !== null ? ((await readGithubLastAlive(options.agentDir)) ?? bootAt) : bootAt
      const markAlive = (): Promise<void> =>
        writeGithubLastAlive(options.agentDir, Date.now()).catch((err: unknown) => {
          logger.warn(`[github] last-alive marker write failed: ${describeError(err)}`)
        })
      if (loadedReconcileCooldownStore !== null) await markAlive()
      // Resolve review.on per call, not from the captured startup cfg: review.on
      // is live-reloadable, so a periodic tick must honor a change to `off`
      // (reconcileOpenPrs short-circuits on `off`) instead of scanning forever.
      const reconcileGeneration = lifecycleGeneration
      const replayId = randomUUID()
      const routeReconcileReplay = async (message: InboundMessage): Promise<RouteReceipt> => {
        const receipt = await routeInbound(message)
        if (receipt.kind === 'accepted' && reconcileGeneration === lifecycleGeneration)
          reconcileReplayedPrs.add(prReplayKey(message.workspace, message.chat))
        return receipt
      }
      const runReconcile = (store: ReconcileCooldownStore, includeHeldReviews: boolean): Promise<unknown> =>
        reconcileOpenPrs({
          includeHeldReviews,
          repos,
          reviewOn: options.configRef().review.on,
          selfLogin,
          authType: options.secrets.auth.type,
          token: authToken,
          route: routeReconcileReplay,
          logger,
          isBotInTeam,
          fetchImpl,
          cooldownStore: store,
          pendingStore: loadedPendingReviewStore,
          createdSince,
          isCancelled: () => reconcileGeneration !== lifecycleGeneration,
        }).catch((err: unknown) => {
          logger.warn(`[github] reconcile pass failed: ${describeError(err)}`)
        })
      if (loadedReconcileCooldownStore === null) firstReconcilePending = false
      if (loadedReconcileCooldownStore !== null) {
        // Detached on purpose: the pass awaits each replay's router receipt, and
        // routing can depend on boot progress that itself waits for this start()
        // to resolve. Awaiting it here stalled boot before tunnels started, so
        // webhooks never registered and no PR was reviewed.
        // Only the boot pass re-checks held CHANGES_REQUESTED reviews: a restart
        // is what kills an in-flight push follow-up, and a periodic tick could
        // race a live one.
        void replayPendingReviews({
          repos,
          reviewOn: options.configRef().review.on,
          selfLogin,
          authType: options.secrets.auth.type,
          token: authToken,
          route: routeReconcileReplay,
          logger,
          fetchImpl,
          pendingStore: loadedPendingReviewStore,
          replayId,
          admittedThisProcess: (entry) => pendingAdmissions.has(pendingAdmissionKey(entry.repo, entry.prNumber, entry)),
          isCancelled: () => reconcileGeneration !== lifecycleGeneration,
        })
          .catch((error: unknown) => {
            logger.warn(`[github] pending review replay failed: ${describeError(error)}`)
          })
          .then(() => runReconcile(loadedReconcileCooldownStore, true))
          .finally(() => {
            if (reconcileGeneration === lifecycleGeneration) firstReconcilePending = false
          })
        const reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS
        if (reconcileIntervalMs > 0) {
          reconcileTimer = setIntervalFn(() => {
            void markAlive()
            void runReconcile(loadedReconcileCooldownStore, false)
          }, reconcileIntervalMs)
        }
      }
      // Periodically recover inbound deliveries that failed at the tunnel and
      // were never redelivered (the cloudflare-quick 502 loss). Registered only
      // when we manage hooks to query, and driven by the same injectable timer
      // as the token refresh. The first sweep fires after one interval — NOT
      // inside start() — so start() stays free of surprise API traffic; the
      // reconcile pass above already covers the review-needed case immediately.
      const deliveryRecoveryIntervalMs = options.deliveryRecoveryIntervalMs ?? DEFAULT_DELIVERY_RECOVERY_INTERVAL_MS
      if (managedHooks.length > 0 && deliveryRecoveryIntervalMs > 0) {
        // Created once and captured by `sweep`, so recovery idempotency persists
        // across ticks even when the shared live dedup evicts the guid.
        const recoveredLog = createRecoveredGuidLog(DELIVERY_RECOVERY_LOOKBACK_MS)
        const sweep = () => {
          recoverFailedGithubDeliveries({
            hooks: managedHooks,
            token: (repoSlug: string) => auth.token({ repoSlug }),
            process: (input) => processVerifiedGithubDelivery(handlerOptions, input),
            alreadySeen: (guid: string) => dedup.has(guid),
            recoveredLog,
            lookbackMs: DELIVERY_RECOVERY_LOOKBACK_MS,
            maxPerSweep: MAX_RECOVERED_PER_SWEEP,
            logger,
            fetchImpl,
          }).catch((err: unknown) => {
            logger.warn(`[github] delivery recovery sweep failed: ${describeError(err)}`)
          })
        }
        deliveryRecoveryTimer = setIntervalFn(sweep, deliveryRecoveryIntervalMs)
      }
    },
    async stop(): Promise<void> {
      if (!started) return
      started = false
      lifecycleGeneration += 1
      stopObservingDismissals?.()
      stopObservingDismissals = null
      // Stop the recovery sweep first: its async work outlives the synchronous
      // unregister calls below, and a tick landing mid-teardown would query a
      // hook we're about to deregister and could route during shutdown.
      if (deliveryRecoveryTimer !== null) {
        deliveryRecoveryTimer.clear()
        deliveryRecoveryTimer = null
      }
      if (reconcileTimer !== null) {
        reconcileTimer.clear()
        reconcileTimer = null
      }
      if (reconcileCooldownStore !== null)
        await writeGithubLastAlive(options.agentDir, Date.now()).catch((err: unknown) => {
          logger.warn(`[github] last-alive marker write failed: ${describeError(err)}`)
        })
      githubReviewChecks.detach(reviewCheckPublisher)
      options.router.unregisterOutbound('github', outbound)
      options.router.unregisterReaction('github', reaction)
      options.router.unregisterRemoveReaction('github', removeReaction)
      options.router.unregisterPrepareOwnReaction('github', ownReaction.prepare)
      options.router.unregisterRemoveOwnReaction('github', ownReaction.remove)
      options.router.unregisterTyping('github', typing)
      options.router.unregisterHistory('github', history)
      options.router.unregisterRecoveryAdapter('github', recoveryCallbacks)
      options.router.unregisterMembership('github', membership)
      options.router.unregisterChannelNameResolver('github', channelNameResolver)
      options.router.unregisterSelfIdentity('github', selfIdentityResolver)
      options.router.unregisterReviewThreadResolver('github', reviewThreadResolver)
      options.router.unregisterReviewStateResolver('github', reviewStateResolver)
      options.router.unregisterReviewSubmitter('github', reviewSubmitter)
      options.router.unregisterFetchAttachment('github', fetchAttachment)
      await server?.stop()
      // Detach hooks AFTER closing the listener so any in-flight deliveries
      // from GitHub no longer hit a live receiver while we're tearing down.
      // The token call uses the still-live `auth` strategy; dispose() runs
      // last to clear the cached App-installation token.
      if (managedHooks.length > 0) {
        const deregistration = await deregisterGithubWebhooks({
          token: (repoSlug: string) => auth.token({ repoSlug }),
          hooks: managedHooks,
          fetchImpl,
        })
        logDeregistrationOutcome(logger, deregistration)
        managedHooks = []
      }
      if (tokenRefreshTimer !== null) {
        tokenRefreshTimer.clear()
        tokenRefreshTimer = null
      }
      if (options.secrets.auth.type === 'pat') delete process.env.GH_TOKEN
      if (unregisterTokenBridge !== null) {
        unregisterTokenBridge()
        unregisterTokenBridge = null
      }
      unregisterSelfBridge?.()
      unregisterSelfBridge = null
      await auth.dispose()
      server = null
      selfId = null
      selfLogin = null
      reconcileCooldownStore = null
      pendingReviewStore = null
    },
    isConnected(): boolean {
      return started && selfLogin !== null
    },
  }
}

function listenWithBun(port: number, handler: (req: Request) => Promise<Response>): { stop: () => Promise<void> } {
  const server = Bun.serve({ port, fetch: handler })
  return { stop: async () => server.stop() }
}

function logSkippedRegistration(
  logger: GithubAdapterLogger,
  context: { tunnelConfigured: boolean; reposCount: number },
): void {
  if (context.reposCount === 0) {
    logger.info('[github] no repos[] configured; webhook registration skipped')
    return
  }
  if (context.tunnelConfigured) {
    logger.warn(
      '[github] webhook registration SKIPPED: a tunnel is configured for this channel but produced no URL yet. ' +
        "Check `typeclaw tunnel status` for the tunnel's health (cloudflared binary missing, " +
        'auth failure, network issue). Webhook delivery will not work until the tunnel produces a public URL.',
    )
    return
  }
  logger.warn(
    '[github] webhook registration SKIPPED: no `channels.github.webhookUrl` set and no `tunnels[]` entry ' +
      'binds a public URL to this channel. Add an entry to `tunnels[]` (e.g. `provider: "cloudflare-quick"`) ' +
      'or set `channels.github.webhookUrl` to a public URL to enable webhook delivery.',
  )
}

// Known tunnel-provider host suffixes whose hostnames rotate per container.
// A pre-marker hook on one of these is unambiguously a typeclaw orphan from
// this agent's prior runs (cloudflare-quick is per-container, the host
// changes every restart, so a stale unmarked *.trycloudflare.com hook
// pointing at a now-dead host cannot belong to any live service).
// Extending: add the host suffix here AND verify that hooks on the new
// provider always look unmarked (no operator-supplied path) before the
// marker was introduced.
const LEGACY_TUNNEL_PROVIDER_HOSTS: readonly string[] = ['.trycloudflare.com']

function detectLegacyProviderHostSuffix(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  for (const suffix of LEGACY_TUNNEL_PROVIDER_HOSTS) {
    if (parsed.host.endsWith(suffix)) return suffix
  }
  return undefined
}

function logRegistrationOutcome(
  logger: GithubAdapterLogger,
  result: WebhookRegistrationResult,
  authType: 'pat' | 'app',
): void {
  const permissionFailures: Array<{ repo: string; status: number }> = []
  for (const r of result.repos) {
    if (r.action === 'created') logger.info(`[github] registered webhook ${r.hookId} on ${r.repo}`)
    else if (r.action === 'updated') {
      const tail = r.stalePruned > 0 ? ` (pruned ${r.stalePruned} stale)` : ''
      logger.info(`[github] updated webhook ${r.hookId} on ${r.repo}${tail}`)
    } else {
      logger.warn(`[github] webhook register failed for ${r.repo}: ${r.error}`)
      const status = parseListHooksPermissionStatus(r.error)
      if (status !== null) permissionFailures.push({ repo: r.repo, status })
    }
  }
  // One guidance block per start() (not per repo) so a 10-repo permission
  // failure doesn't paste the same paragraph 10 times. The names below MUST
  // match the current github.com UI labels — see comment in
  // buildPermissionGuidance.
  if (permissionFailures.length > 0) {
    logger.warn(buildPermissionGuidance(authType, permissionFailures))
  }
}

async function runAppPermissionPreflight(
  logger: GithubAdapterLogger,
  auth: ReturnType<typeof buildAuthStrategy>,
  eventAllowlist: readonly string[],
  repos: readonly string[],
  reviewCheck: boolean,
): Promise<void> {
  if (auth.getInstallationGrants === undefined) return
  const getGrants = (context: GithubAuthContext | undefined) => auth.getInstallationGrants?.(context)
  // One grants check per distinct owner: installations are owner-scoped, so
  // repos sharing an owner share an installation. The first repo per owner is
  // the resolution key. With no repos, fall back to a single context-free check.
  const reposByOwner = new Map<string, string>()
  for (const repo of repos) {
    const owner = repo.split('/')[0]
    if (owner !== undefined && owner !== '' && !reposByOwner.has(owner)) reposByOwner.set(owner, repo)
  }
  const contexts: Array<{ label: string; context: { repoSlug: string } | undefined }> =
    reposByOwner.size === 0
      ? [{ label: 'app', context: undefined }]
      : [...reposByOwner.values()].map((repo) => ({ label: repo, context: { repoSlug: repo } }))
  for (const { label, context } of contexts) {
    let grants
    try {
      grants = await getGrants(context)
    } catch (err) {
      logger.warn(`[github] permission preflight skipped for ${label}: ${describeError(err)}`)
      continue
    }
    if (grants === undefined) continue
    const gaps = findPermissionGaps(eventAllowlist, grants.permissions)
    if (gaps.length > 0) logger.warn(buildAppPermissionPreflightGuidance(gaps))
    const checks = grants.permissions.checks
    if (reviewCheck && checks !== 'write' && checks !== 'admin') {
      logger.warn(
        `[github] review check will be skipped for ${label}: the GitHub App lacks "Checks: Read and write". ` +
          'Grant it in the App settings to show reviews as a PR check, or set channels.github.review.check to false.',
      )
    }
  }
}

function logDeregistrationOutcome(
  logger: GithubAdapterLogger,
  result: Awaited<ReturnType<typeof deregisterGithubWebhooks>>,
): void {
  for (const h of result.hooks) {
    if (h.action === 'deleted') logger.info(`[github] detached webhook ${h.hookId} from ${h.repo}`)
    else if (h.action === 'missing') logger.info(`[github] webhook ${h.hookId} on ${h.repo} already gone`)
    else logger.warn(`[github] webhook detach failed for ${h.repo}#${h.hookId}: ${h.error ?? 'unknown error'}`)
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const REVIEW_TRIGGER_EVENT_KINDS: ReadonlySet<string> = new Set([
  'pull_request:opened',
  'pull_request:ready_for_review',
  'pull_request:review_requested',
  'pull_request:assigned',
  'pull_request:synchronize:review-followup',
  'pull_request:reconcile',
  'pull_request:reconcile:rereview',
])

function prReplayKey(workspace: string, chat: string): string {
  return `${canonicalGithubRepo(workspace)}#${chat}`
}
