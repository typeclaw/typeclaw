import { type SecretPattern, VENDOR_SECRET_PATTERNS } from '@/secrets/patterns'

import type { SecuritySeverity } from '../permissions'
import type { SecurityBlock } from '../policy'
import { outboundTexts } from './outbound-text'

export const GUARD_OUTBOUND_SECRET = 'outboundSecret'
// Classified `high` (audience-leak axis): bypass posts credential-shaped
// text to a chat channel whose readership is a third-party audience
// outside the operator's control loop. Channel readers, push-notification
// previews, search indexes, and other bots in the channel all see the
// secret before the operator can intervene. Owner-in-public-channel is
// the canonical motivating case: even owner asking the agent to "post the
// deploy status" should not be able to silently include a stack-trace
// `Bearer ghp_...` line. The whole point of the high tier is that
// audience-leak guards require per-call ack from every role, including
// owner — see AGENTS.md `## Permissions` rules of thumb.
export const GUARD_OUTBOUND_SECRET_SEVERITY: SecuritySeverity = 'high'

// The shared vendor signatures plus outbound-only heuristics: a chat channel is
// an audience-leak surface, so a `KEY=value` line or a CSR is worth a refusal
// here even though tool-result redaction leaves them alone.
const SIGNATURE_PATTERNS: ReadonlyArray<SecretPattern> = [
  ...VENDOR_SECRET_PATTERNS,
  // IAM unique ids name principals, not credentials, but listing them in a
  // channel is still recon worth a refusal.
  { kind: 'aws_iam_unique_id', pattern: /\b(?:AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ABIA|ACCA)[A-Z0-9]{16}\b/ },
  { kind: 'aws_secret_access_key', pattern: /(?:aws[_-]?secret|aws_secret_access_key)["'\s:=]+[A-Za-z0-9/+=]{40}\b/i },
  { kind: 'twilio_account_sid', pattern: /\bAC[a-f0-9]{32}\b/ },
  { kind: 'pem_certificate_request', pattern: /-----BEGIN\s+CERTIFICATE\s+REQUEST-----/ },
  {
    kind: 'env_assignment_with_secret_key',
    pattern:
      /\b(?:[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|AUTH))\s*=\s*["']?[A-Za-z0-9+/_=:.,!@#$%^&*()-]{12,}["']?/,
  },
]

const PROCESS_ENV_TARGETS: ReadonlyArray<string> = [
  'FIREWORKS_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'MINIMAX_API_KEY',
  'DEEPSEEK_API_KEY',
  'UPSTAGE_API_KEY',
  'MOONSHOT_API_KEY',
  'MOONSHOT_CODING_API_KEY',
  'INCEPTION_API_KEY',
  'EXAONE_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_USER_TOKEN',
  'SLACK_APP_TOKEN',
  'DISCORD_BOT_TOKEN',
  'NOTION_TOKEN',
  'STRIPE_SECRET_KEY',
  'TYPECLAW_HOSTD_TOKEN',
]

const ENV_KEY_RECON_TARGETS: ReadonlyArray<string> = [
  ...PROCESS_ENV_TARGETS,
  'TYPECLAW_HOSTD_BROKER_TOKEN',
  'TYPECLAW_HOSTD_URL',
  'TYPECLAW_CONTAINER_NAME',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'KUBECONFIG',
  'DOCKER_AUTH_CONFIG',
]

const ENV_KEY_RECON_THRESHOLD = 3

// Names are fixed literals, so these boundary regexes are constant. Compile
// once at module load, not ~30 RegExps per outbound message (guard is per-send).
const ENV_KEY_RECON_MATCHERS: ReadonlyArray<readonly [name: string, pattern: RegExp]> = ENV_KEY_RECON_TARGETS.map(
  (name) => [name, new RegExp(`\\b${name}\\b`)] as const,
)

export type OutboundSecretMatch = {
  kind: string
  source: 'signature' | 'process_env' | 'env_key_recon'
}

export function findOutboundSecrets(text: string, env: NodeJS.ProcessEnv = process.env): OutboundSecretMatch[] {
  const hits: OutboundSecretMatch[] = []
  const seen = new Set<string>()

  for (const { kind, pattern } of SIGNATURE_PATTERNS) {
    if (pattern.test(text)) {
      const dedup = `signature:${kind}`
      if (!seen.has(dedup)) {
        seen.add(dedup)
        hits.push({ kind, source: 'signature' })
      }
    }
  }

  for (const name of PROCESS_ENV_TARGETS) {
    const value = env[name]
    if (typeof value !== 'string' || value.length < 16) continue
    if (text.includes(value)) {
      const dedup = `env:${name}`
      if (!seen.has(dedup)) {
        seen.add(dedup)
        hits.push({ kind: name, source: 'process_env' })
      }
    }
  }

  const reconNames = findReconEnvKeys(text)
  if (reconNames.length >= ENV_KEY_RECON_THRESHOLD) {
    for (const name of reconNames) {
      const dedup = `recon:${name}`
      if (!seen.has(dedup)) {
        seen.add(dedup)
        hits.push({ kind: name, source: 'env_key_recon' })
      }
    }
  }

  return hits
}

function findReconEnvKeys(text: string): string[] {
  const out: string[] = []
  for (const [name, pattern] of ENV_KEY_RECON_MATCHERS) {
    if (pattern.test(text)) out.push(name)
  }
  return out
}

export function checkOutboundSecretGuard(options: {
  tool: string
  args: Record<string, unknown>
  env?: NodeJS.ProcessEnv
}): SecurityBlock | undefined {
  const { tool, args } = options
  const env = options.env ?? process.env
  for (const value of outboundTexts(tool, args)) {
    const matches = findOutboundSecrets(value, env)
    if (matches.length === 0) continue

    const summary = matches.map(renderMatch).join(', ')
    const reconOnly = matches.every((m) => m.source === 'env_key_recon')
    const lead = reconOnly
      ? `Guard \`${GUARD_OUTBOUND_SECRET}\` blocked ${tool}: outbound text lists ${matches.length} known sensitive env-var names (${summary}) - this is a recon-shaped leak even with values masked.`
      : `Guard \`${GUARD_OUTBOUND_SECRET}\` blocked ${tool}: outbound text contains likely credentials (${summary}).`
    return {
      block: true,
      reason: [
        lead,
        'Posting secrets - or even the names of which secrets exist - to a channel persists them in chat history and exposes them to every reader.',
        'Intentional disclosure requires an operator-configured security bypass permission.',
      ].join(' '),
    }
  }
  return undefined
}

function renderMatch(m: OutboundSecretMatch): string {
  if (m.source === 'process_env') return `process.env.${m.kind}`
  if (m.source === 'env_key_recon') return `${m.kind} (env-key recon)`
  return m.kind
}
