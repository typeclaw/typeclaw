import type { Todo } from './todo/store'

// Retrospect in action (`experimental.retrospect`): at two action boundaries the
// runtime pauses the agent with what it and its team did in this request (past),
// what is happening now (present), and asks what happens if it keeps going and
// which other options it has (future). The runtime fills in past and present
// from its own evidence so a model that lost track still sees the real state;
// the model only answers the future and acts on it.
//
// Triggers, each at most once per request:
//   - delivery: a review, message, or skip_response lands while todos are still
//     open. Agents that post their result and end the turn leave items open; the
//     moment of delivery is when closing them costs one call instead of a turn.
//   - repeated failure: the same tool fails the same way twice. The loop guard
//     keys on identical arguments, so a model rewording a refused command is
//     invisible to it; this keys on the error instead.
//
// Reminders are queued while a tool batch runs and handed to pi's steering queue
// at `turn_end`, which pi emits before it polls that queue for the next model
// call. A batch with a terminal channel_reply drops them: the run ends there and
// a queued reminder would surface in the next request. Everything is synchronous
// for the same reason, including the todo read.

export const MAX_RETROSPECTS_PER_REQUEST = 2

const DELIVERY_TOOLS = new Set(['post_github_review', 'channel_send', 'channel_reply', 'skip_response'])
const TODO_TOOLS = new Set(['todo_write', 'todo_read', 'todo_clear'])
const MAX_LISTED_TODOS = 5
const MAX_TODO_CHARS = 100
const MAX_SIGNATURE_CHARS = 120

export type RetrospectEvents = {
  subscribe: (listener: (event: unknown) => void) => () => void
}

export type RetrospectOptions = {
  // Read at every tool result, so a config reload applies to running sessions.
  enabled: () => boolean
  // The current list from the todo store, or null when the session has no todo
  // scope. Read from the store rather than tracked from tool events, so writes
  // that bypass the session's tool events (codemode) count too.
  readTodos: () => readonly Todo[] | null
  runningWork: () => readonly string[]
  // Must enqueue synchronously; see the note above.
  deliver: (text: string) => void
}

export type RetrospectHandle = {
  reset: () => void
  dispose: () => void
}

type Ledger = {
  toolCalls: number
  delivered: string[]
  subagentResults: number
  handoffs: number
  failures: Map<string, number>
  fired: number
  firedDelivery: boolean
  firedFailure: boolean
}

type Trigger = { kind: 'delivery' } | { kind: 'repeated-failure'; signature: string }

type ToolEnd = { toolName: string; result: unknown; isError: boolean }

export function attachRetrospect(events: RetrospectEvents, options: RetrospectOptions): RetrospectHandle {
  let ledger = emptyLedger()
  let queued: string[] = []
  let batchEndsRun = false

  const unsubscribe = events.subscribe((raw) => {
    const event = raw as { type?: unknown; toolName?: unknown; result?: unknown; isError?: unknown }
    if (event.type === 'turn_end') {
      if (!batchEndsRun) for (const text of queued) options.deliver(text)
      queued = []
      batchEndsRun = false
      return
    }
    if (event.type !== 'tool_execution_end' || typeof event.toolName !== 'string') return
    const end: ToolEnd = { toolName: event.toolName, result: event.result, isError: event.isError === true }
    if (endsRun(end)) batchEndsRun = true
    const trigger = record(end)
    if (trigger === null || !options.enabled() || ledger.fired >= MAX_RETROSPECTS_PER_REQUEST) return
    const todos = readTodosOrNull()
    if (trigger.kind === 'delivery') {
      if (ledger.firedDelivery || todos === null || openTodos(todos).length === 0) return
      ledger.firedDelivery = true
    } else {
      if (ledger.firedFailure) return
      ledger.firedFailure = true
    }
    ledger.fired += 1
    queued.push(
      renderRetrospect(trigger, ledger, { openTodos: openTodos(todos ?? []), running: options.runningWork() }),
    )
  })

  // This path only adds a reminder, often after a message has already landed,
  // so an unreadable list skips the reminder instead of failing the run.
  function readTodosOrNull(): readonly Todo[] | null {
    try {
      return options.readTodos()
    } catch {
      return null
    }
  }

  function record(end: ToolEnd): Trigger | null {
    if (!TODO_TOOLS.has(end.toolName)) ledger.toolCalls += 1
    const failure = failureReason(end)
    if (failure !== null) {
      const signature = truncate(`${end.toolName}: ${failure.replace(/\d+/g, '#')}`, MAX_SIGNATURE_CHARS)
      const count = (ledger.failures.get(signature) ?? 0) + 1
      ledger.failures.set(signature, count)
      return count === 2 ? { kind: 'repeated-failure', signature } : null
    }
    if (end.toolName === 'subagent_output') ledger.subagentResults += 1
    if (end.toolName === 'channel_handoff') ledger.handoffs += 1
    if (!DELIVERY_TOOLS.has(end.toolName)) return null
    ledger.delivered.push(deliveryLabel(end))
    return { kind: 'delivery' }
  }

  return {
    reset: () => {
      ledger = emptyLedger()
    },
    dispose: unsubscribe,
  }
}

