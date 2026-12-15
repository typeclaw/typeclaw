import { todoKey, type Todo, type TodoList } from './todo/store'
import { defuseRuntimeMarkers } from './tools/runtime-notice'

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
//   - completion (`experimental.reflectionInAction`): an item seen open during the
//     request was completed or cancelled. Claiming done is where agents overclaim, and the
//     policy closes items before the final reply, so this is the last point a
//     reminder can still change that reply. Tracked as open items disappearing
//     rather than completed rows appearing, because todo_write clears a list
//     whose last item it completes; read from the store, so codemode writes
//     count. The reminder quotes the request the item was first seen open in,
//     not the current one: in a multi-party thread the current message is often
//     someone's acknowledgement, which says nothing about whether the item holds.
//   - dropped (`experimental.reflectionInAction`): an item seen open left the list
//     without being completed or cancelled, because a full-replace todo_write
//     left it out. Agents rewrite the list for each new request, and an item
//     still owed from an earlier one vanishes silently; this asks whether it
//     is.
//
// Feedback (`experimental.reflectionInAction`): the requester's next message is
// the feedback on what was closed since their last one ("you only thanked
// them?"). When items were closed, `reset` returns a check for the next
// request's prompt: what was closed, what the agent last said (a skip_response
// says nothing, so the delivery before it is quoted), and whether this message
// says it is not done yet. It rides the user prompt, so it costs no
// extra call and does not count against the per-request budget.
//   - delivery (`experimental.obsessiveTodo`): a review or message lands while
//     todos are still open, so items whose outcome already holds get closed
//     before the turn ends. A channel_reply does not count: a terminal one ends
//     the run, and one that keeps the turn going is usually an acknowledgement
//     sent before the work it announces. Nor does skip_response: it ends the
//     turn silently, and a reminder after it only buys an extra model call that
//     answers NO_REPLY.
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
//
// The request, delivered text, todo contents, and error lines are untrusted, so
// every excerpt is neutralized before it is quoted inside the reminder: runtime
// markers are defused as inbound rendering does, and tag openers are escaped so
// only the renderer can open or close the <system-reminder>.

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
  // True where the agent answers in plain assistant text (the TUI) rather than
  // through a delivery tool, so its final text counts as what it delivered.
  answersInText?: boolean
  // Must enqueue synchronously; see the note above.
  deliver: (text: string) => void
}

export type ReflectionHandle = {
  // Starts a new request; `request` is the requester's message, shown back to
  // the agent as what was asked. Returns the feedback check to append to this
  // request's prompt, or null; pass `feedback: false` when the message is not
  // from a human (a peer bot's message is not feedback on the agent's work).
  reset: (request?: string, options?: { feedback?: boolean }) => string | null
  dispose: () => void
}

type Ledger = {
  request: string
  // Items seen open so far in this request (key to content), or null when the
  // completion check is off or the session has no todo scope.
  openSeen: Map<string, string> | null
  // Items that were open in this request and no longer are.
  closed: Map<string, string>
  // The request each open item was first seen open in (key to request text),
  // carried across requests while the item stays open.
  origins: Map<string, string>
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
  firedCompletion: boolean
  firedDropped: boolean
  firedNoOutcome: boolean
}

type Trigger =
  | { kind: 'delivery' }
  | { kind: 'repeated-failure'; signature: string }
  | { kind: 'completion'; items: ClosedItem[] }
  | { kind: 'dropped'; items: ClosedItem[] }
  | { kind: 'no-outcome' }

type ToolEnd = { toolName: string; result: unknown; isError: boolean }

// `asked` is the request the item was first seen open in, when known.
type ClosedItem = { content: string; asked: string | undefined }

