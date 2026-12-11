import type { Todo, TodoList } from './todo/store'

// Reflection in action: at action boundaries the
// runtime pauses the agent with what it and its team did in this request (past),
// what is happening now (present), and asks what happens if it keeps going and
// which other options it has (future). The runtime fills in past and present
// from its own evidence so a model that lost track still sees the real state;
// the model only answers the future and acts on it.
//
// Triggers, each at most once per request:
//   - delivery (`experimental.reflectionInAction` or `obsessiveTodo`): a review, message,
//     or skip_response lands while todos are still open. Agents that post their
//     result and end the turn leave items open; the moment of delivery is when
//     closing them costs one call instead of a turn.
//   - repeated failure (`experimental.reflectionInAction`): the same tool fails the same
//     way twice. The loop guard keys on identical arguments, so a model rewording
//     a refused command is invisible to it; this keys on the error instead.
//   - no outcome (`experimental.obsessiveTodo`): the third work call of a request
//     with no todo written since the request began. The policy asks for the todo
//     before work starts, but some models follow it only half the time; agents
//     often look before they write, so the first call is too early to tell.
//
// Reminders are queued while a tool batch runs and handed to pi's steering queue
// at `turn_end`, which pi emits before it polls that queue for the next model
// call. A batch with a terminal channel_reply drops them: the run ends there and
// a queued reminder would surface in the next request. Everything is synchronous
// for the same reason, including the todo read.

export const MAX_REFLECTIONS_PER_REQUEST = 2
export const NO_OUTCOME_WORK_CALLS = 3

const DELIVERY_TOOLS = new Set(['post_github_review', 'channel_send', 'channel_reply', 'skip_response'])
const TODO_TOOLS = new Set(['todo_write', 'todo_read', 'todo_clear'])
const MAX_LISTED_TODOS = 5
const MAX_TODO_CHARS = 100
const MAX_SIGNATURE_CHARS = 120
const MAX_REQUEST_CHARS = 200

export type ReflectionEvents = {
  subscribe: (listener: (event: unknown) => void) => () => void
}

export type ReflectionOptions = {
  // Read at every tool result, so a config reload applies to running sessions.
  reflectionInAction: () => boolean
  obsessiveTodo: () => boolean
  // The current list from the todo store, or null when the session has no todo
  // scope. Read from the store rather than tracked from tool events, so writes
  // that bypass the session's tool events (codemode) count too.
  readTodos: () => TodoList | null
  now?: () => number
  runningWork: () => readonly string[]
  // Must enqueue synchronously; see the note above.
  deliver: (text: string) => void
}

export type ReflectionHandle = {
  // Starts a new request; `request` is the requester's message, shown back to
  // the agent as what was asked.
  reset: (request?: string) => void
  dispose: () => void
}

type Ledger = {
  request: string
  toolCalls: number
  workCalls: number
  startedAt: number
  delivered: string[]
  subagentResults: number
  handoffs: number
  failures: Map<string, number>
  fired: number
  firedDelivery: boolean
  firedFailure: boolean
  firedNoOutcome: boolean
}

type Trigger = { kind: 'delivery' } | { kind: 'repeated-failure'; signature: string } | { kind: 'no-outcome' }

type ToolEnd = { toolName: string; result: unknown; isError: boolean }

