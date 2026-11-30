import type { Intent } from '../domain/intent.js'
import type { Plan } from '../domain/solution/solution.js'
import type { Time } from '../domain/intent.js'

export interface Strategy {
  readonly name: string
  /** Pure: no I/O. */
  propose(intent: Intent, now: Time): Plan | null
}
