import { describe, expect, test } from 'bun:test'

import { Agent, type AgentTool } from '@earendil-works/pi-agent-core'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { Type } from 'typebox'

import {
  attachReflection,
  MAX_REFLECTIONS_PER_REQUEST,
  NO_OUTCOME_WORK_CALLS,
  type ReflectionOptions,
} from './reflection'
import type { Todo, TodoList } from './todo/store'

const OPEN: Todo[] = [{ content: 'PR #12 리뷰 제출', status: 'in_progress' }]

type End = { toolName: string; result: unknown; isError?: boolean }

function attached(overrides: Partial<ReflectionOptions> & { todos?: readonly Todo[] | null } = {}) {
  const listeners: Array<(event: unknown) => void> = []
  const delivered: string[] = []
  const clock = { value: 1000 }
  const initial = overrides.todos === undefined ? OPEN : overrides.todos
  const store: { list: TodoList | null } = { list: initial === null ? null : { todos: [...initial], updatedAt: 0 } }
  const handle = attachReflection(
    {
      subscribe(listener) {
        listeners.push(listener)
        return () => listeners.splice(listeners.indexOf(listener), 1)
      },
    },
    {
      reflectionInAction: () => true,
      obsessiveTodo: () => false,
      readTodos: () => store.list,
      now: () => clock.value,
      runningWork: () => [],
      deliver: (text) => delivered.push(text),
      ...overrides,
    },
  )
  const emit = (event: unknown) => {
    for (const listener of listeners) listener(event)
  }
  const batch = (...ends: End[]) => {
    for (const end of ends) emit({ type: 'tool_execution_end', isError: false, ...end })
    emit({ type: 'turn_end' })
  }
  const tool = (toolName: string, result: unknown, isError = false) => batch({ toolName, result, isError })
  return { delivered, store, clock, batch, tool, handle }
}

const ok = (details: Record<string, unknown> = { ok: true }) => ({ content: [{ type: 'text', text: 'done' }], details })
const failure = (text: string) => ({ content: [{ type: 'text', text }] })
const blocked = 'blocked: Allowed shape: a single bare `gh <cmd> -R owner/repo`'

describe('attachReflection: delivery', () => {
  test('a delivery while todos are open reminds with past, present, and future', () => {
    const { tool, delivered } = attached({ runningWork: () => ['reviewer subagent'] })

    tool('bash', ok())
    tool('post_github_review', ok({ ok: true, state: 'COMMENTED' }))

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('You just delivered output while todo items are still open.')
    expect(delivered[0]).toContain('Delivered: post_github_review (COMMENTED).')
    expect(delivered[0]).toContain('[in_progress] PR #12 리뷰 제출')
    expect(delivered[0]).toContain('Still running: reviewer subagent.')
    expect(delivered[0]).toContain('if you keep going this way, what happens?')
  })

  test('shows the request text as what was asked, whitespace collapsed', () => {
    const { tool, delivered, handle } = attached()

    handle.reset('  please   review\nPR #12  ')
    tool('post_github_review', ok())

    expect(delivered[0]).toContain('Asked: "please review PR #12"')
  })

  test('fires once per request even when the agent delivers again', () => {
    const { tool, delivered } = attached()

    tool('post_github_review', ok())
    tool('skip_response', ok())

    expect(delivered).toHaveLength(1)
  })

  test('reads the todo store at the moment of delivery, so writes made outside tool events count', () => {
    const { tool, delivered, store } = attached({ todos: [] })

    tool('channel_send', ok())
    expect(delivered).toHaveLength(0)

    store.list = { todos: [{ content: 'Deploy checked', status: 'pending' }], updatedAt: 0 }
    tool('skip_response', ok())
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('[pending] Deploy checked')
  })

  test('an item closed in the store without a tool event no longer counts as open', () => {
    const { tool, delivered, store } = attached()

    store.list = { todos: [{ content: 'PR #12 리뷰 제출', status: 'completed' }], updatedAt: 0 }
    tool('post_github_review', ok())

    expect(delivered).toHaveLength(0)
  })

  test('an unreadable todo list skips the reminder instead of failing the run', () => {
    const { tool, delivered } = attached({
      readTodos: () => {
        throw new Error('EACCES: permission denied')
      },
    })

    expect(() => tool('post_github_review', ok())).not.toThrow()
    expect(delivered).toHaveLength(0)
  })

  test('stays quiet when nothing is open or the session has no todo scope', () => {
    const closed = attached({ todos: [{ content: 'PR #12 리뷰 제출', status: 'completed' }] })
    closed.tool('post_github_review', ok())
    expect(closed.delivered).toHaveLength(0)

    const noScope = attached({ todos: null })
    noScope.tool('channel_send', ok())
    expect(noScope.delivered).toHaveLength(0)
  })

  test('a reply that keeps the turn going counts', () => {
    const { tool, delivered } = attached()

    tool('channel_reply', ok({ ok: true, continue_after_reply: true }))

    expect(delivered).toHaveLength(1)
  })
})

