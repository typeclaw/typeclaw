// A nonFile operand path also covers every value nested under it, so one
// declaration can exempt an object whose keys are not known ahead of time, such
// as a ticket tool's per-database `properties`. Both file-operand enforcement
// points (the pinning scanner and the private-surface guard) match through this
// so they agree on which values are exempt.
export function isNonFileOperand(nonFile: Iterable<string> | undefined, operandPath: string): boolean {
  if (nonFile === undefined) return false
  for (const declared of nonFile) {
    if (operandPath === declared || operandPath.startsWith(`${declared}.`)) return true
  }
  return false
}
