import { createHmac, randomBytes } from 'node:crypto'

const PLACEHOLDER = /«secret:[^#»\s]*#([0-9a-f]{12})»/g

// Maps each session's placeholders back to the values they replaced. An id is
// a keyed hash of the value, so the same secret keeps the same placeholder for
// the life of the process (stable prompts, stable diffs) while the id reveals
// nothing about the value to the provider. Values live only in memory and only
// for the session whose tool output produced them: a restart or another session
// cannot restore a placeholder it never issued.
export class SecretPlaceholders {
  readonly #key = randomBytes(32)
  readonly #sessions = new Map<string, Map<string, string>>()

  mask(sessionId: string, label: string, value: string): string {
    const id = createHmac('sha256', this.#key).update(value).digest('hex').slice(0, 12)
    let values = this.#sessions.get(sessionId)
    if (values === undefined) {
      values = new Map()
      this.#sessions.set(sessionId, values)
    }
    values.set(id, value)
    return `«secret:${label}#${id}»`
  }

  restore(sessionId: string, text: string): { text: string; unknown: string[] } {
    const values = this.#sessions.get(sessionId)
    const unknown: string[] = []
    const restored = text.replace(PLACEHOLDER, (placeholder, id: string) => {
      const value = values?.get(id)
      if (value !== undefined) return value
      unknown.push(placeholder)
      return placeholder
    })
    return { text: restored, unknown }
  }

  forget(sessionId: string): void {
    this.#sessions.delete(sessionId)
  }
}