describe('attachReflection: a batch that ends the run', () => {
  test('a terminal reply drops every reminder its batch queued', () => {
    const { batch, delivered } = attached()

    batch(
      { toolName: 'bash', result: failure(blocked), isError: true },
      { toolName: 'channel_reply', result: ok({ ok: true }) },
      { toolName: 'channel_send', result: ok() },
      { toolName: 'bash', result: failure(blocked), isError: true },
    )

    expect(delivered).toHaveLength(0)
  })

  test('the next request delivers normally', () => {
    const { batch, tool, delivered, handle } = attached()

    batch({ toolName: 'channel_reply', result: ok({ ok: true }) })
    handle.reset()
    tool('channel_send', ok())

    expect(delivered).toHaveLength(1)
  })
})

describe('attachReflection: repeated failure', () => {
  test('fires on the second failure with the same signature, once per request', () => {
    const { tool, delivered } = attached({ todos: [] })

    tool('bash', failure(blocked), true)
    tool('bash', failure(blocked), true)
    tool('bash', failure(blocked), true)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('The same failure happened twice: `bash: blocked: Allowed shape')
    expect(delivered[0]).toContain('Open todos: none.')
  })

  test('numbers in the error do not make two failures different', () => {
    const { tool, delivered } = attached({ todos: [] })

    tool('read', failure('Offset 400 is beyond end of file (12 lines total)'), true)
    tool('read', failure('Offset 90 is beyond end of file (3 lines total)'), true)

    expect(delivered).toHaveLength(1)
  })

  test('a structured failure counts by its reason', () => {
    const { tool, delivered } = attached({ todos: [] })

    tool('channel_send', {
      content: [{ type: 'text', text: 'first wording' }],
      details: { ok: false, error: 'not a member' },
    })
    tool('channel_send', {
      content: [{ type: 'text', text: 'other wording' }],
      details: { ok: false, error: 'not a member' },
    })

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('`channel_send: not a member`')
  })

  test('a second kind of repeated failure does not use up the delivery reminder', () => {
    const { tool, delivered } = attached()

    for (const error of ['first error', 'first error', 'second error', 'second error'])
      tool('bash', failure(error), true)
    tool('post_github_review', ok())

    expect(delivered).toHaveLength(2)
    expect(delivered[1]).toContain('You just delivered output')
  })
})

describe('attachReflection: budget and flag', () => {
  test(`at most ${MAX_REFLECTIONS_PER_REQUEST} per request, and reset starts a new request`, () => {
    const { tool, delivered, handle } = attached()

    tool('post_github_review', ok())
    tool('bash', failure('x'), true)
    tool('bash', failure('x'), true)
    expect(delivered).toHaveLength(MAX_REFLECTIONS_PER_REQUEST)

    handle.reset()
    tool('channel_send', ok())
    expect(delivered).toHaveLength(MAX_REFLECTIONS_PER_REQUEST + 1)
  })

  test('the flag is read at each tool result, so turning it on applies mid-session', () => {
    let enabled = false
    const { tool, delivered } = attached({ reflectionInAction: () => enabled })

    tool('post_github_review', ok())
    expect(delivered).toHaveLength(0)

    enabled = true
    tool('channel_send', ok())
    expect(delivered).toHaveLength(1)
  })
})

