import type { UnixSeconds } from '../../domain/shared/time.js'
import type { Observation, Reference } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'

/** A leg on its rail. What the rail shows comes back in the words of the swap, whatever the rail calls it. */
export interface LegReader {
  observe(swap: Swap, now: UnixSeconds): Promise<Observation>
}

/** The client's side. A throw from `settle` does not mean it was not settled: observe again. */
export interface FromLeg extends LegReader {
  settle(swap: Swap): Promise<void>
}

/** Our side. Null means it is certain nothing moved. A throw means nothing is certain: observe again. */
export interface ToLeg extends LegReader {
  fill(swap: Swap, now: UnixSeconds): Promise<Reference | null>
  refund(swap: Swap): Promise<Reference | null>
}