export function attachReflection(events: ReflectionEvents, options: ReflectionOptions): ReflectionHandle {
  const now = options.now ?? Date.now
  let ledger = emptyLedger(now(), '', null)
  let queued: string[] = []
  let batchEndsRun = false

  const unsubscribe = events.subscribe((raw) => {
    const event = raw as { type?: unknown; toolName?: unknown; result?: unknown; isError?: unknown; message?: unknown }
    if (event.type === 'message_end' && options.answersInText === true) {
      const answer = assistantText(event.message)
      if (answer.length > 0) ledger.delivered.push(`answer "${excerpt(answer, MAX_SAID_CHARS)}"`)
      return
    }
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
    const reflectionInAction = options.reflectionInAction()
    let list: TodoList | null | undefined
    const readList = (): TodoList | null => (list === undefined ? (list = readTodosOrNull()) : list)
    if (reflectionInAction && ledger.openSeen !== null) {
      const { closed, dropped } = trackClosed(ledger, readList(), submittedClosed(end))
      if (closed.length > 0) {
        // A closed item is an outcome this request recorded, even when the
        // writer cleared the list it was on, and it outranks the other checks.
        ledger.firedNoOutcome = true
        if (!ledger.firedCompletion) candidates.unshift({ kind: 'completion', items: closed })
      }
      // An item that left the list without being closed is work that may still
      // be owed, so it outranks even a closure.
      if (dropped.length > 0 && !ledger.firedDropped) candidates.unshift({ kind: 'dropped', items: dropped })
    }
    if (candidates.length === 0 || ledger.fired >= MAX_REFLECTIONS_PER_REQUEST) return
    const obsessiveTodo = options.obsessiveTodo()
    const enabled = candidates.filter((candidate) => {
      if (candidate.kind === 'repeated-failure') return reflectionInAction && !ledger.firedFailure
      if (candidate.kind === 'completion' || candidate.kind === 'dropped') return reflectionInAction
      if (candidate.kind === 'delivery') return obsessiveTodo && !ledger.firedDelivery
      return obsessiveTodo && !ledger.firedNoOutcome
    })
    if (enabled.length === 0) return
    const open = openTodos(readList()?.todos ?? [])
    const trigger = enabled.find((candidate) => {
      if (candidate.kind === 'delivery') return open.length > 0
      if (candidate.kind === 'repeated-failure') return true
      if (candidate.kind === 'completion' || candidate.kind === 'dropped') return true
      // A clear also stamps the store, so only a list with items counts as an
      // outcome written this request; once seen, later calls skip the read.
      const current = readList()
      if (current?.updatedAt != null && current.updatedAt >= ledger.startedAt && current.todos.length > 0) {
        ledger.firedNoOutcome = true
        return false
      }
      return current !== null
    })
    if (trigger === undefined) return
    if (trigger.kind === 'delivery') ledger.firedDelivery = true
    else if (trigger.kind === 'repeated-failure') ledger.firedFailure = true
    else if (trigger.kind === 'completion') ledger.firedCompletion = true
    else if (trigger.kind === 'dropped') ledger.firedDropped = true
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
    const failure = failureReason(end)
    if (failure !== null) {
      const signature = excerpt(`${end.toolName}: ${failure.replace(/\d+/g, '#')}`, MAX_SIGNATURE_CHARS)
      const count = (ledger.failures.get(signature) ?? 0) + 1
      ledger.failures.set(signature, count)
      if (count === 2) candidates.push({ kind: 'repeated-failure', signature })
    } else {
      if (end.toolName === 'subagent_output') ledger.subagentResults += 1
      if (end.toolName === 'channel_handoff') ledger.handoffs += 1
      const delivery = deliveryOf(end)
      if (delivery !== null) {
        ledger.delivered.push(delivery)
        if (end.toolName !== 'channel_reply' && end.toolName !== 'skip_response') candidates.push({ kind: 'delivery' })
      }
    }
    if (isWork && ledger.workCalls >= NO_OUTCOME_WORK_CALLS) candidates.push({ kind: 'no-outcome' })
    return candidates
  }

  return {
    reset: (request, resetOptions) => {
      const previous = ledger
      const list = options.reflectionInAction() ? readTodosOrNull() : null
      // A closure written after the last tool result (codemode at the end of a
      // turn) is only seen here.
      trackClosed(previous, list)
      ledger = emptyLedger(now(), request === undefined ? '' : excerpt(request, MAX_REQUEST_CHARS), openItems(list))
      for (const key of ledger.openSeen?.keys() ?? []) {
        const origin = previous.origins.get(key)
        if (origin !== undefined) ledger.origins.set(key, origin)
      }
      if (resetOptions?.feedback === false || ledger.openSeen === null) return null
      const closed = [...previous.closed.values()]
      const lastSaid = previous.delivered.findLast((delivery) => delivery !== 'skip_response')
      return closed.length === 0 ? null : renderFeedback(closed, lastSaid)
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
  // A dropped item may be older than this request, so it is quoted only with
  // the request it is known to come from, never attributed to the current one.
  const asked =
    trigger.kind === 'completion'
      ? askedFor(trigger.items, ledger.request)
      : trigger.kind === 'dropped'
        ? askedFor(trigger.items, '')
        : ledger.request.length > 0
          ? [`Asked: "${ledger.request}"`]
          : []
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
    .map((todo) => `[${todo.status}] ${excerpt(todo.content, MAX_TODO_CHARS)}`)
  const more =
    present.openTodos.length > MAX_LISTED_TODOS ? `; +${present.openTodos.length - MAX_LISTED_TODOS} more` : ''
  const open = todoLines.length > 0 ? `${todoLines.join('; ')}${more}` : 'none'
  const running = present.running.length > 0 ? present.running.join(', ') : 'nothing'
  return [
    '<system-reminder>',
    `Reflect. ${moment}`,
    ...asked,
    `This request: ${done}`,
    `Open: ${open}. Running: ${running}.`,
    `Check: ${check}`,
    ...move,
    'Keep this check to yourself and carry on.',
    '</system-reminder>',
  ].join('\n')
}

export function renderFeedback(closed: readonly string[], lastDelivered: string | undefined): string {
  const items = closed.map((item) => `"${excerpt(item, MAX_TODO_CHARS)}"`).join(', ')
  return [
    '<system-reminder>',
    `Reflect. Since the requester's last message you closed ${items}.`,
    ...(lastDelivered === undefined ? [] : [`You last delivered: ${lastDelivered}.`]),
    'Check: does this new message say it is not done yet?',
    'Move: if it does, reopen it with todo_write and take the next step now; if not, carry on.',
    'Keep this check to yourself.',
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
    case 'completion': {
      const items = quoteItems(trigger.items)
      return {
        moment: `You closed ${items}.`,
        check:
          'is the outcome this item names true in the world now (published, sent, posted, fixed), or does only the reply that delivers it remain? Partial progress, a hand-off, or waiting on someone else does not make it true.',
        move: [
          'Move:',
          '- It is true, or only the reply that delivers it remains: carry on with that reply.',
          '- It is not, and you can take the next step: reopen it with todo_write and take that step now.',
          '- It is not, and only someone else can move it: reopen it with todo_write, naming what it waits on, then reply.',
          '- You cancelled it because the requester called it off: carry on; do not reopen it.',
        ],
      }
    }
    case 'dropped': {
      const items = quoteItems(trigger.items)
      return {
        moment: `${items} ${trigger.items.length === 1 ? 'is' : 'are'} no longer on your todo list, and you did not complete or cancel ${trigger.items.length === 1 ? 'it' : 'them'}.`,
        check: 'is its outcome still owed?',
        move: [
          'Move:',
          '- Done, called off, superseded, or already covered by another item: do not recreate it.',
          '- Still owed: restore it with todo_write, keeping the rest of the current list, then take the next available step now, or keep it pending with what it waits on.',
        ],
      }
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

// One `Asked` line per request the closed items came from, so items closed
// together but opened for different requests are each checked against their own.
function askedFor(items: readonly ClosedItem[], current: string): string[] {
  const groups = new Map<string, ClosedItem[]>()
  for (const item of items) {
    const request = item.asked ?? current
    groups.set(request, [...(groups.get(request) ?? []), item])
  }
  const lines = [...groups].filter(([request]) => request.length > 0)
  if (groups.size === 1) return lines.map(([request]) => `Asked: "${request}"`)
  return lines.map(([request, group]) => `Asked for ${quoteItems(group)}: "${request}"`)
}

function quoteItems(items: readonly ClosedItem[]): string {
  return items.map((item) => `"${excerpt(item.content, MAX_TODO_CHARS)}"`).join(', ')
}

function emptyLedger(startedAt: number, request: string, openSeen: Map<string, string> | null): Ledger {
  return {
    request,
    openSeen,
    closed: new Map(),
    origins: new Map(),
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
    firedCompletion: false,
    firedDropped: false,
    firedNoOutcome: false,
  }
}

function openItems(list: TodoList | null): Map<string, string> | null {
  if (list === null) return null
  return new Map(openTodos(list.todos).map((todo) => [todoKey(todo), todo.content]))
}

// Sorts items that were open and no longer are into closed and dropped, adds
// newly open ones to `openSeen` with this request as their origin, and returns
// both with the request each came from. Only closed items enter `closed`, which
// feeds the next request's feedback check.
//
// An item is closed when the list still holds it as completed or cancelled, or
// when the write that removed it marked it so (`submitted`: that write's
// completed and cancelled keys; a write that finishes its last item clears the
// list). With no such write in view (codemode, a store read between tool
// results, `todo_clear`), an emptied list counts as closed. Otherwise the item
// was left out of a rewrite: dropped.
function trackClosed(
  ledger: Ledger,
  list: TodoList | null,
  submitted?: ReadonlySet<string>,
): { closed: ClosedItem[]; dropped: ClosedItem[] } {
  const openNow = openItems(list)
  const closed: ClosedItem[] = []
  const dropped: ClosedItem[] = []
  if (ledger.openSeen === null || list === null || openNow === null) return { closed, dropped }
  const present = new Set(list.todos.map(todoKey))
  for (const [key, content] of ledger.openSeen) {
    if (openNow.has(key)) continue
    ledger.openSeen.delete(key)
    const item = { content, asked: ledger.origins.get(key) }
    const wasClosed = present.has(key) || (submitted ? submitted.has(key) : list.todos.length === 0)
    if (wasClosed) {
      ledger.closed.set(key, content)
      closed.push(item)
    } else {
      // An item of unknown origin stays unknown: restoring it after this
      // reminder must not make it look newly opened for the current request.
      if (!ledger.origins.has(key)) ledger.origins.set(key, '')
      dropped.push(item)
    }
  }
  for (const [key, content] of openNow) {
    // Reopened: it is open work again, not a closure for the next feedback check.
    ledger.closed.delete(key)
    // Items already open when the ledger started have no known origin; only an
    // item newly seen open here was opened for this request.
    const newlyOpen = !ledger.openSeen.has(key) && !ledger.origins.has(key)
    if (newlyOpen && ledger.request.length > 0) ledger.origins.set(key, ledger.request)
    ledger.openSeen.set(key, content)
  }
  return { closed, dropped }
}

// The keys a successful todo_write marked completed or cancelled, or undefined
// for any other result.
function submittedClosed(end: ToolEnd): ReadonlySet<string> | undefined {
  if (end.toolName !== 'todo_write' || end.isError) return undefined
  const { closed } = details(end)
  return Array.isArray(closed) ? new Set(closed.filter((key): key is string => typeof key === 'string')) : undefined
}

function openTodos(todos: readonly Todo[]): Todo[] {
  return todos.filter((todo) => todo.status !== 'completed' && todo.status !== 'cancelled')
}

// What a successful delivery tool landed, from its own receipt rather than its
// input: a channel send reports the text it posted, and a send that posted
// nothing (resolving an already-resolved review thread) is not a delivery.
function deliveryOf(end: ToolEnd): string | null {
  if (!DELIVERY_TOOLS.has(end.toolName)) return null
  const { state, delivered } = details(end)
  if (end.toolName === 'channel_reply' || end.toolName === 'channel_send') {
    if (typeof delivered !== 'string') return null
    return delivered.trim().length > 0 ? `${end.toolName} "${excerpt(delivered, MAX_SAID_CHARS)}"` : end.toolName
  }
  return end.toolName === 'post_github_review' && typeof state === 'string'
    ? `${end.toolName} (${state})`
    : end.toolName
}

function assistantText(message: unknown): string {
  const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown }
  if (role !== 'assistant' || !Array.isArray(content)) return ''
  return content
    .filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ')
    .trim()
}

function details(end: ToolEnd): {
  ok?: unknown
  error?: unknown
  continue_after_reply?: unknown
  state?: unknown
  delivered?: unknown
  closed?: unknown
} {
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
  // Collapse first: neutralizing first would miss a marker split by a newline
  // that the collapse then rejoins.
  return truncate(neutralize(text.replace(/\s+/g, ' ').trim()), max)
}

function neutralize(text: string): string {
  return defuseRuntimeMarkers(text).replace(/<(?=\/?[a-z])/gi, '&lt;')
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
