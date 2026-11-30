import type { TunnelManager } from './manager'
import type { TunnelState } from './types'

// The container's running tunnel manager, for in-process runtime code that
// needs a tunnel's current public URL and health at call time (quick-tunnel
// URLs rotate on every restart, so a boot-time snapshot would go stale).
let active: Pick<TunnelManager, 'snapshot'> | undefined

export function setActiveTunnelManager(manager: Pick<TunnelManager, 'snapshot'> | undefined): void {
  active = manager
}

export function activeTunnelState(tunnelName: string): TunnelState | null {
  return active?.snapshot().find((state) => state.name === tunnelName) ?? null
}
