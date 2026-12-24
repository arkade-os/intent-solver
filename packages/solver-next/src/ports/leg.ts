import type { Timestamp } from '../domain/shared/time.js'
import type { Observation, Reference } from '../domain/swap/leg.js'
import type { Swap } from '../domain/swap/swap.js'

/** Reads one leg on its rail and reports it in the swap's states, not the rail's. */
// TODO(shadow): remove once the shadows are gone. Only they need a leg that cannot act.
export interface LegReader {
  observe(swap: Swap, now: Timestamp): Promise<Observation>
}

/** What an act on the client's deposit sent. */
export interface Transfer {
  /** The transaction, on a rail that names one. */
  readonly reference: Reference | null
  /** False while part of the deposit is still where it was: a later pass says how it ended. */
  readonly isFinal: boolean
}

export const Transfer = {
  final: (reference: Reference | null = null): Transfer => ({ reference, isFinal: true }),
  partial: (reference: Reference): Transfer => ({ reference, isFinal: false }),
  none: (): Transfer => ({ reference: null, isFinal: false }),
}

/** The client's side. A throw does not mean nothing was sent: observe again. */
export interface FromLeg extends LegReader {
  settle(swap: Swap): Promise<Transfer>
  /** Hands the deposit back to the client. Only for a swap that was refused. */
  refund(swap: Swap): Promise<Transfer>
}

/**
 * Our side. Null means it is certain the call moved nothing: a first fill is then refused.
 * A throw means nothing is certain: observe again.
 */
export interface ToLeg extends LegReader {
  /**
   * Puts on record what a fill needs before it can be sent. True when it did: nothing was sent, and the fill
   * goes out on a later pass, once the gates were asked again at that pass's time.
   */
  prepareFill(swap: Swap, now: Timestamp): Promise<boolean>
  fill(swap: Swap, now: Timestamp): Promise<Reference | null>
  refund(swap: Swap, now: Timestamp): Promise<Reference | null>
  /** True when the rail shows a fill the swap has no record of. The deposit is not handed back over one. */
  hasUnrecordedFill(swap: Swap): Promise<boolean>
}
