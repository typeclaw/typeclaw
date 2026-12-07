// Runtime-owned operational state is private to TypeClaw, but is not a
// credential. Keep this category separate from canonical-secrets so security
// diagnostics never mislabel incident metadata as secret material.
export const CANONICAL_AGENT_RUNTIME_PRIVATE_FILES = [
  '.typeclaw/incidents.json',
  '.typeclaw/coding-agent-tasks.json',
  '.typeclaw/watches.json',
] as const

// Directories whose files are replaced by rename while the runtime runs. A file
// mask needs a stable target, so these are masked as a whole. Mirrors
// LAST_WORDS_RELATIVE_DIR in src/last-words/file.ts,
// GITHUB_APP_SELF_RELATIVE_DIR in src/channels/adapters/github/app-self-store.ts,
// and CRON_RUN_STATS_RELATIVE_DIR in src/cron/run-stats.ts; kept as literals so
// the sandbox does not load those modules.
export const CANONICAL_AGENT_RUNTIME_PRIVATE_DIRS = [
  '.typeclaw/last-words',
  '.typeclaw/github-app',
  '.typeclaw/cron-runs',
] as const
