// A kernel binds a managed config's symlink target read-only only if the link
// existed when the kernel started. A bash call that turns typeclaw.json or
// cron.json into a link stops every live kernel before its managed-config
// recheck reads the file, so a write a kernel raced into the new target is
// guarded like a bash change, and the next cell starts with the target bound.
const stops = new Set<() => Promise<void>>()

export function trackLiveCodemodeKernel(stop: () => Promise<void>): () => void {
  stops.add(stop)
  return () => {
    stops.delete(stop)
  }
}

export async function stopLiveCodemodeKernels(): Promise<void> {
  await Promise.all([...stops].map((stop) => stop()))
}