describe('attachReflection: obsessiveTodo enforcement', () => {
  const obsessive = { reflectionInAction: () => false, obsessiveTodo: () => true }
  const work = (tool: (name: string, result: unknown, isError?: boolean) => void, calls: number) => {
    for (let call = 0; call < calls; call++) tool('read', ok())
  }

  test(`asks for the outcome at work call ${NO_OUTCOME_WORK_CALLS} when no todo was written this request`, () => {
    const { tool, delivered } = attached({ ...obsessive, todos: [] })

    work(tool, NO_OUTCOME_WORK_CALLS - 1)
    expect(delivered).toHaveLength(0)
    work(tool, 1)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('without writing a todo for it')
    expect(delivered[0]).toContain('record the outcome the requester wants with todo_write')
  })

  test('fires on the third call even when that call is a repeated failure', () => {
    const { tool, delivered } = attached({ ...obsessive, todos: [] })

    tool('read', ok())
    tool('bash', failure(blocked), true)
    tool('bash', failure(blocked), true)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('without writing a todo for it')
  })

  test('a write to the store during the request, however it was made, counts as the outcome', () => {
    const { tool, delivered, store, clock } = attached({ ...obsessive, todos: [] })

    clock.value = 2000
    tool('read', ok())
    store.list = { todos: [{ content: 'PR #12 reviewed', status: 'in_progress' }], updatedAt: 1500 }
    work(tool, NO_OUTCOME_WORK_CALLS)

    expect(delivered).toHaveLength(0)
  })

  test('clearing an old list at the start of a request is not an outcome', () => {
    const { tool, delivered, store, clock } = attached({ ...obsessive, todos: [] })

    clock.value = 2000
    store.list = { todos: [], updatedAt: 2000 }
    work(tool, NO_OUTCOME_WORK_CALLS)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('without writing a todo for it')
  })

  test('open items from earlier work do not silence it; the agent is asked whether they cover this request', () => {
    const { tool, delivered } = attached({ ...obsessive, todos: [{ content: 'Release 1.2', status: 'pending' }] })

    work(tool, NO_OUTCOME_WORK_CALLS)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('[pending] Release 1.2')
    expect(delivered[0]).toContain('if no open item already covers this request')
  })

  test('deliveries, replies, and todo tools are not work calls', () => {
    const { tool, delivered } = attached({ ...obsessive, todos: [] })

    tool('read', ok())
    tool('channel_reply', ok({ ok: true, continue_after_reply: true }))
    tool('todo_read', ok())
    tool('read', ok())

    expect(delivered).toHaveLength(0)
  })

  test('closes items at delivery without the reflectionInAction flag, before the turn ends', () => {
    const { tool, delivered } = attached(obsessive)

    tool('post_github_review', ok())

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('before you end the turn')
  })

  test('repeated failures stay a reflectionInAction-only trigger', () => {
    const { tool, delivered, store, clock } = attached(obsessive)

    clock.value = 2000
    store.list = { todos: OPEN, updatedAt: 2000 }
    tool('bash', failure('blocked: same'), true)
    tool('bash', failure('blocked: same'), true)

    expect(delivered).toHaveLength(0)
  })

  test('without either flag the todo store is never read', () => {
    let reads = 0
    const { tool, delivered } = attached({
      reflectionInAction: () => false,
      obsessiveTodo: () => false,
      readTodos: () => {
        reads++
        throw new Error('EACCES: permission denied')
      },
    })

    work(tool, NO_OUTCOME_WORK_CALLS + 2)
    tool('post_github_review', ok())
    tool('bash', failure('x'), true)
    tool('bash', failure('x'), true)

    expect(reads).toBe(0)
    expect(delivered).toHaveLength(0)
  })

  test('without either flag nothing fires', () => {
    const { tool, delivered } = attached({ reflectionInAction: () => false, obsessiveTodo: () => false, todos: [] })

    work(tool, NO_OUTCOME_WORK_CALLS)
    tool('channel_send', ok())

    expect(delivered).toHaveLength(0)
  })
})

describe('attachReflection with a real agent loop', () => {
  test('the reminder reaches the model before its next call', async () => {
    const faux = fauxProvider({ provider: 'reflection-local-test' })
    const models = createModels()
    models.setProvider(faux.provider)
    const ghTool: AgentTool = {
      name: 'bash',
      label: 'bash',
      description: 'run a command',
      parameters: Type.Object({ command: Type.String() }),
      execute: async () => {
        throw new Error(blocked)
      },
    }
    const seenByModel: string[] = []
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'gh pr view 12' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('bash', { command: 'gh pr view 12 --json files' }), { stopReason: 'toolUse' }),
      (context) => {
        seenByModel.push(JSON.stringify(context.messages.at(-1)))
        return fauxAssistantMessage('Switching to the allowed shape.')
      },
    ])
    const agent = new Agent({
      initialState: { model: faux.getModel(), tools: [ghTool] },
      streamFn: models.streamSimple.bind(models),
    })
    const handle = attachReflection(agent, {
      reflectionInAction: () => true,
      obsessiveTodo: () => false,
      readTodos: () => ({ todos: [], updatedAt: null }),
      runningWork: () => [],
      deliver: (text) => agent.steer({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }),
    })

    await agent.prompt('check PR 12')
    handle.dispose()

    expect(faux.state.callCount).toBe(3)
    expect(seenByModel[0]).toContain('The same failure happened twice')
  })
  test('a terminal reply in a batch keeps every reminder that batch queued out of the next model call', async () => {
    const faux = fauxProvider({ provider: 'reflection-terminal-local-test' })
    const models = createModels()
    models.setProvider(faux.provider)
    const channelTool = (name: string, details: Record<string, unknown>): AgentTool => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({ text: Type.String() }),
      execute: async () => ({ content: [{ type: 'text', text: 'sent' }], details }),
    })
    const seenByModel: string[] = []
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('channel_reply', { text: 'Done.' }), fauxToolCall('channel_send', { text: 'Also posted.' })],
        { stopReason: 'toolUse' },
      ),
      (context) => {
        seenByModel.push(JSON.stringify(context.messages))
        return fauxAssistantMessage('ok')
      },
    ])
    const agent = new Agent({
      initialState: {
        model: faux.getModel(),
        tools: [channelTool('channel_reply', { ok: true }), channelTool('channel_send', { ok: true })],
      },
      streamFn: models.streamSimple.bind(models),
    })
    const handle = attachReflection(agent, {
      reflectionInAction: () => true,
      obsessiveTodo: () => false,
      readTodos: () => ({ todos: OPEN, updatedAt: 0 }),
      runningWork: () => [],
      deliver: (text) => agent.steer({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }),
    })

    await agent.prompt('reply and post')
    handle.dispose()

    expect(faux.state.callCount).toBe(2)
    expect(seenByModel[0]).not.toContain('Retrospect')
  })
})
