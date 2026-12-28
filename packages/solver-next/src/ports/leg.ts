import type { Timestamp } from '../domain/shared/time.js'
import type { Observation, Reference } from '../domain/swap/leg.js'
import type { Swap } from '../domain/swap/swap.js'

/** Reads one leg on its rail and reports it in the swap's states, not the rail's. */
// TODO(shadow): remove once the shadows are gone. Only they need a leg that cannot act.
export interface LegReader {
  observe(swap: Swap, now: Timestamp): Promise<Observation>
}

/** What an act on a leg sent. Not final: part of it is still there, and a later pass says how it ended. */
export type Transfer =
  | { readonly isFinal: true; readonly reference: Reference | null }
  | { readonly isFinal: false; readonly reference: Reference }

export const Transfer = {
  final: (reference: Reference | null = null): Transfer => ({ reference, isFinal: true }),
  partial: (reference: Reference): Transfer => ({ reference, isFinal: false }),
}

/** The client's side. `NothingSent` is certain that nothing moved. After any other throw: observe again. */
export interface FromLeg extends LegReader {
  settle(swap: Swap): Promise<Transfer>
  /** Hands the deposit back to the client. Only for a swap that was refused. */
  refund(swap: Swap): Promise<Transfer>
  /** Stops the rail taking a deposit for a swap refused before one came. Cleanup: it never throws. */
  closeDeposit(swap: Swap): Promise<void>
}

/**
 * What a fill did. Prepared: on record and not sent. A later pass sends it, once the gates were asked again.
 * Final: the one transaction that paid the client also took the deposit, so nothing is left to settle.
 */
export type Fill =
  { readonly isSent: true; readonly reference: Reference; readonly isFinal: boolean } | { readonly isSent: false }

export const Fill = {
  sent: (reference: Reference): Fill => ({ reference, isSent: true, isFinal: false }),
  final: (reference: Reference): Fill => ({ reference, isSent: true, isFinal: true }),
  prepared: (): Fill => ({ isSent: false }),
}

/** Our side. `NothingSent` is certain that nothing moved. After any other throw: observe again. */
export interface ToLeg extends LegReader {
  fill(swap: Swap, now: Timestamp): Promise<Fill>
  /** Null when nothing is sent on this pass: the rail has nothing to send, or a refund is already out. */
  refund(swap: Swap, now: Timestamp): Promise<Transfer | null>
  /** True when the rail shows a fill the swap has no record of. The deposit is not handed back over one. */
  hasUnrecordedFill(swap: Swap): Promise<boolean>
}
