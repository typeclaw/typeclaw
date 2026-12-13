import { resolve as resolvePath } from 'node:path'

import { splitBashCwdPrefix } from '@/agent/bash-cwd'
import {
  TYPECLAW_INTERNAL_BASH_ENV,
  TYPECLAW_INTERNAL_BASH_PREPARE,
  TYPECLAW_INTERNAL_BASH_WITHHOLD_ENV,
} from '@/agent/plugin-tools'
import type { SessionOrigin } from '@/agent/session-origin'
import { recordVerifiedDismissal } from '@/channels/github-review-turn-ledger'
import {
  configureReviewVerdictCoordinator,
  createSharedReviewVerdictGuard,
  guardGithubReviewRoundDismissal,
  releaseGithubReviewRoundDismissal,
} from '@/channels/github-review-verdict-coordinator'
import type { GithubTokenCredential } from '@/channels/github-token-bridge'
import { hasEnvKey } from '@/init/env-file'
import { definePlugin, type ToolBeforeEvent } from '@/plugin'

import { createGithubEffectiveApprovalResolver, createGithubHeadShaResolver } from './effective-approval'
import {
  analyzeGhCommand,
  canInjectPatIntoPassThroughGh,
  effectiveGhTokensForAuthenticatedUserEndpoint,
  effectiveGhTokensForCommand,
  hasGhInvocation,
  usesGhApiGraphqlEndpoint,
} from './gh-command'
import { detectReviewDismissal } from './gh-review-detect'
import { ensureGitAskPassHelper, resolveSandboxGitAskPassPath } from './git-askpass'
import {
  appendGitAuthDiagnostic,
  appendUnbrokeredGhHint,
  appendUnbrokeredGitHint,
  createGitAuthLoginResolver,
  type GitAuthCredential,
} from './git-auth-diagnostic'
import { analyzeGitCommand, createSessionTmpGitResolvers, resolveGhDefaultRepoFromCwd } from './git-command'
import { buildGitCredentialEnv, type GitRepoCredential } from './git-credential-env'
import { matchesGrantedPush, takeGrantedPush } from './granted-push'
import { checkGraphqlAuthNudge } from './graphql-auth-nudge'
import {
  canUseProcessGithubPat,
  declaredGithubEnvToken,
  effectiveGithubEnvToken,
  inheritedGithubEnvToken,
} from './pat-policy'
import { verifyReviewTokenAccount } from './review-account'
import {
  capturedReviewAccountIdentity,
  commitReviewIfSucceeded,
  discardReviewCommand,
  dismissalMutationSucceeded,
  noteReviewCommand,
  type NoteReviewResult,
} from './review-recorder'
import { classifyGhToken, shouldMintAppToken } from './token-class'

const REPO_LIST_RE = /\bgh\s+repo\s+list\b/
const GH_API_RE = /\bgh\s+api\b/
const GH_REPO_VIEW_RE = /\bgh\s+repo\s+view\b/

// `gh api` rejects `-R`, and `gh repo view` takes a positional slug — so the
// blanket "-R owner/repo" advice is unrunnable for exactly the commands an agent
// reaches for when exploring an unfamiliar repo. A denial that suggests a command
// which cannot parse burns a turn and teaches the agent the repo is unreachable.
function ghRewriteExample(command: string, slug: string): string {
  if (GH_API_RE.test(command)) return `\`gh api /repos/${slug}/...\``
  if (GH_REPO_VIEW_RE.test(command)) return `\`gh repo view ${slug}\``
  return `\`gh <cmd> -R ${slug}\``
}

// The shapes an agent reaches for when it wants to READ SOURCE. None is brokerable:
// `repo clone` is absent from SAFE_GH_OPERATIONS, and archive/search endpoints can
// write or exfiltrate. Brokered `git clone` IS supported for any allowlisted repo, so
// name it — otherwise the agent concludes the source is unreachable and says so.
const SOURCE_READ_RE = /\bgh\s+repo\s+clone\b|\bgh\s+search\s+code\b|\/(?:tarball|zipball|contents)\b/

function sourceReadRecovery(command: string, slug: string): string {
  if (!SOURCE_READ_RE.test(command)) return ''
  return (
    ` To read this repository's source, clone it as its own standalone command:` +
    ` \`git clone --depth 1 https://github.com/${slug}.git <dir>\` — TypeClaw brokers that clone for any` +
    ' repo in `channels.github.repos[]`. Inspect the working copy with a separate command afterwards.'
  )
}

