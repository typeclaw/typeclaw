import type { ClassifierContext, ClassifierResult } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'

import type { SessionOrigin } from '@/agent/session-origin'
import type { ClassifierStatus } from '@/config/config'
import { providerForModelRef } from '@/config/providers'

// Fixed limits for the experimental engagement classifier. They are code
// constants on purpose: `experimental.classifier` is the only operator switch.
export const CLASSIFIER_ENGAGE_THRESHOLD = 0.7
export const CLASSIFIER_CALLS_PER_HOUR = 20
export const CLASSIFIER_DEADLINE_MS = 8000
export const CLASSIFIER_MAX_CONVERSATION_LINES = 12
export const CLASSIFIER_MAX_NEW_MESSAGES = 10
export const CLASSIFIER_MAX_LINE_CHARS = 800

const HOUR_MS = 60 * 60 * 1000

export type ClassifierRuntime = Pick<ModelRuntime, 'getModelOfType' | 'classify'>

export type EngagementClassifierDeps = {
  // Live classifier status for the session's origin (flag + `models.classifier`
  // after `modelOverrides`).
  status: (origin: SessionOrigin | undefined) => ClassifierStatus
  // An already-authenticated runtime for this origin (its live session's), or
  // undefined. Never create one here: creation exits the agent on a missing key.
  runtime: (origin: SessionOrigin | undefined) => Promise<ClassifierRuntime | undefined>
  setTimer?: (fn: () => void, ms: number) => () => void
}

export type ClassifierVerdict =
  // One probability per new message, in `newMessages` order.
  | { kind: 'score'; probabilities: number[]; ref: string }
  | { kind: 'failure'; reason: 'disabled' | 'error' | 'aborted' | 'timeout' | 'malformed'; ref?: string }

export type EngagementClassifier = {
  enabledFor: (origin: SessionOrigin | undefined) => boolean
  classify: (
    origin: SessionOrigin | undefined,
    context: ClassifierContext,
    signal?: AbortSignal,
  ) => Promise<ClassifierVerdict>
}

export type ConversationLine = { author: 'agent' | 'other'; name: string; text: string }

export function buildEngagementClassifierContext(input: {
  agentName: string
  aliases: readonly string[]
  conversation: readonly ConversationLine[]
  newMessages: readonly { name: string; text: string }[]
}): ClassifierContext {
  const newMessages = input.newMessages
    .slice(-CLASSIFIER_MAX_NEW_MESSAGES)
    .map((message) => ({ name: message.name, text: capLine(message.text) }))
  // One question per message, so a verdict on one message never wakes the
  // agent for the others in the burst.
  return {
    state: {
      agent: { name: input.agentName, alsoCalled: [...input.aliases] },
      conversation: input.conversation
        .slice(-CLASSIFIER_MAX_CONVERSATION_LINES)
        .map((line) => ({ author: line.author, name: line.name, text: capLine(line.text) })),
      newMessages,
    },
    questions: Object.fromEntries(
      newMessages.map((_, i) => [
        `shouldAct${i}`,
        {
          type: 'bool' as const,
          instructions:
            'Given what the agent was asked or agreed to do in `conversation`, should it act on ' +
            `\`newMessages[${i}]\` now (record, update, answer, follow up)? Judge only that message; the other ` +
            'new messages are context. Chatter among others, or a message meant for someone else, needs no action.',
          criteria: {
            true: 'This message falls under something the agent was asked or agreed to do here',
            false: 'This message is chatter or meant for someone else; the agent has nothing to do for it',
          },
        },
      ]),
    ),
  }
}

// Sliding one-hour call budget per room. Kept outside live sessions so it
// survives session GC and recreation.
export class ClassifierBudget {
  private readonly calls = new Map<string, number[]>()
  private readonly denied = new Set<string>()

  constructor(private readonly now: () => number) {}

