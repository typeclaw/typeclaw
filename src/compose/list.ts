import {
  listModelOverrides,
  listModelProfiles,
  type ModelOverrideListing,
  type ModelProfileEntry,
} from '@/config/models-mutation'
import { listConfiguredProviders, type ConfiguredProvider } from '@/config/providers-mutation'

import { discoverAgents, type AgentEntry } from './discover'
import type { AgentResult } from './start'

export type ComposeListResult<T> = {
  rootCwd: string
  agents: AgentEntry[]
  results: AgentResult<T>[]
}

export type AgentModelListing = {
  profiles: ModelProfileEntry[]
  overrides: ModelOverrideListing[]
}

export function composeProviderList(
  rootCwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ComposeListResult<ConfiguredProvider[]> {
  return fanOut(rootCwd, (cwd) => listConfiguredProviders(cwd, env))
}

export function composeModelList(
  rootCwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ComposeListResult<AgentModelListing> {
  return fanOut(rootCwd, (cwd) => ({ profiles: listModelProfiles(cwd, env), overrides: listModelOverrides(cwd) }))
}

// Per-agent failures land as `AgentResult` so one unreadable agent folder
// doesn't hide the rest of the fleet.
function fanOut<T>(rootCwd: string, read: (cwd: string) => T): ComposeListResult<T> {
  const agents = discoverAgents(rootCwd)
  const results = agents.map((agent): AgentResult<T> => {
    try {
      return { name: agent.name, ok: true, data: read(agent.cwd) }
    } catch (error) {
      return { name: agent.name, ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  })
  return { rootCwd, agents, results }
}
