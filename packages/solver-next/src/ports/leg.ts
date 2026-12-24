import type { Timestamp } from '../domain/shared/time.js'
import type { Observation, Reference } from '../domain/swap/leg.js'
import type { Swap } from '../domain/swap/swap.js'

/** Reads one leg on its rail and reports it in the swap's states, not the rail's. */
export interface LegReader {
  observe(swap: Swap, now: Timestamp): Promise<Observation>
}

/** The client's side. A throw from `settle` does not mean it was not settled: observe again. */
export interface FromLeg extends LegReader {
  settle(swap: Swap): Promise<void>
}

/** Our side. Null means it is certain nothing moved. A throw means nothing is certain: observe again. */
export interface ToLeg extends LegReader {
  fill(swap: Swap, now: Timestamp): Promise<Reference | null>
  refund(swap: Swap): Promise<Reference | null>
}
