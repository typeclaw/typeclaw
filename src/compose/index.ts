export { discoverAgents, type AgentEntry } from './discover'
export {
  composeDoctor,
  runCrossChecks,
  type ComposeDoctorAgent,
  type ComposeDoctorCrossCheck,
  type ComposeDoctorOptions,
  type ComposeDoctorReport,
} from './doctor'
export { composeModelList, composeProviderList, type AgentModelListing, type ComposeListResult } from './list'
export { colorFor, composeLogs, makeLinePrefixer, type ComposeLogsOptions, type ComposeLogsResult } from './logs'
export { composeStats, type AgentStatsEntry, type AgentStatsState, type ComposeStatsResult } from './stats'
export { composeStatus, type AgentRuntimeState, type AgentStatusEntry, type ComposeStatusResult } from './status'
export {
  composeRestart,
  type ComposeRestartEvent,
  type ComposeRestartOptions,
  type ComposeRestartResult,
  type RestartData,
} from './restart'
export {
  composeStart,
  type AgentResult,
  type ComposeStartEvent,
  type ComposeStartOptions,
  type ComposeStartResult,
  type StartSuccess,
} from './start'
export {
  composeStop,
  type ComposeStopEvent,
  type ComposeStopOptions,
  type ComposeStopResult,
  type StopSuccess,
} from './stop'
export { composeUsage, type ComposeUsageEvent, type ComposeUsageOptions, type ComposeUsageResult } from './usage'
