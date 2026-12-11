import type { Todo, TodoList } from './todo/store'

// Reflection in action (Schön): a practitioner reflects while the action can
// still change the outcome, prompted by a surprise, and answers with an
// on-the-spot experiment. Here the runtime supplies the surprise and the facts
// (what was asked, what the agent said and did, what is open or running) from
// its own records, because models judge their own "done" poorly; the model
// checks one question against them and takes one concrete step.
//
// Triggers, each at most once per request:
//   - repeated failure (`experimental.reflectionInAction`): the same tool fails
//     the same way twice. The loop guard keys on identical arguments, so a model
//     rewording a refused command is invisible to it; this keys on the error.
//   - delivery (`experimental.obsessiveTodo`): a review, message, or
//     skip_response lands while todos are still open, so items whose outcome
//     already holds get closed before the turn ends. A channel_reply does not
//     count: a terminal one ends the run, and one that keeps the turn going is
//     usually an acknowledgement sent before the work it announces.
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
const MAX_SAID_CHARS = 150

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

type ToolEnd = { toolName: string; toolCallId?: string; result: unknown; isError: boolean }

export function attachReflection(events: ReflectionEvents, options: ReflectionOptions): ReflectionHandle {
  const now = options.now ?? Date.now
  let ledger = emptyLedger(now(), '')
  let queued: string[] = []
  let batchEndsRun = false
  // What each delivery said, keyed by tool call; the end event carries no args.
  const said = new Map<string, string>()

  const unsubscribe = events.subscribe((raw) => {
    const event = raw as {
      type?: unknown
      toolName?: unknown
      toolCallId?: unknown
      args?: unknown
      result?: unknown
      isError?: unknown
    }
    if (event.type === 'turn_end') {
      if (!batchEndsRun) for (const text of queued) options.deliver(text)
      queued = []
      batchEndsRun = false
      return
    }
    if (typeof event.toolName !== 'string') return
    if (event.type === 'tool_execution_start') {
      const text = deliveredText(event.toolName, event.args)
      if (text !== null && typeof event.toolCallId === 'string') said.set(event.toolCallId, text)
      return
    }
    if (event.type !== 'tool_execution_end') return
    const end: ToolEnd = {
      toolName: event.toolName,
      toolCallId: typeof event.toolCallId === 'string' ? event.toolCallId : undefined,
      result: event.result,
      isError: event.isError === true,
    }
    if (endsRun(end)) batchEndsRun = true
    const candidates = record(end)
    if (candidates.length === 0 || ledger.fired >= MAX_REFLECTIONS_PER_REQUEST) return
    const reflectionInAction = options.reflectionInAction()
    const obsessiveTodo = options.obsessiveTodo()
    const enabled = candidates.filter((candidate) => {
      if (candidate.kind === 'repeated-failure') return reflectionInAction && !ledger.firedFailure
      if (candidate.kind === 'delivery') return obsessiveTodo && !ledger.firedDelivery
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
    queued.push(renderReflection(trigger, ledger, { openTodos: open, running: options.runningWork() }))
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
    const text = end.toolCallId === undefined ? undefined : said.get(end.toolCallId)
    if (end.toolCallId !== undefined) said.delete(end.toolCallId)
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
        ledger.delivered.push(text === undefined ? deliveryLabel(end) : `${deliveryLabel(end)} "${text}"`)
        if (end.toolName !== 'channel_reply') candidates.push({ kind: 'delivery' })
      }
    }
    if (isWork && ledger.workCalls >= NO_OUTCOME_WORK_CALLS) candidates.push({ kind: 'no-outcome' })
    return candidates
  }

  return {
    reset: (request) => {
      ledger = emptyLedger(now(), request === undefined ? '' : excerpt(request, MAX_REQUEST_CHARS))
      said.clear()
    },
    dispose: unsubscribe,
  }
}

export function renderReflection(
  trigger: Trigger,
  ledger: Pick<Ledger, 'request' | 'toolCalls' | 'delivered' | 'subagentResults' | 'handoffs' | 'failures'>,
  present: { openTodos: readonly Todo[]; running: readonly string[] },
): string {
  const { moment, check, move } = framing(trigger, present.openTodos.length > 0)
  const done = [
    `${ledger.toolCalls} tool call(s).`,
    ledger.delivered.length > 0 ? `Delivered: ${ledger.delivered.join('; ')}.` : 'Nothing delivered yet.',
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
  const open = todoLines.length > 0 ? `${todoLines.join('; ')}${more}` : 'none'
  const running = present.running.length > 0 ? present.running.join(', ') : 'nothing'
  return [
    '<system-reminder>',
    `Reflect. ${moment}`,
    ...(ledger.request.length > 0 ? [`Asked: "${ledger.request}"`] : []),
    `This request: ${done}`,
    `Open: ${open}. Running: ${running}.`,
    `Check: ${check}`,
    ...move,
    'Keep this check to yourself and carry on.',
    '</system-reminder>',
  ].join('\n')
}

function framing(trigger: Trigger, hasOpen: boolean): { moment: string; check: string; move: string[] } {
  switch (trigger.kind) {
    case 'repeated-failure':
      return {
        moment: `\`${trigger.signature}\` failed twice the same way.`,
        check: 'what would have to be different for the next attempt to work?',
        move: ['Move: change the approach, or ask for what is missing. Do not retry it unchanged.'],
      }
    case 'delivery':
      return {
        moment: 'You delivered output while todo items are still open.',
        check: 'does what you delivered make an open item true for the requester?',
        move: [
          'Move, per item:',
          '- It does: complete it with todo_write before you end the turn.',
          '- It does not: keep it open and take the next step now, or name what blocks it in your reply.',
        ],
      }
    case 'no-outcome':
      return {
        moment: 'You are working on this request without a todo for it.',
        check: hasOpen
          ? 'does an open item already name the outcome this request wants?'
          : 'what outcome does the requester want from this request?',
        move: [
          hasOpen
            ? 'Move: if none does, record that outcome with todo_write; then keep working.'
            : 'Move: record that outcome with todo_write, then keep working.',
        ],
      }
  }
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

function deliveredText(toolName: string, args: unknown): string | null {
  if (!DELIVERY_TOOLS.has(toolName) || typeof args !== 'object' || args === null) return null
  const { text, body } = args as { text?: unknown; body?: unknown }
  const value = typeof text === 'string' ? text : typeof body === 'string' ? body : null
  return value === null || value.trim().length === 0 ? null : excerpt(value, MAX_SAID_CHARS)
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
