import { accessSync, constants, existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import lockfile from 'proper-lockfile'

import { parseSecretsFile } from '@/secrets/schema'
import { ASYNC_LOCK_OPTIONS } from '@/secrets/storage'

import { isTypevaultMarker, typevaultMarkerText } from './envelope-store'
import {
  clearLegacyDaemonClaims,
  provisionVault,
  readSecretsEntry,
  requireSecretsEntry,
  vaultExists,
  writeSecretsEntry,
} from './vault'

export type TypevaultReconcileResult =
  | { action: 'unchanged' }
  | { action: 'enabled' }
  | { action: 'resumed' }
  | { action: 'restored' }
  | { action: 'skipped'; warning: string }
  | { action: 'refused'; reason: string }

// Runs host-side in `typeclaw start` while the container is down, so it is
// the only writer. Whichever side was live before the toggle wins: enabling
// moves secrets.json into the vault (overwriting a dormant vault's stale copy),
// disabling writes the vault's copy back. A dormant vault is resumed, never
// re-initialized, so entries stored through the vault survive the round trip.
export async function reconcileTypevault(
  agentDir: string,
  enabled: boolean,
  { runtimeReadsVault = true }: { runtimeReadsVault?: boolean } = {},
): Promise<TypevaultReconcileResult> {
  const secretsPath = join(agentDir, 'secrets.json')
  // The common case (never enabled) must not even take the lock: start runs
  // this on every launch, including agent folders it cannot write to.
  if (!enabled && !isMarkerFile(secretsPath)) return { action: 'unchanged' }
  // Opening the vault here moves it into typevault 1.x's layout, which an older
  // pinned runtime cannot read: leave both stores alone until the agent runs a
  // TypeClaw that can. Disabling still restores secrets.json, so rolling back
  // stays possible.
  if (enabled && !runtimeReadsVault) {
    // A vault already holding the secrets cannot be left alone: every host-side
    // read of secrets.json (the GitHub CLI housekeeping included) opens it with
    // this CLI's typevault and moves it out of the runtime's reach.
    if (isMarkerFile(secretsPath)) {
      return {
        action: 'refused',
        reason:
          "this agent keeps its secrets in its TypeVault vault, and the TypeClaw installed in the agent folder reads only the pre-1.0 vault layout, which this TypeClaw would replace. Upgrade the agent's typeclaw dependency (or drop its exact pin) and run typeclaw start again, or start it with the TypeClaw version it pins.",
      }
    }
    return skipped(
      "This agent's installed TypeClaw cannot read the TypeVault layout this version writes, so secrets.json and .typevault/ were left as they are. They are reconciled on the first start after the agent runs a TypeClaw that depends on typevault 1.x.",
    )
  }
  // The lock and every vault change write into the agent folder; a folder this
  // user cannot write would only exhaust the lock's retries before failing.
  if (!isWritable(agentDir)) {
    return skipped(
      'The agent folder is not writable by the current user, so secrets.json and the TypeVault vault were left as they are.',
    )
  }
  const release = await lockfile.lock(secretsPath, ASYNC_LOCK_OPTIONS)
  try {
    clearLegacyDaemonClaims(agentDir)
    return enabled ? await enable(agentDir, secretsPath) : await disable(agentDir, secretsPath)
  } finally {
    await release()
  }
}

async function enable(agentDir: string, secretsPath: string): Promise<TypevaultReconcileResult> {
  const raw = existsSync(secretsPath) ? readFileSync(secretsPath, 'utf8') : ''
  const markerPresent = isTypevaultMarker(raw)
  const resuming = vaultExists(agentDir)

  // Already enabled: the vault holds the only copy, so it is checked, never
  // provisioned. Provisioning could replace keys the ciphertext still needs.
  if (markerPresent) {
    try {
      await requireSecretsEntry(agentDir)
      return { action: 'unchanged' }
    } catch (error) {
      return skipped(
        `secrets.json points at the TypeVault vault, but its secrets cannot be read: ${describe(error)}. ` +
          'Nothing was changed. Restore .typevault/ and .typeclaw/typevault/ from a backup of this agent folder.',
      )
    }
  }

  try {
    await provisionVault(agentDir)
    await readSecretsEntry(agentDir)
  } catch (error) {
    return skipped(
      `${resuming ? "The agent's TypeVault vault (.typevault/) could not be opened" : 'Could not create the TypeVault vault'}: ${describe(error)}. ` +
        'Keeping secrets.json as the credential store. If the vault came from another copy of this agent without its key, move .typevault/ aside and restart.',
    )
  }

  const invalid = invalidEnvelope(raw)
  if (invalid !== null) {
    return skipped(
      `secrets.json is not a valid TypeClaw secrets file (${invalid}); fix it, then restart to move it into TypeVault.`,
    )
  }
  await writeSecretsEntry(agentDir, raw)
  if ((await requireSecretsEntry(agentDir)) !== raw) {
    return skipped(
      'The secrets copied into TypeVault did not read back identically; keeping secrets.json as the credential store.',
    )
  }
  writeAtomic(secretsPath, typevaultMarkerText())
  return { action: resuming ? 'resumed' : 'enabled' }
}

async function disable(agentDir: string, secretsPath: string): Promise<TypevaultReconcileResult> {
  if (!isMarkerFile(secretsPath)) return { action: 'unchanged' }
  let text: string
  try {
    text = await requireSecretsEntry(agentDir)
  } catch (error) {
    return skipped(
      `Could not read the secrets back out of TypeVault to restore secrets.json: ${describe(error)}. The agent keeps using the vault until this is fixed.`,
    )
  }
  writeAtomic(secretsPath, text)
  return { action: 'restored' }
}

// Whether the TypeClaw installed in the agent folder, which the container runs,
// depends on typevault and resolves a 1.x that satisfies that dependency. A
// TypeClaw from before vault support can still resolve an unrelated typevault
// installed beside it, an exact older pin is kept on purpose, and a folder whose
// dependencies are not installed yet has no runtime to ask: all read as "no".
export function agentRuntimeReadsVault(agentDir: string): boolean {
  try {
    const typeclawDir = realpathSync(join(agentDir, 'node_modules', 'typeclaw'))
    const manifest = JSON.parse(readFileSync(join(typeclawDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, unknown>
    }
    const declared = manifest.dependencies?.['typevault']
    if (typeof declared !== 'string') return false
    const version = installedPackageVersion(Bun.resolveSync('typevault', typeclawDir), 'typevault')
    return version !== undefined && Bun.semver.satisfies(version, declared) && Bun.semver.satisfies(version, '>=1.0.0')
  } catch {
    return false
  }
}

function installedPackageVersion(entry: string, name: string): string | undefined {
  for (let dir = dirname(entry); dirname(dir) !== dir; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown; version?: unknown }
    if (parsed.name === name) return typeof parsed.version === 'string' ? parsed.version : undefined
  }
  return undefined
}

function isWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

function isMarkerFile(secretsPath: string): boolean {
  return existsSync(secretsPath) && isTypevaultMarker(readFileSync(secretsPath, 'utf8'))
}

function invalidEnvelope(raw: string): string | null {
  if (!raw.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return `not valid JSON: ${describe(error)}`
  }
  const result = parseSecretsFile(parsed)
  return result.ok ? null : result.reason
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.typevault.tmp`
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
}

function skipped(warning: string): TypevaultReconcileResult {
  return { action: 'skipped', warning }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
