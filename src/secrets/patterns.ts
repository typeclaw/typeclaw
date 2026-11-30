// Vendor credential signatures shared by every runtime secret scanner: the
// outbound channel guard, the memory-stream backstop, and tool-result
// redaction. Each pattern starts with a literal vendor prefix (or a PEM header)
// so ordinary prose and source code don't match. Generic high-entropy and
// `KEY=value` heuristics stay out of this list on purpose: they mangle code and
// fixtures, and callers that want them (the outbound guard) add them locally.
export type SecretPattern = {
  readonly kind: string
  readonly pattern: RegExp
}

export const PRIVATE_KEY_HEADER = /-----BEGIN\s+(?:RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED|ANY)?\s*PRIVATE\s+KEY-----/

export const VENDOR_SECRET_PATTERNS: readonly SecretPattern[] = [
  { kind: 'aws_access_key_id', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { kind: 'github_personal_access_token', pattern: /\bghp_[A-Za-z0-9]{30,}\b/ },
  { kind: 'github_oauth_token', pattern: /\bgho_[A-Za-z0-9]{30,}\b/ },
  { kind: 'github_user_to_server_token', pattern: /\bghu_[A-Za-z0-9]{30,}\b/ },
  { kind: 'github_server_to_server_token', pattern: /\bghs_[A-Za-z0-9]{30,}\b/ },
  { kind: 'github_refresh_token', pattern: /\bghr_[A-Za-z0-9]{30,}\b/ },
  { kind: 'github_fine_grained_pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { kind: 'slack_token', pattern: /\bxox[abeprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: 'slack_app_token', pattern: /\bxapp-[A-Za-z0-9-]{20,}\b/ },
  { kind: 'slack_webhook', pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/ },
  { kind: 'discord_bot_token', pattern: /\b[MN][A-Za-z\d]{23}\.[\w-]{6}\.[\w-]{27,}\b/ },
  { kind: 'anthropic_api_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { kind: 'openai_api_key', pattern: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { kind: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'fireworks_api_key', pattern: /\bfw_[A-Za-z0-9]{20,}\b/ },
  { kind: 'stripe_secret_key', pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{24,}\b/ },
  { kind: 'stripe_restricted_key', pattern: /\brk_(?:live|test)_[A-Za-z0-9]{24,}\b/ },
  { kind: 'sendgrid_api_key', pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/ },
  { kind: 'square_access_token', pattern: /\bsq0atp-[A-Za-z0-9_-]{22,}\b/ },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { kind: 'pem_private_key_block', pattern: PRIVATE_KEY_HEADER },
  { kind: 'putty_private_key', pattern: /PuTTY-User-Key-File-\d:/ },
]
