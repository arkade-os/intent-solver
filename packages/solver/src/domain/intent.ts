import type { Value } from './value.js'

export type Time = number
export type IntentId = string

export interface Intent<Details = unknown> {
  readonly id: IntentId
  /** Names the shape of `details`. */
  readonly kind: string
  /** At most. */
  readonly gives: readonly Value[]
  /** At least. Empty asks solvers to name their price. */
  readonly wants: readonly Value[]
  readonly expiresAt: Time
  readonly details: Details
}