export function renderRetrospect(
  trigger: Trigger,
  ledger: Pick<Ledger, 'toolCalls' | 'delivered' | 'subagentResults' | 'handoffs' | 'failures'>,
  present: { openTodos: readonly Todo[]; running: readonly string[] },
): string {
  const moment =
    trigger.kind === 'delivery'
      ? 'You just delivered output while todo items are still open.'
      : `The same failure happened twice: \`${trigger.signature}\`.`
  const past = [
    `${ledger.toolCalls} tool call(s) in this request.`,
    ledger.delivered.length > 0 ? `Delivered: ${ledger.delivered.join(', ')}.` : 'Nothing delivered yet.',
    ...(ledger.subagentResults > 0 ? [`Read ${ledger.subagentResults} subagent result(s).`] : []),
    ...(ledger.handoffs > 0 ? [`Handed off ${ledger.handoffs} time(s).`] : []),
    ...[...ledger.failures]
      .filter(([, count]) => count > 1)
      .map(([signature, count]) => `Failed ${count}x: \`${signature}\`.`),
  ].join(' ')
  const todoLines = present.openTodos
    .slice(0, MAX_LISTED_TODOS)
    .map((todo) => `[${todo.status}] ${truncate(todo.content, MAX_TODO_CHARS)}`)
  const more =
    present.openTodos.length > MAX_LISTED_TODOS ? `; +${present.openTodos.length - MAX_LISTED_TODOS} more` : ''
  const presentLines = [
    todoLines.length > 0 ? `Open todos: ${todoLines.join('; ')}${more}.` : 'Open todos: none.',
    present.running.length > 0
      ? `Still running: ${present.running.join(', ')}.`
      : 'Nothing you or your subagents started is still running.',
  ].join(' ')
  return [
    '<system-reminder>',
    `Retrospect. ${moment}`,
    `Past (what you and your team did in this request): ${past}`,
    `Present (what you and your team are doing now): ${presentLines}`,
    'Future: if you keep going this way, what happens? What other options do you and your team have?',
    'Decide, then act on it: record the decision with todo_write (complete or cancel items whose outcome already holds, add the changed plan), change your approach, or keep working. Do not post this reflection.',
    '</system-reminder>',
  ].join('\n')
}

function emptyLedger(): Ledger {
  return {
    toolCalls: 0,
    delivered: [],
    subagentResults: 0,
    handoffs: 0,
    failures: new Map(),
    fired: 0,
    firedDelivery: false,
    firedFailure: false,
  }
}

function openTodos(todos: readonly Todo[]): Todo[] {
  return todos.filter((todo) => todo.status !== 'completed' && todo.status !== 'cancelled')
}

function details(end: ToolEnd): { ok?: unknown; error?: unknown; continue_after_reply?: unknown; state?: unknown } {
  return (end.result as { details?: Record<string, unknown> } | undefined)?.details ?? {}
}

// Tools report failure either as an error result or as `details.ok === false`
// with a reason (channel_send, post_github_review); both count, keyed by reason.
function failureReason(end: ToolEnd): string | null {
  if (end.isError) return firstLine(end.result)
  const { ok, error } = details(end)
  if (ok !== false) return null
  return typeof error === 'string' ? error.split('\n')[0]!.trim() : firstLine(end.result)
}

// A terminal channel_reply ends the run after its batch.
function endsRun(end: ToolEnd): boolean {
  if (end.toolName !== 'channel_reply' || end.isError) return false
  const { ok, continue_after_reply: keepGoing } = details(end)
  return ok !== false && keepGoing !== true
}

function deliveryLabel(end: ToolEnd): string {
  const { state } = details(end)
  return end.toolName === 'post_github_review' && typeof state === 'string'
    ? `${end.toolName} (${state})`
    : end.toolName
}

function firstLine(result: unknown): string {
  const content = (result as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return ''
  for (const part of content) {
    const text = (part as { type?: unknown; text?: unknown } | null)?.text
    if ((part as { type?: unknown } | null)?.type === 'text' && typeof text === 'string') {
      return text.trim().split('\n')[0] ?? ''
    }
  }
  return ''
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
