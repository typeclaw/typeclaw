import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import lockfile from 'proper-lockfile'

import { type InstallResult, runOwnedBunInstall } from '@/init/run-bun-install'
import { EMBEDDING_MODEL_DTYPE, EMBEDDING_MODEL_NAME, writeModelSentinel } from '@/models/embedding-model'
import { getResolvedTransformersVersion } from '@/models/transformers-version'

import { intelMacTransformersDir, modelsDir } from './paths'

// q8 → onnx/model_quantized.onnx (~279 MB). Without this, dtype defaults to
// 'auto', which resolves to fp32 (onnx/model.onnx, 1.11 GB) on CPU/non-WASM
// devices — 4x the download for no quality gain at this corpus size. The
// gold-set eval that chose e5-base (recall@3 96.9%) was run on this q8 variant.
// Shared with the container embedder via @/models/embedding-model: the host
// downloads what the container loads with local_files_only, so a mismatch
// makes the container request a file that was never fetched.
const MODEL_NAME = EMBEDDING_MODEL_NAME
const MODEL_DTYPE = EMBEDDING_MODEL_DTYPE
const LOCK_RETRIES = { retries: 60, factor: 1, minTimeout: 100, maxTimeout: 100, randomize: false } as const
// onnxruntime-node 1.24 dropped the darwin-x64 binary, so on Intel Macs the
// transformers import fails before the download starts. 1.23.2 is the last
// release that ships it.
const INTEL_MAC_ONNXRUNTIME_VERSION = '1.23.2'
const INSTALLED_MARKER = '.typeclaw-installed'

export type TransformersHost = {
  platform: NodeJS.Platform
  arch: string
  install: (cwd: string) => Promise<InstallResult>
}

const CURRENT_HOST: TransformersHost = {
  platform: process.platform,
  arch: process.arch,
  install: (cwd) => runOwnedBunInstall(cwd),
}

let ensureModelsPromise: Promise<void> | null = null
let ensureModelsPath: string | null = null

export function ensureModels(host: TransformersHost = CURRENT_HOST): Promise<void> {
  const dir = modelsDir()
  if (ensureModelsPath !== dir) {
    ensureModelsPath = dir
    ensureModelsPromise = null
  }
  ensureModelsPromise ??= ensureModelsLocked(host).catch((error: unknown) => {
    ensureModelsPromise = null
    throw error
  })
  return ensureModelsPromise
}

async function ensureModelsLocked(host: TransformersHost): Promise<void> {
  const dir = modelsDir()
  await mkdir(dir, { recursive: true })

  const release = await lockfile.lock(dir, {
    lockfilePath: join(dir, '.lock'),
    realpath: false,
    retries: LOCK_RETRIES,
    stale: 30_000,
  })
  try {
    const { env, pipeline } = await importTransformers(host)
    env.localModelPath = dir
    env.cacheDir = dir
    await pipeline('feature-extraction', MODEL_NAME, { dtype: MODEL_DTYPE })
    // Stamp the cache with the version that produced it, still under the lock,
    // so the container can verify the producer matches its consumer before a
    // local_files_only load (see assertModelCacheCompatible).
    await writeModelSentinel(dir, { transformers: getResolvedTransformersVersion() })
  } finally {
    await release()
  }
}

// Other hosts load typeclaw's own transformers. Intel Macs load the same
// transformers version from a typeclaw-owned install whose root manifest
// overrides onnxruntime; overrides only apply in a root package.json, so
// typeclaw's own manifest cannot express this. The container is Linux and is
// unaffected.
export async function importTransformers(
  host: TransformersHost = CURRENT_HOST,
): Promise<typeof import('@huggingface/transformers')> {
  if (host.platform !== 'darwin' || host.arch !== 'x64') return await import('@huggingface/transformers')

  const dir = intelMacTransformersDir()
  const manifest = `${JSON.stringify(
    {
      name: 'typeclaw-intel-mac-transformers',
      private: true,
      dependencies: { '@huggingface/transformers': getResolvedTransformersVersion() },
      overrides: {
        'onnxruntime-node': INTEL_MAC_ONNXRUNTIME_VERSION,
        'onnxruntime-common': INTEL_MAC_ONNXRUNTIME_VERSION,
      },
    },
    null,
    2,
  )}\n`
  const marker = join(dir, INSTALLED_MARKER)
  // The marker is written only after a load succeeded, so a missing or stale
  // one means the last install was interrupted or the pin changed: rebuild
  // from empty instead of trusting a partial tree.
  const installedManifest = await readFile(marker, 'utf8').catch(() => null)
  if (installedManifest !== manifest) {
    await rm(dir, { recursive: true, force: true })
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), manifest)
    const installed = await host.install(dir)
    if (!installed.ok) {
      throw new Error(
        `could not install onnxruntime-node ${INTEL_MAC_ONNXRUNTIME_VERSION} for Intel Mac in ${dir}: ${installed.reason}`,
      )
    }
  }
  const transformers = (await import(
    Bun.resolveSync('@huggingface/transformers', dir)
  )) as typeof import('@huggingface/transformers')
  if (installedManifest !== manifest) await writeFile(marker, manifest)
  return transformers
}
