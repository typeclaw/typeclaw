export const DEFAULT_MAX_OUTPUT_TOKENS = 32_000

// The output cap every session request sends when the caller set none.
// Undefined leaves the provider's own default in place.
// Codex requests carry it too, as `max_output_tokens`, since pi 1.11.0; pi 1.5.2
// dropped it there, so ChatGPT-plan replies ran uncapped. Reasoning tokens count
// toward it.
export function defaultOutputAllowance(model: { maxTokens: number }): number | undefined {
  return model.maxTokens > 0 ? Math.min(model.maxTokens, DEFAULT_MAX_OUTPUT_TOKENS) : undefined
}