export default definePlugin({
  plugin: async (ctx) => {
    const resolveTokenForRepo = ctx.github.resolveTokenForRepo
    const hasAppTokenResolver = ctx.github.hasAppTokenResolver
    const trustedGitTransportEnv: NodeJS.ProcessEnv = { ...process.env }
    const reviewCredentials = new Map<string, GithubTokenCredential>()
    // tool.after only sees the bash output, so the graphql nudge needs the command
    // that ran; keyed by callId like gitAuthDiagnostics.
    const passThroughGraphqlCommands = new Map<string, string>()
    const resolveGitAuthLogin = createGitAuthLoginResolver()
    const gitAuthDiagnostics = new Map<
      string,
      {
        credentials: GitAuthCredential[]
        ghCredential?: GitAuthCredential
        push: boolean
      }
    >()
    // Git commands the broker passed through without a credential, so a GitHub login
    // failure can name the cause instead of looking like missing access. A call the
    // tool wrapper rejects after tool.before never reaches tool.after, so the map is
    // capped and drops its oldest entries. The value records whether the command
    // reads several repos, which no single repo token can fund.
    const unbrokeredGitCalls = new Map<string, { multiRepo: boolean; command: string }>()
    // The gh counterpart: under App auth a passed-through gh has no token, and gh's
    // "gh auth login" / "not logged in" output reads as missing GitHub access.
    const unbrokeredGhCalls = new Set<string>()
    const UNBROKERED_GIT_CALLS_CAP = 256

    // Every model-driven bash masks the canonical credential files. A role may
    // still USE a PAT through this runtime-owned overlay, which injects one
    // value without exposing .env/secrets.json to the model. Gate that on the
    // existing credential capability rather than sandbox presence: privileged
    // roles are sandboxed for file masking too.
    const canUsePat = (origin: SessionOrigin | undefined): boolean => canUseProcessGithubPat(ctx.permissions, origin)

    const effectiveProcessToken = () => effectiveGithubEnvToken()

    const processPatOverlay = (): Record<string, string> | undefined => {
      const token = effectiveProcessToken()
      if (token === undefined) return undefined
      const tokenClass = classifyGhToken(token.value)
      return tokenClass === 'cross-owner' || tokenClass === 'fine-grained-pat'
        ? { [token.envName]: token.value }
        : undefined
    }

    // The token `gh` will actually resolve INSIDE the low-trust sandbox. Only
    // `.env`-declared names survive `--clearenv` (`hasEnvKey` reads the same
    // `readEnvFile(agentDir)` parse the sandbox's `resolveExposableEnvNames` uses,
    // so this is congruent with what the sandbox inherits), and gh's precedence is
    // GH_TOKEN > GITHUB_TOKEN. So a process-only GH_TOKEN does NOT mask an
    // inheritable, operator-declared GITHUB_TOKEN: the process-only name is cleared,
    // leaving the declared alias as the one gh sees. Returns the surviving PAT/App
    // token (value snapshotted from process.env, which holds the declared value),
    // or undefined when the operator declared no usable GitHub token in `.env`.
    const sandboxInheritedGhToken = () => inheritedGithubEnvToken(ctx.agentDir)

    // Stricter than sandboxInheritedGhToken(), and deliberately not merged with it.
    // `gh` only needs to know WHICH token the sandbox will hand it, so the live
    // value is the right answer there. Brokering to git asserts something stronger
    // — that the operator deliberately exposed THIS value — and a declared NAME
    // does not authenticate a live VALUE: PAT-mode channel auth overwrites
    // process.env.GH_TOKEN at runtime (channels/adapters/github/index.ts), so a
    // declared name can carry a credential the operator never wrote to `.env`.
    // Compare against the same literal `readEnvFile` parse Docker's --env-file
    // injects, and fail closed on any mismatch.
    const declaredGitCredentialState = ():
      | { kind: 'absent' }
      | { kind: 'invalid' }
      | { kind: 'pat'; envName: 'GH_TOKEN' | 'GITHUB_TOKEN'; value: string } => {
      const inherited = declaredGithubEnvToken(ctx.agentDir)
      if (inherited === undefined) {
        return hasEnvKey(ctx.agentDir, 'GH_TOKEN') || hasEnvKey(ctx.agentDir, 'GITHUB_TOKEN')
          ? { kind: 'invalid' }
          : { kind: 'absent' }
      }
      const tokenClass = classifyGhToken(inherited.value)
      return tokenClass === 'cross-owner' || tokenClass === 'fine-grained-pat'
        ? { kind: 'pat', ...inherited }
        : { kind: 'invalid' }
    }

    // A process-only PAT (runtime/App-seeded process.env, NOT declared in `.env`)
    // is stripped by --clearenv for this role, and a PAT is not re-mintable per
    // repo, so there is no token to inject. Tell the AGENT (model-visible block)
    // instead of letting git/gh fail ambiguously — the silent variant of this is
    // exactly what caused a multi-day debugging hunt. This does NOT fire for a PAT
    // the operator declared in `.env`: that one is inherited into the sandbox and
    // handled by the allow-path above.
    const sandboxedPatWithheldReason =
      'A classic/fine-grained GitHub PAT is present in the runtime environment but was NOT declared ' +
      'in `.env`, and this command runs in a sandboxed (low-trust) role whose environment is cleared ' +
      'before bash — so the PAT is withheld here and is NOT available to git/gh. This is a deliberate ' +
      'guard, not missing auth: a broad, long-lived runtime PAT must not be reachable from a low-trust ' +
      'sandbox. Configure GitHub App auth (channels.github) for per-repo, short-lived tokens that work ' +
      'for sandboxed roles, or declare the PAT in `.env` to deliberately expose it to model bash.'

    // Deliberately claims only what this process can prove: a resolver is absent.
    // It cannot tell PAT-configured from App-configured-but-adapter-down, so it
    // names both remedies instead of guessing one. The closing lines exist because
    // a mute refusal here is indistinguishable from broken auth, so the caller
    // retries credential-management commands that are themselves blocked.
    const grantedPushMismatchReason =
      'This push was allowed for one configured channels.github.repos destination, but the credential broker resolved a different one (the remote may have changed). Re-run the push; if it repeats, check the remote with `git remote -v`.'
    const missingAppAuthForPushReason =
      'Pushing to github.com needs an eligible credential and validated destination, and TypeClaw has nothing it can give this git command. ' +
      'Operator remedy: declare `GH_TOKEN` in the agent `.env` and restart, configure GitHub App auth under ' +
      '`channels.github` for per-repo short-lived tokens, or (PAT channel auth) list the repo in ' +
      '`channels.github.repos[]` so its PAT can fund the push. ' +
      'The host `gh` login never funds a push, even when ' +
      '`githubCli.importHostAuth` is enabled. ' +
      'If App auth is already configured, the adapter failed to start — check ' +
      '`typeclaw logs`. Do not retry with ' +
      '`gh auth setup-git`, a credential helper, or a tokenized remote URL: those are blocked and the ' +
      'credential files are masked in this sandbox.'
    let warnedSandboxedPatWithheld = false
    const warnSandboxedPatWithheldOnce = (): void => {
      if (warnedSandboxedPatWithheld) return
      warnedSandboxedPatWithheld = true
      ctx.logger.warn(
        'GH_TOKEN (classic/fine-grained PAT) withheld from a sandboxed role: the env is cleared for ' +
          'low-trust bash, so git/gh have no credential. Configure GitHub App auth (channels.github) ' +
          'for per-repo tokens that work in sandboxed roles.',
      )
    }
    // `/user` resolves the caller's USER identity. An App installation token is not
    // a user, so GitHub rejects it on a token-class basis (403, or no-token error in
    // the sandbox) no matter how valid the token is. We block-and-guide so the agent
    // does not misread this as "I have no auth" — it does, for repo-scoped calls.
    const appUserEndpointReason =
      '`gh api /user` (and `/user/...`) resolves the calling USER. This agent authenticates ' +
      'as a GitHub App with a per-repo installation token, which is not a user identity — so ' +
      '`/user` cannot work here, and this failure is NOT a sign that auth is missing (repo-' +
      'scoped calls still work). It is not a valid auth/login check. For repo data use ' +
      '`gh <cmd> -R owner/repo` or `gh api /repos/owner/repo/...`; for the actor, read the ' +
      'PR/issue/comment context you were given instead of `gh api /user`.'
    const patGraphqlReason =
      'Model-driven `gh api graphql` cannot receive a classic or fine-grained GitHub PAT because the query can ' +
      'target repositories that are not visible in argv; `-R owner/repo` is only a CLI hint, not an authorization ' +
      'boundary. Configure GitHub App auth so TypeClaw can mint a server-enforced single-repository installation ' +
      'token, use a statically repo-confined REST endpoint, or run the PAT-backed GraphQL command host-side.'
    const resolveToken = async (workspace: string) => {
      const result = await resolveTokenForRepo(workspace)
      return result.kind === 'token' ? result.token : null
    }
    const resolveEffectiveApproval = createGithubEffectiveApprovalResolver({
      resolveToken,
      selfLogin: ctx.github.getAppSelfLogin ?? (() => null),
      isAppAuth: hasAppTokenResolver,
    })
    const resolveHeadSha = createGithubHeadShaResolver({ resolveToken })
    configureReviewVerdictCoordinator({
      resolveEffectiveApproval,
      resolveHeadSha,
      logger: ctx.logger,
    })
    const verdictGuard = createSharedReviewVerdictGuard()
    const pendingDismissals = new Map<
      string,
      { workspace: string; prNumber: number; commitSha?: string; startedAt: number }
    >()

    type HookResult = void | { block: true; reason: string }

    // A TRUSTED repo to fill in for a repo-less `gh` command, resolved from
    // sources the command author cannot forge: (1) a GitHub channel session's
    // own repo (origin.workspace comes from the signed webhook payload), then
    // (2) the working tree's `origin` remote. NOT from any `-R`/path in the
    // command (that is the attacker-controllable input the parser already
    // handles). The slug is still gated by the repos[] allowlist at mint time.
    // `checkoutDir` is a bash cwd naming another folder: the agent chose that
    // checkout, so only its `origin` counts. When it has none, the command must
    // name its repo rather than silently target the conversation's.
    const resolveTrustedFallbackRepo = async (
      { origin, bashCwd, sessionId }: Pick<ToolBeforeEvent, 'origin' | 'bashCwd' | 'sessionId'>,
      checkoutDir: string | undefined,
    ): Promise<string | undefined> => {
      if (
        checkoutDir === undefined &&
        origin?.kind === 'channel' &&
        origin.adapter === 'github' &&
        origin.workspace !== ''
      ) {
        return origin.workspace
      }
      const fromCwd = await resolveGhDefaultRepoFromCwd(
        checkoutDir ?? bashCwd ?? ctx.agentDir,
        createSessionTmpGitResolvers(ctx.agentDir, sessionId),
      )
      return fromCwd ?? undefined
    }

    // When a repo-less `gh` is blocked but a trusted repo IS available, show the
    // exact single-bare rewrite so the agent recovers in one step instead of
    // guessing. Composition blocks get a split-the-script instruction. The
    // returned text is appended to the block reason (synchronous, always seen).
    const buildGhBlockGuidance = (code: string, fallbackRepo: string | undefined, command: string): string => {
      const slug = fallbackRepo ?? 'owner/repo'
      const example = ghRewriteExample(command, slug)
      const sourceRead = sourceReadRecovery(command, slug)
      if (code === 'composition') {
        return (
          ` Run each gh as its own single bare command, e.g. ${example} —` +
          ' not inside a function, `if`/`then`, `&&`, `;`, or `$(...)`.' +
          sourceRead
        )
      }
      if (REPO_LIST_RE.test(command)) {
        return (
          ' `gh repo list` targets an owner rather than one repository, so there is no per-repo' +
          ` rewrite that can mint a token. Name a concrete repo instead, e.g. \`gh repo view ${slug}\`.` +
          sourceRead
        )
      }
      return ` For example: ${example} as a single bare command.` + sourceRead
    }

    // 'fall-through' means "not a repo-targeting gh command" so the caller can
    // try the git path on the same command (e.g. `git ... # gh` substrings).
    const handleGhCommand = async (params: {
      event: Pick<ToolBeforeEvent, 'callId' | 'args' | 'origin' | 'sessionId' | 'bashCwd'>
      command: string
      cwdPrefix: { prefix: string; dir: string } | null
    }): Promise<HookResult | 'fall-through'> => {
      const { event, command, cwdPrefix } = params
      // Analyze first WITHOUT the fallback: an explicit `-R`/path repo must win,
      // and we only pay for fallback resolution (a git subprocess) when the
      // command is otherwise repo-less. A trusted fallback is then applied ONLY to
      // a `missing-repo` block (never to composition/non-literal/multi-owner/api),
      // and re-analysis re-runs the SAME composition gate, so a compound command
      // still blocks. `fallbackRepoUsed` marks an inject that came from the
      // fallback so we also set GH_REPO (gh needs the repo, not just the token).
      let decision = analyzeGhCommand(command)
      let fallbackRepo: string | undefined
      let fallbackRepoUsed = false
      if (decision.kind === 'block' && decision.code === 'missing-repo') {
        const defaultDir = resolvePath(event.bashCwd ?? ctx.agentDir)
        const cwdDir = cwdPrefix === null ? defaultDir : resolvePath(defaultDir, cwdPrefix.dir)
        fallbackRepo = await resolveTrustedFallbackRepo(event, cwdDir === defaultDir ? undefined : cwdDir)
        if (fallbackRepo !== undefined) {
          const withFallback = analyzeGhCommand(command, fallbackRepo)
          if (withFallback.kind === 'inject') {
            decision = withFallback
            fallbackRepoUsed = true
          }
        }
      }

      // Reject every statically unsafe/conflicting shape before review detection.
      // noteReviewCommand may open an --input file, and verdictGuard.guard performs
      // authenticated GitHub reads through the token resolver; neither may run for
      // a command the argv/repository authorization layer already rejects.
      if (decision.kind === 'block') {
        return {
          block: true,
          reason:
            decision.code === 'credential-display' || decision.code === 'pathname-expansion'
              ? decision.reason
              : decision.reason + buildGhBlockGuidance(decision.code, fallbackRepo, command),
        }
      }

      // guard() holds the lease expecting tool.after to release it. A later
      // tool.before block means tool.after never fires, so blockAfterLease()
      // releases the lease with succeeded:false. The static command analyzer runs
      // above and never claims a lease for a command it will reject.
      let leaseClaimed = false
      let dismissalLeaseClaimed = false
      const blockAfterLease = async (block: HookResult & { block: true }): Promise<HookResult> => {
        if (leaseClaimed) await verdictGuard.release({ callId: event.callId, outcome: 'failed' })
        if (dismissalLeaseClaimed) releaseGithubReviewRoundDismissal(event.callId, false)
        pendingDismissals.delete(event.callId)
        discardReviewCommand(event.callId)
        return block
      }
      const dismissal = detectReviewDismissal(command)
      if (dismissal !== null) {
        const startedAt = Date.now()
        const block = await guardGithubReviewRoundDismissal({
          callId: event.callId,
          workspace: dismissal.workspace,
          prNumber: dismissal.prNumber,
          ...(event.origin?.kind === 'channel' && event.origin.githubReviewRound !== undefined
            ? { round: event.origin.githubReviewRound, thread: event.origin.thread }
            : {}),
        })
        if (block !== null) return block
        dismissalLeaseClaimed = event.origin?.kind === 'channel' && event.origin.githubReviewRound !== undefined
        pendingDismissals.set(event.callId, {
          ...dismissal,
          startedAt,
          commitSha:
            event.origin?.kind === 'channel' && event.origin.githubReviewRound !== undefined
              ? event.origin.githubReviewRound.headSha
              : ((await resolveHeadSha(dismissal)) ?? undefined),
        })
      }
      let review: NoteReviewResult
      try {
        review = await noteReviewCommand({
          callId: event.callId,
          command,
          sessionId: event.sessionId,
          ...(fallbackRepoUsed && decision.kind === 'inject' ? { defaultRepo: decision.repoSlug } : {}),
        })
      } catch (error) {
        return await blockAfterLease({ block: true, reason: `Cannot capture review coverage: ${String(error)}` })
      }
      if (review.detected !== null) {
        const block = await verdictGuard.guard({
          callId: event.callId,
          workspace: review.detected.workspace,
          prNumber: review.detected.prNumber,
          verdict: review.detected.verdict,
          ...(review.detected.reviewedHeadSha !== undefined
            ? { reviewedHeadSha: review.detected.reviewedHeadSha }
            : {}),
          ...(event.origin?.kind === 'channel' && event.origin.githubReviewRound !== undefined
            ? { round: event.origin.githubReviewRound, thread: event.origin.thread }
            : {}),
        })
        if (block !== null) return blockAfterLease(block)
        leaseClaimed = true
      }
      if (review.dump !== null) return blockAfterLease(review.dump)

      // `/user` classifies as pass-through (no repo to mint for), so this block
      // must run BEFORE the pass-through return. Resolve the EFFECTIVE token per
      // `/user` invocation (a command-local `GH_TOKEN=…`/`GITHUB_TOKEN=…` overrides
      // process env, matching gh) and block only when that token is App / none-with-
      // minter — a command-local PAT override carries a user identity, so `/user`
      // works for it and must not be blocked.
      const userEndpointTokens = effectiveGhTokensForAuthenticatedUserEndpoint(command, {
        GH_TOKEN: process.env.GH_TOKEN,
        GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      })
      if (userEndpointTokens.some((token) => shouldMintAppToken(token, hasAppTokenResolver()))) {
        return blockAfterLease({ block: true, reason: appUserEndpointReason })
      }

      const processToken = effectiveProcessToken()
      const tokenClass = classifyGhToken(processToken?.value)
      if (
        (tokenClass === 'cross-owner' || tokenClass === 'fine-grained-pat') &&
        canUsePat(event.origin) &&
        usesGhApiGraphqlEndpoint(command)
      ) {
        return blockAfterLease({ block: true, reason: patGraphqlReason })
      }

      if (decision.kind === 'pass-through') {
        // The caller routes on a raw `gh` substring, so `git commit -m "...wright..."`
        // lands here. With no real `gh` invocation there is nothing to broker the
        // PAT to: fall through without the overlay instead of blocking.
        const patOverlay = canUsePat(event.origin) && hasGhInvocation(command) ? processPatOverlay() : undefined
        if (patOverlay !== undefined) {
          if (!canInjectPatIntoPassThroughGh(command)) {
            return blockAfterLease({
              block: true,
              reason:
                'A GitHub PAT can only be brokered to a single standalone known-safe `gh` command. ' +
                'Chaining, substitution, aliases, extensions, and config/auth management are blocked because a sibling or plugin could read the command-scoped token.',
            })
          }
          const existing = event.args[TYPECLAW_INTERNAL_BASH_ENV]
          const overlay = existing !== null && typeof existing === 'object' ? (existing as Record<string, string>) : {}
          event.args[TYPECLAW_INTERNAL_BASH_ENV] = { ...overlay, ...patOverlay }
        }
        if (usesGhApiGraphqlEndpoint(command)) passThroughGraphqlCommands.set(event.callId, command)
        else if (patOverlay === undefined && hasAppTokenResolver() && hasGhInvocation(command)) {
          unbrokeredGhCalls.add(event.callId)
          for (const callId of unbrokeredGhCalls) {
            if (unbrokeredGhCalls.size <= UNBROKERED_GIT_CALLS_CAP) break
            unbrokeredGhCalls.delete(callId)
          }
        }
        return 'fall-through'
      }

      // The `-R` strip is a pure syntax fix (`gh api` rejects `-R`), independent
      // of token minting, so apply it for EVERY token class — including the PAT
      // paths below that return without injecting. Only `inject` decisions carry
      // `rewrittenCommand`, and only after the single-bare/safe-pipeline gate in
      // analyzeGhCommand, so this never rewrites a blocked or unsafe shape.
      if (decision.kind === 'inject' && decision.rewrittenCommand !== undefined) {
        event.args.command = (cwdPrefix?.prefix ?? '') + decision.rewrittenCommand
      }

      // When NO per-repo App minter is available, prefer the token the operator
      // deliberately exposed via `.env`: the sandbox inherits it into bash for
      // EVERY role, so the validated command just runs on it — no block, no
      // overlay except GH_REPO (non-secret) for a trusted-fallback repo. This runs
      // BEFORE the process-token-class branches so it is independent of gh's
      // GH_TOKEN>GITHUB_TOKEN process preference: an undeclared (process-only)
      // GH_TOKEN — even App-class `ghs_` — never masks a declared, inheritable
      // GITHUB_TOKEN, because sandboxInheritedGhToken() only considers names that
      // survive --clearenv. When a minter IS available it wins (least-privilege
      // short-lived per-repo token over a broad declared PAT) via the paths below.
      if (!hasAppTokenResolver() && sandboxInheritedGhToken() !== undefined) {
        if (decision.kind === 'inject' && fallbackRepoUsed && fallbackRepo !== undefined) {
          event.args[TYPECLAW_INTERNAL_BASH_ENV] = { GH_REPO: fallbackRepo }
        }
        return
      }

      // PAT classes (classic = cross-owner, fine-grained) are not re-minted per
      // repo; the seeded GH_TOKEN is the only token we have. App minting, when
      // available, is preferred for ALL roles (least-privilege per-repo token over
      // a broad PAT), so a PAT must not suppress minting. An entitled role with NO
      // minter receives the PAT through the narrow overlay; raw process.env and
      // credential files remain unavailable inside bash. Sandboxed PAT-only with no
      // minter and no `.env` declaration: block with guidance instead of failing
      // silently.
      // Set when a sandboxed PAT falls through to App minting: the tail's
      // shouldMintAppToken(process.env.GH_TOKEN) re-check would see the PAT and
      // bail, so this flag forces the mint that the PAT must not suppress.
      let mintForSandboxedPat = false
      if (tokenClass === 'cross-owner' || tokenClass === 'fine-grained-pat') {
        // Credential-entitled role, NO App minter: inject the PAT through the
        // runtime-owned overlay. Gated on `!hasAppTokenResolver()` — when a minter
        // is available it wins, so a declared/entitled PAT does not beat the
        // least-privilege per-repo App token; execution falls through to minting.
        if (canUsePat(event.origin) && !hasAppTokenResolver()) {
          if (decision.kind === 'inject') {
            event.args[TYPECLAW_INTERNAL_BASH_ENV] = {
              [processToken?.envName ?? 'GH_TOKEN']: processToken?.value ?? '',
              ...(fallbackRepoUsed && fallbackRepo !== undefined ? { GH_REPO: fallbackRepo } : {}),
            }
          }
          return
        }
        // Sandboxed PAT, no minter, not declared in `.env`: the sandbox clears it
        // for this role, so there is no inheritable token. Block with guidance
        // rather than failing mute. (A declared `.env` PAT already returned via the
        // sandbox-inherited allow-path above; an available minter falls through.)
        if (!shouldMintAppToken(undefined, hasAppTokenResolver())) {
          warnSandboxedPatWithheldOnce()
          return blockAfterLease({ block: true, reason: sandboxedPatWithheldReason })
        }
        mintForSandboxedPat = true
      }

      // No App auth (no App-class GH_TOKEN and no live minter): leave whatever
      // is seeded so `gh` fails honestly rather than us guessing a token. The
      // sandboxed-PAT mint path bypasses this PAT-class re-check via the flag.
      if (!mintForSandboxedPat && !shouldMintAppToken(processToken?.value, hasAppTokenResolver())) return

      const result = await resolveTokenForRepo(decision.repoSlug)
      if (result.kind === 'unavailable') return blockAfterLease({ block: true, reason: result.reason })
      reviewCredentials.set(event.callId, result)
      // Inject via the internal env overlay (delivered to the spawn / bwrap
      // --setenv by the bash wrapper) so the token never enters the command
      // string, where it could leak through logs or later hooks. When the repo
      // came from a trusted fallback (not an explicit -R), also set GH_REPO so
      // `gh` actually targets it — a token alone leaves the repo unresolved.
      // GH_REPO is non-secret; the token still scopes reach to that repo.
      event.args[TYPECLAW_INTERNAL_BASH_ENV] = {
        GH_TOKEN: result.token,
        ...(fallbackRepoUsed ? { GH_REPO: decision.repoSlug } : {}),
      }
      return
    }

    const handleGitCommand = async (params: {
      event: Pick<ToolBeforeEvent, 'callId' | 'args' | 'origin' | 'bashCwd'>
      command: string
      cwdPrefix: ReturnType<typeof splitBashCwdPrefix>
      agentDir: string
      sessionId: string
    }): Promise<HookResult> => {
      const { event, command, agentDir, sessionId } = params
      const decision = await analyzeGitCommand(command, {
        cwd: event.bashCwd ?? agentDir,
        resolvers: createSessionTmpGitResolvers(agentDir, sessionId),
      })
      const grantedPush = takeGrantedPush(event.callId)
      if (grantedPush !== undefined && (!hasAppTokenResolver() || !matchesGrantedPush(decision, grantedPush))) {
        return { block: true, reason: grantedPushMismatchReason }
      }
      if (decision.kind === 'pass-through') {
        // Only App auth funds standalone reads, so only there is "run it standalone" true advice.
        if (hasAppTokenResolver()) {
          unbrokeredGitCalls.set(event.callId, {
            multiRepo: decision.multiRepo === true,
            command: params.cwdPrefix?.rest ?? command,
          })
          for (const callId of unbrokeredGitCalls.keys()) {
            if (unbrokeredGitCalls.size <= UNBROKERED_GIT_CALLS_CAP) break
            unbrokeredGitCalls.delete(callId)
          }
        }
        return
      }
      if (decision.kind === 'block') return { block: true, reason: decision.reason }

      const buildGitCredentialOverlay = async (
        credentials: readonly GitRepoCredential[],
        existing: unknown,
        options: { expectedRemote?: string; pushUrls?: readonly string[]; trustedEnv?: NodeJS.ProcessEnv } = {},
      ): Promise<Record<string, string>> => {
        const askpass = await ensureGitAskPassHelper(resolveSandboxGitAskPassPath())
        const overlay = existing !== null && typeof existing === 'object' ? (existing as Record<string, string>) : {}
        return {
          ...overlay,
          ...buildGitCredentialEnv(credentials, askpass, options),
        }
      }
      const destinationRepos =
        decision.pushProvenance?.kind === 'configured-remote'
          ? decision.pushProvenance.repoSlugs
          : [decision.repoSlug.toLocaleLowerCase()]
      const noteGitCredential = (credentials: GitAuthCredential[]): void => {
        // Match handleGhCommand's no-minter precedence. With a minter, gh uses
        // the same per-repo credential as git, so no comparison is needed.
        const ghToken = !hasAppTokenResolver()
          ? (sandboxInheritedGhToken() ?? (canUsePat(event.origin) ? effectiveProcessToken() : undefined))
          : undefined
        gitAuthDiagnostics.set(event.callId, {
          credentials,
          ...(ghToken !== undefined
            ? { ghCredential: { source: `github repo token via ${ghToken.envName}`, token: ghToken.value } }
            : {}),
          push: decision.access === 'write',
        })
      }

      if (!hasAppTokenResolver()) {
        const declared = declaredGitCredentialState()
        if (
          // The analyzer emits write access only for its push subcommand grammar.
          decision.access === 'write' &&
          declared.kind === 'pat' &&
          canUsePat(event.origin)
        ) {
          event.args[TYPECLAW_INTERNAL_BASH_ENV] = await buildGitCredentialOverlay(
            destinationRepos.map((repoSlug) => ({ repoSlug, token: declared.value })),
            event.args[TYPECLAW_INTERNAL_BASH_ENV],
            {
              expectedRemote:
                decision.pushProvenance?.kind === 'configured-remote' ? decision.pushProvenance.remote : undefined,
              pushUrls:
                decision.pushProvenance?.kind === 'configured-remote' ? decision.pushProvenance.pushUrls : undefined,
              trustedEnv: trustedGitTransportEnv,
            },
          )
          // Withhold wins only when the same ambient names are absent from the overlay.
          event.args[TYPECLAW_INTERNAL_BASH_WITHHOLD_ENV] = ['GH_TOKEN', 'GITHUB_TOKEN']
          if (decision.rewrittenCommand !== undefined) event.args.command = decision.rewrittenCommand
          noteGitCredential([{ source: `declared .env ${declared.envName}`, token: declared.value }])
          return
        }
        if (decision.access !== 'write') return
        // PAT-mode channel auth lends its PAT for configured repos (the adapter enforces
        // repos[]). Only an absent `.env` declaration falls through here: an invalid one
        // stays blocked rather than being silently replaced by a different credential.
        if (declared.kind === 'absent' && canUsePat(event.origin) && ctx.github.resolvePatForRepo !== undefined) {
          const credentials: GitRepoCredential[] = []
          for (const repoSlug of destinationRepos) {
            const result = await ctx.github.resolvePatForRepo(repoSlug)
            if (result.kind === 'unavailable') {
              return { block: true, reason: `${missingAppAuthForPushReason} Channel PAT: ${result.reason}` }
            }
            credentials.push({ repoSlug, token: result.token })
          }
          event.args[TYPECLAW_INTERNAL_BASH_ENV] = await buildGitCredentialOverlay(
            credentials,
            event.args[TYPECLAW_INTERNAL_BASH_ENV],
            {
              expectedRemote:
                decision.pushProvenance?.kind === 'configured-remote' ? decision.pushProvenance.remote : undefined,
              pushUrls:
                decision.pushProvenance?.kind === 'configured-remote' ? decision.pushProvenance.pushUrls : undefined,
              trustedEnv: trustedGitTransportEnv,
            },
          )
          event.args[TYPECLAW_INTERNAL_BASH_WITHHOLD_ENV] = ['GH_TOKEN', 'GITHUB_TOKEN']
          if (decision.rewrittenCommand !== undefined) event.args.command = decision.rewrittenCommand
          noteGitCredential(credentials.map(({ token }) => ({ source: 'GitHub channel PAT', token })))
          return
        }
        // The host `gh` login is the operator's identity, not the agent's, so it never funds
        // a push: anything it signed would land on GitHub as the operator. App auth and an
        // authoritative declared PAT stay the authorized push credentials.
        return { block: true, reason: missingAppAuthForPushReason }
      }
      const credentials: GitRepoCredential[] = []
      for (const repoSlug of destinationRepos) {
        const result = await resolveTokenForRepo(repoSlug)
        if (result.kind === 'unavailable') {
          if (decision.credentialOptional === true) return
          return { block: true, reason: result.reason }
        }
        credentials.push({ repoSlug, token: result.token })
      }

      // Deliver the token via GIT_ASKPASS (env, never argv/config). The analyzer
      // already constrained this to a single bare github git command, so the token
      // env reaches only this git. hooksPath=/dev/null + credential.helper= stop the
      // two highest-value ways a repo could capture the token; insteadOf folds
      // ssh/scp remotes to https so the credential applies. This is defense-in-depth
      // WITHIN one trust domain, not a wall against a hostile repo — untrusted repos
      // belong in a separate agent (see docs/internals/sandbox.mdx).
      // Sandboxed bash: the helper must be on a sandbox-visible path (baked /usr),
      // not the unsandboxed /tmp default the tmpfs would hide.
      event.args[TYPECLAW_INTERNAL_BASH_ENV] = await buildGitCredentialOverlay(
        credentials,
        event.args[TYPECLAW_INTERNAL_BASH_ENV],
        {
          expectedRemote:
            decision.pushProvenance?.kind === 'configured-remote' ? decision.pushProvenance.remote : undefined,
          pushUrls:
            decision.pushProvenance?.kind === 'configured-remote' ? decision.pushProvenance.pushUrls : undefined,
          trustedEnv: trustedGitTransportEnv,
        },
      )
      if (grantedPush !== undefined) event.args.command = (params.cwdPrefix?.prefix ?? '') + grantedPush.command
      else if (decision.rewrittenCommand !== undefined) event.args.command = decision.rewrittenCommand
      noteGitCredential(
        credentials.map(({ repoSlug, token }) => ({
          source: `per-repo GitHub App token for ${repoSlug}`,
          token,
        })),
      )
      return
    }

    return {
      hooks: {
        'tool.before': async (event) => {
          if (event.tool !== 'bash') return
          const command = event.args.command
          if (typeof command !== 'string') return

          const cwdPrefix = splitBashCwdPrefix(command)
          const body = cwdPrefix?.rest ?? command
          if (body.includes('gh')) {
            const ghResult = await handleGhCommand({ event, command: body, cwdPrefix })
            const minted = reviewCredentials.get(event.callId)
            reviewCredentials.delete(event.callId)
            const expectedAccountIdentity = capturedReviewAccountIdentity(event.callId)
            const blocked = typeof ghResult === 'object' && ghResult?.block === true
            if (!blocked && expectedAccountIdentity !== undefined) {
              const inherited = sandboxInheritedGhToken()
              const rawOverlay = event.args[TYPECLAW_INTERNAL_BASH_ENV]
              const overlay =
                rawOverlay !== null && typeof rawOverlay === 'object' ? (rawOverlay as Record<string, string>) : {}
              // The -R rewrite retains the prefix. Verify the final argv without re-tokenizing the directory.
              const finalBody = String(event.args.command).slice(cwdPrefix?.prefix.length ?? 0)
              const tokens = effectiveGhTokensForCommand(finalBody, {
                ...(inherited !== undefined ? { [inherited.envName]: inherited.value } : {}),
                ...overlay,
              })
              try {
                if (tokens.length === 0) throw new Error('No authenticated review invocation')
                for (const token of tokens) {
                  if (
                    !(await verifyReviewTokenAccount({
                      token,
                      expectedAccountIdentity,
                      ...(minted !== undefined ? { minted } : {}),
                    }))
                  ) {
                    throw new Error('original GitHub review account identity changed')
                  }
                }
              } catch (error) {
                discardReviewCommand(event.callId)
                await verdictGuard.release({ callId: event.callId, outcome: 'failed' })
                return { block: true, reason: `Cannot authorize review account: ${String(error)}` }
              }
            }
            if (ghResult !== 'fall-through') return ghResult
          }

          if (body.includes('git')) {
            return await handleGitCommand({
              event,
              command,
              cwdPrefix,
              agentDir: ctx.agentDir,
              sessionId: event.sessionId,
            })
          }
          return
        },
        'tool.after': async (event) => {
          const gitAuth = gitAuthDiagnostics.get(event.callId)
          gitAuthDiagnostics.delete(event.callId)
          if (event.tool === 'bash' && gitAuth !== undefined) {
            await appendGitAuthDiagnostic({ result: event.result, ...gitAuth, resolveLogin: resolveGitAuthLogin })
          }
          const unbrokered = unbrokeredGitCalls.get(event.callId)
          unbrokeredGitCalls.delete(event.callId)
          if (unbrokered !== undefined && event.tool === 'bash') appendUnbrokeredGitHint(event.result, unbrokered)
          if (unbrokeredGhCalls.delete(event.callId) && event.tool === 'bash') appendUnbrokeredGhHint(event.result)
          const graphqlCommand = passThroughGraphqlCommands.get(event.callId)
          passThroughGraphqlCommands.delete(event.callId)
          checkGraphqlAuthNudge({ tool: event.tool, command: graphqlCommand, result: event.result })
          const dismissal = pendingDismissals.get(event.callId)
          pendingDismissals.delete(event.callId)
          if (dismissal !== undefined) {
            // Only an AUTHORITATIVELY verified dismissal may latch the round's
            // one-attempt marker. Latching on a failed mutation — or on a
            // succeeded mutation whose verifying read errored, where we cannot
            // tell whether the block cleared — bars every retry AND suppresses
            // carrier failover, stranding the round with all siblings gated
            // forever. Unverified therefore releases the latch so the next
            // attempt can re-read authoritative state.
            let verified = false
            try {
              if (dismissalMutationSucceeded(event.result)) {
                const effective = await resolveEffectiveApproval(dismissal)
                if (effective.ok && effective.effective === 'DISMISSED') {
                  await recordVerifiedDismissal({
                    sessionId: event.sessionId,
                    workspace: dismissal.workspace,
                    prNumber: dismissal.prNumber,
                    commitSha: dismissal.commitSha,
                    startedAt: dismissal.startedAt,
                  })
                  verified = true
                }
              }
            } finally {
              releaseGithubReviewRoundDismissal(event.callId, verified)
            }
          }
          const review = await commitReviewIfSucceeded({
            sessionId: event.sessionId,
            callId: event.callId,
            result: event.result,
          })
          await verdictGuard.release({ callId: event.callId, outcome: review.committed ? 'formal-landed' : 'failed' })
          // A backstop-recovered verdict had no guard() reservation, so release()
          // could not arm the lag shield — do it explicitly here so the next
          // same-commit submission is deduped.
          if (review.landedFromResult !== null) {
            await verdictGuard.noteLandedReview(review.landedFromResult)
          }
        },
      },
    }
  },
})