  tryTake(roomId: string): { ok: true } | { ok: false; firstDenial: boolean } {
    const at = this.now()
    const recent = (this.calls.get(roomId) ?? []).filter((t) => t > at - HOUR_MS)
    if (recent.length < CLASSIFIER_CALLS_PER_HOUR) {
      recent.push(at)
      this.calls.set(roomId, recent)
      this.denied.delete(roomId)
      return { ok: true }
    }
    this.calls.set(roomId, recent)
    const firstDenial = !this.denied.has(roomId)
    this.denied.add(roomId)
    return { ok: false, firstDenial }
  }
}

export function createEngagementClassifier(deps: EngagementClassifierDeps): EngagementClassifier {
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const handle = setTimeout(fn, ms)
      return () => clearTimeout(handle)
    })

  return {
    enabledFor: (origin) => deps.status(origin).kind === 'enabled',
    classify: async (origin, context, signal) => {
      const status = deps.status(origin)
      if (status.kind !== 'enabled') return { kind: 'failure', reason: 'disabled' }

      const controller = new AbortController()
      let timedOut = false
      const clearTimer = setTimer(() => {
        timedOut = true
        controller.abort()
      }, CLASSIFIER_DEADLINE_MS)
      const onOuterAbort = (): void => controller.abort()
      signal?.addEventListener('abort', onOuterAbort, { once: true })
      // A provider that ignores the signal must not hold the stage open.
      const abandoned = new Promise<'abandoned'>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve('abandoned'), { once: true }),
      )
      const stopped = (ref?: string): ClassifierVerdict => ({
        kind: 'failure',
        reason: timedOut ? 'timeout' : 'aborted',
        ...(ref !== undefined ? { ref } : {}),
      })

      try {
        let last: ClassifierVerdict = { kind: 'failure', reason: 'error' }
        for (const ref of status.refs) {
          if (controller.signal.aborted) return stopped(ref)
          const provider = providerForModelRef(ref)
          const runtime = await Promise.race([deps.runtime(origin).catch((): undefined => undefined), abandoned])
          if (runtime === 'abandoned' || controller.signal.aborted) return stopped(ref)
          if (runtime === undefined) {
            last = { kind: 'failure', reason: 'error', ref }
            continue
          }
          const model = runtime.getModelOfType('classifier', provider, ref.slice(provider.length + 1))
          if (model === undefined) {
            last = { kind: 'failure', reason: 'error', ref }
            continue
          }
          const outcome = await Promise.race([
            runtime
              .classify(model, context, { signal: controller.signal, maxRetries: 0, timeoutMs: CLASSIFIER_DEADLINE_MS })
              .catch((): undefined => undefined),
            abandoned,
          ])
          if (outcome === 'abandoned' || controller.signal.aborted) return stopped(ref)
          const verdict = toVerdict(outcome, ref, Object.keys(context.questions))
          if (verdict.kind === 'score' || verdict.reason !== 'error') return verdict
          last = verdict
        }
        return last
      } finally {
        clearTimer()
        signal?.removeEventListener('abort', onOuterAbort)
      }
    },
  }
}

function toVerdict(result: ClassifierResult | undefined, ref: string, questionIds: string[]): ClassifierVerdict {
  if (result === undefined || result.stopReason === 'error') return { kind: 'failure', reason: 'error', ref }
  if (result.stopReason === 'aborted') return { kind: 'failure', reason: 'aborted', ref }
  const probabilities: number[] = []
  for (const id of questionIds) {
    const answer = result.answers[id]
    if (answer?.type !== 'bool' || !Number.isFinite(answer.probability)) {
      return { kind: 'failure', reason: 'malformed', ref }
    }
    probabilities.push(answer.probability)
  }
  return { kind: 'score', probabilities, ref }
}

function capLine(text: string): string {
  const points = [...text]
  return points.length <= CLASSIFIER_MAX_LINE_CHARS ? text : `${points.slice(0, CLASSIFIER_MAX_LINE_CHARS).join('')}…`
}