export function attachReflection(events: ReflectionEvents, options: ReflectionOptions): ReflectionHandle {
  const now = options.now ?? Date.now
  let ledger = emptyLedger(now(), '')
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
    const candidates = record(end)
    if (candidates.length === 0 || ledger.fired >= MAX_REFLECTIONS_PER_REQUEST) return
    const reflectionInAction = options.reflectionInAction()
    const obsessiveTodo = options.obsessiveTodo()
    const enabled = candidates.filter((candidate) => {
      if (candidate.kind === 'delivery') return (reflectionInAction || obsessiveTodo) && !ledger.firedDelivery
      if (candidate.kind === 'repeated-failure') return reflectionInAction && !ledger.firedFailure
      return obsessiveTodo && !ledger.firedNoOutcome
    })
    if (enabled.length === 0) return
    const list = readTodosOrNull()
    const open = openTodos(list?.todos ?? [])
    const trigger = enabled.find((candidate) => {
      if (candidate.kind === 'delivery') return open.length > 0
      if (candidate.kind === 'repeated-failure') return true
      // A clear also stamps the store, so only a list with items counts as an
      // outcome written this request; once seen, later calls skip the read.
      if (list?.updatedAt != null && list.updatedAt >= ledger.startedAt && list.todos.length > 0) {
        ledger.firedNoOutcome = true
        return false
      }
      return list !== null
    })
    if (trigger === undefined) return
    if (trigger.kind === 'delivery') ledger.firedDelivery = true
    else if (trigger.kind === 'repeated-failure') ledger.firedFailure = true
    else ledger.firedNoOutcome = true
    ledger.fired += 1
    queued.push(renderReflection(trigger, ledger, { openTodos: open, running: options.runningWork() }, obsessiveTodo))
  })

  // This path only adds a reminder, often after a message has already landed,
  // so an unreadable list skips the reminder instead of failing the run.
  function readTodosOrNull(): TodoList | null {
    try {
      return options.readTodos()
    } catch {
      return null
    }
  }

  // Every trigger this result makes eligible, most specific first; the caller
  // takes the first one whose flag is on.
  function record(end: ToolEnd): Trigger[] {
    const candidates: Trigger[] = []
    if (!TODO_TOOLS.has(end.toolName)) ledger.toolCalls += 1
    const isWork = !TODO_TOOLS.has(end.toolName) && !DELIVERY_TOOLS.has(end.toolName) && !end.toolName.startsWith('__')
    if (isWork) ledger.workCalls += 1
    const failure = failureReason(end)
    if (failure !== null) {
      const signature = truncate(`${end.toolName}: ${failure.replace(/\d+/g, '#')}`, MAX_SIGNATURE_CHARS)
      const count = (ledger.failures.get(signature) ?? 0) + 1
      ledger.failures.set(signature, count)
      if (count === 2) candidates.push({ kind: 'repeated-failure', signature })
    } else {
      if (end.toolName === 'subagent_output') ledger.subagentResults += 1
      if (end.toolName === 'channel_handoff') ledger.handoffs += 1
      if (DELIVERY_TOOLS.has(end.toolName)) {
        ledger.delivered.push(deliveryLabel(end))
        candidates.push({ kind: 'delivery' })
      }
    }
    if (isWork && ledger.workCalls >= NO_OUTCOME_WORK_CALLS) candidates.push({ kind: 'no-outcome' })
    return candidates
  }

  return {
    reset: (request) => {
      ledger = emptyLedger(now(), request === undefined ? '' : excerpt(request, MAX_REQUEST_CHARS))
    },
    dispose: unsubscribe,
  }
}

export function renderReflection(
  trigger: Trigger,
  ledger: Pick<Ledger, 'request' | 'toolCalls' | 'delivered' | 'subagentResults' | 'handoffs' | 'failures'>,
  present: { openTodos: readonly Todo[]; running: readonly string[] },
  obsessiveTodo = false,
): string {
  const moment =
    trigger.kind === 'delivery'
      ? 'You just delivered output while todo items are still open.'
      : trigger.kind === 'repeated-failure'
        ? `The same failure happened twice: \`${trigger.signature}\`.`
        : 'You are working on this request without writing a todo for it.'
  const action =
    trigger.kind === 'no-outcome'
      ? present.openTodos.length > 0
        ? 'Act on it now: if no open item already covers this request, record the outcome the requester wants with todo_write, then keep working. Do not post this reflection.'
        : 'Act on it now: record the outcome the requester wants with todo_write, then keep working. Do not post this reflection.'
      : trigger.kind === 'delivery' && obsessiveTodo
        ? 'Act on it now: with todo_write, complete or cancel every item whose outcome already holds before you end the turn, and keep the rest open only for work that truly remains. Do not post this reflection.'
        : 'Decide, then act on it: record the decision with todo_write (complete or cancel items whose outcome already holds, add the changed plan), change your approach, or keep working. Do not post this reflection.'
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
    ...(ledger.request.length > 0 ? [`Asked: "${ledger.request}"`] : []),
    `Past (what you and your team did in this request): ${past}`,
    `Present (what you and your team are doing now): ${presentLines}`,
    'Future: if you keep going this way, what happens? What other options do you and your team have?',
    action,
    '</system-reminder>',
  ].join('\n')
}

function emptyLedger(startedAt: number, request: string): Ledger {
  return {
    request,
    toolCalls: 0,
    workCalls: 0,
    startedAt,
    delivered: [],
    subagentResults: 0,
    handoffs: 0,
    failures: new Map(),
    fired: 0,
    firedDelivery: false,
    firedFailure: false,
    firedNoOutcome: false,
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

function excerpt(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max)
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
