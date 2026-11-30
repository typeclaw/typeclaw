import type { TunnelManager } from './manager'
import type { TunnelState } from './types'

// The container's running tunnel manager, for in-process runtime code that
// needs a tunnel's current public URL and health at call time (quick-tunnel
// URLs rotate on every restart, so a boot-time snapshot would go stale).
let active: Pick<TunnelManager, 'snapshot' | 'use'> | undefined

export function setActiveTunnelManager(manager: Pick<TunnelManager, 'snapshot' | 'use'> | undefined): void {
  active = manager
}

export function activeTunnelState(tunnelName: string): TunnelState | null {
  return active?.snapshot().find((state) => state.name === tunnelName) ?? null
}

// Starts an on-demand tunnel on first use and waits briefly for its URL.
export async function useActiveTunnel(tunnelName: string, signal?: AbortSignal): Promise<TunnelState | null> {
  return (await active?.use(tunnelName, signal)) ?? null
}
