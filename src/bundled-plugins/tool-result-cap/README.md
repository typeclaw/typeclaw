# typeclaw-plugin-tool-result-cap

The bundled tool-result-cap plugin. Caps the size of `tool.after` results before they get persisted to the session JSONL, so a single oversized tool output cannot bloat the transcript and force the full payload to round-trip to the LLM on every subsequent turn.

This plugin is **auto-loaded** by every TypeClaw agent. There is no `plugins[]` entry to add and no opt-out short of `tool-result-cap.enabled: false`. To configure it, add a `tool-result-cap` block to `typeclaw.json`.

## Why it exists

`pi-coding-agent`'s built-in tools occasionally return very large payloads that the model only needed once. Two empirically observed cases:

1. **`read` on an image file** returns the base64-encoded image inline (e.g. `{type:"image", data:"<3.2MB of base64>"}`). The model uses it on the turn it was asked for, then sees the same 3.2MB of base64 as conversation context on every subsequent prompt — until compaction fires (which is token-driven, not byte-driven, so a single fat blob may sit in context for many turns before compaction is triggered).
2. **`web_fetch` on a binary URL** (PNG, ZIP, etc.) receives the raw response body, treats it as text, and stores raw binary as a JSON-encoded string. Same effect: 100KB+ of mojibake sits in the transcript permanently. (Historical: this predates `web_fetch`'s own per-strategy `OUTPUT_CAPS`, which now bound its text output to ≤200KB regardless — see the `web_fetch` text exemption below.)

The result is a session JSONL file that's tens of megabytes on disk but mostly one or two giant tool results, plus 3-minute first-prompt latencies after container restart because the full transcript gets re-shipped to the LLM as context.

`tool-result-cap` registers a `tool.after` hook that inspects every tool's result and, in place, replaces oversized image/text parts with a short placeholder before pi-coding-agent appends the entry to the JSONL. The cap happens at the wire-format level, so the bloat never reaches disk or the LLM in the first place.

For sessions that already contain oversized tool results from before this plugin was active (or before its limits were tightened), the **channel session factory also runs the same cap policy at rehydrate time**: just before `SessionManager.open(path)` reads the JSONL, the file is scanned for oversized `toolResult` entries and those entries are rewritten in place. The pass is idempotent and skipped entirely when `tool-result-cap.enabled` is `false`. **`typeclaw restart` is therefore the single user-facing recovery action for a poisoned channel session** — no scrubber subcommand, no manual surgery on `channels/sessions.json`.

## Config

```json
{
  "tool-result-cap": {
    "enabled": true,
    "imageMaxBytes": 262144,
    "textMaxBytes": 32768,
    "exemptTools": []
  }
}
```

| Field                           | Default  | Effect                                                                                                                                                                                                                                                                                   |
| ------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool-result-cap.enabled`       | `true`   | Master switch. When `false`, the plugin returns no hooks at all and tool results pass through untouched.                                                                                                                                                                                 |
| `tool-result-cap.imageMaxBytes` | `262144` | Maximum size (in bytes of the base64 string, not the decoded binary) for any `{type:"image"}` part in a tool result. Parts above this are replaced with a short text placeholder naming the original mime type and size. Default is ~256KB of base64 ≈ ~190KB of binary. Minimum `1024`. |
| `tool-result-cap.textMaxBytes`  | `32768`  | Maximum length (in characters) for any `{type:"text"}` part. Parts above this are spilled to a session file (see below). `bash` and `read` use `min(textMaxBytes, 10240)`. Default is ~32KB ≈ ~8K tokens. Minimum `1024`.                                                                |
| `tool-result-cap.exemptTools`   | `[]`     | List of tool names to skip entirely. Use when a specific tool genuinely needs to return large payloads and you can absorb the per-turn cost.                                                                                                                                             |

All fields are **restart-required** — the plugin reads them once at boot.

## How it works

The plugin registers a `tool.after` hook, plus a `tool.before` hook that only notes `read` calls on a spill file. The `tool.after` hook receives `event.result: ToolResult` by reference, walks `result.content`, and replaces each `ContentPart` in place when it exceeds its corresponding threshold. Mutation order is unspecified across plugins, but because the wrapper in `src/agent/plugin-tools.ts` reads the same `hookResult.content` reference after the hook chain finishes, mutations are seen by pi-coding-agent and persisted to JSONL.

The cap is per-part, not per-result, so a result with one small text part and one giant image is partly preserved (small text untouched, image elided).

## Spilling oversized text

When a text part is over the cap, the hook writes the full text to `/tmp/tool-results/<sha256-prefix>.txt` and replaces the part with the head (about three quarters of the budget), a notice naming the file and how to read it (`read` with offset/limit, `grep`, or a character range in bash such as `tail -c +N | head -c M` for a long single line, which `read` returns whole), and the tail. The whole replacement fits in the cap, so a second pass leaves it alone.

- **Where the file lives.** `/tmp` is the session's scratch dir (`src/sandbox/session-tmp.ts`) in every layer the model reaches: bwrap binds it over `/tmp` for bash, and the file tools redirect `/tmp` paths to it. It is outside the agent folder, so no canonical secret mask covers it, and it is removed with the scratch dir (session release, the hourly sweep, the boot sweep). A channel session evicted after 30 idle minutes, or a restart, therefore drops the file; the head and tail stay in the transcript.
- **Transcript readers.** The spilled part's original text, up to `textMaxBytes` (what the transcript held before spilling), is kept in `details.toolResultCapSpilledText` keyed by part index. Pi never sends `details` to the provider, so it costs no replay tokens. The memory logger's view (`src/bundled-plugins/memory/transcript-view.ts`) reads that original in place of the preview, so its full-record reader recovers the omitted middle after the session's scratch dir is gone.
- **Failed calls.** A thrown result (`event.isError`, such as a nonzero bash exit) is stored from its text alone and loses `details`, so it is not spilled: it keeps the configured `textMaxBytes`, head only, as before this plugin spilled anything.
- **Links.** Sandboxed bash can write the scratch dir, but the hook writes outside bwrap. On Linux the spill dir is opened with the anchored no-follow walk (`createAndOpenAnchoredDirectory`), the text goes to a fresh random temp file created with `O_EXCL | O_NOFOLLOW`, and a rename publishes it under the hash name. A link planted at the dir makes the write fail (head-only fallback); a link planted at the file is replaced by the rename, never written through.
- **Redaction.** The hook runs after `typevault` and `secret-redaction`, so the file holds the already-redacted text, never more than the model would have seen.
- **No loops.** File names are content hashes, so spilling identical text (a `cat` of a spill file) reuses the file. A `read` whose path is under `/tmp/tool-results/` is never spilled again and uses `textMaxBytes` rather than the lower bash/read cap, so a session with `read` but no bash (the memory logger, dreaming) still gets a single transcript line up to `textMaxBytes` back whole, as before spilling.
- **Fallback.** If the file cannot be written, the part keeps its head with the old elision marker and a `warn` line is logged.
- **Why 10240 for bash and read.** They are most of the replayed tool-result tokens. Over 14 days of production transcripts, 10240 characters spilled 13% of bash and 16% of read calls and cut their replay-weighted characters by about 37-39%. At 8192 the read spill rate rises to 22% (more follow-up reads) for about 7 more points.

The load-time JSONL pass (`capJsonlFileInPlace`) has no session scratch to write to, so it keeps the head-only truncation at `textMaxBytes`.

Placeholders carry the literal substring `tool-result-cap:` so future agents (or human operators inspecting a session) can grep for them and recognize that the original payload was intentionally elided rather than truncated by some other layer.

## The `web_fetch` text exemption

`web_fetch` is exempt from the **text** cap (but not the image cap), hardcoded in `cap-result.ts` via `TEXT_CAP_EXEMPT_TOOLS`. This is not user-configurable because it resolves a collision between two first-party caps:

- `web_fetch` has its own per-strategy `OUTPUT_CAPS` in `src/agent/tools/webfetch/types.ts` — `readability` is capped at 200KB, `raw` at 100KB, others between 50KB and 100KB — bounded above by a 5MB transport limit. These are deliberately tuned: `readability` gets a generous budget so a full article reaches the model.
- This plugin's flat `textMaxBytes` default (32KB) is smaller than every one of those, so without the exemption it would silently clip every `web_fetch` result to ~8K tokens, making the strategy caps meaningless. A `readability` fetch designed for 200KB would never deliver more than 32KB.

The exemption is **text-only**: `web_fetch` image parts still go through `imageMaxBytes`, so the binary/base64 transcript-bloat protection (case 2 above) is preserved. The tradeoff is that this plugin no longer provides a 32KB backstop for `web_fetch` text — that responsibility now belongs entirely to `web_fetch`'s own `capOutput()`. User-configured `exemptTools` is a separate, broader knob (skips _all_ capping, image included); the `web_fetch` text exemption is narrower and always on.

## What's not capped

- `details` on tool results (an opaque structured payload provider-specific to each tool — generally small, and mutating it risks breaking tool-specific telemetry).
- Tool calls themselves (`assistant` messages with `toolUse` content). These are bounded by the LLM's own output limits.
- User messages and system prompts.

## Ordering against other bundled plugins

Plugin hook order is the order plugins are listed in `src/run/bundled-plugins.ts`. `tool-result-cap` is registered **before** `guard` so guard's `tool.after` advice (the uncommitted-changes warning) appends to the already-capped content. This means a guard advice that fires on the same call sees a small text part and a placeholder, never the original oversized payload — keeping the advice text immediately legible in the JSONL.

## What it contributes

| Kind                 | Name                          | Notes                                                                                                                                                                                                                                                                                                                       |
| -------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hook                 | `tool.after`                  | Walks `event.result.content`, spills oversized text parts to a session file, and replaces oversized image parts, in place. Logs one `info` line per capped call, silent otherwise.                                                                                                                                          |
| Hook                 | `tool.before`                 | Notes `read` calls whose path is under `/tmp/tool-results/` so their results are never spilled again and keep `textMaxBytes`.                                                                                                                                                                                               |
| Load-time pass       | `capJsonlFileInPlace`         | Called by `src/run/channel-session-factory.ts` before `SessionManager.open(path)` on every channel-session rehydrate. Walks JSONL entries, applies the same `capToolResult` per `toolResult` message, and rewrites the file atomically (temp + rename) when any entry mutated. Idempotent; passes malformed lines verbatim. |
| Config-bridge helper | `resolveCapOptionsFromConfig` | Parses the `tool-result-cap` config block through the plugin's `configSchema` and returns the runtime `CapOptions` (or `null` when `enabled: false`). Lets non-plugin call sites share the same disable rule as the `tool.after` hook.                                                                                      |

## Tests

- `cap-result.test.ts` — pure-function unit tests for the capping logic (image replacement, text truncation, spill head/tail/path, spill fallback, mixed parts, exempt tools, empty results, in-place mutation invariant).
- `cap-jsonl.test.ts` — load-time pass: rewrite-on-mutation, no-write-when-clean, idempotency, exemptTools respected, non-toolResult entries preserved, malformed-line passthrough, missing-file safety, multi-entry batching, text truncation in JSONL form.
- `index.test.ts` — composition tests (config schema defaults and validation, hook registration, disabled-mode short-circuit, logging on cap, silence on no-op, spill file in session scratch, lower bash/read cap, no re-spill of spill-file reads, cleanup on scratch release, `resolveCapOptionsFromConfig` semantics).
