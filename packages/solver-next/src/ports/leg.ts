import type { ValueOf } from '../domain/shared/brand.js'
import type { Reason } from '../domain/shared/reason.js'
import type { Timestamp } from '../domain/shared/time.js'
import type { Observation, Reference } from '../domain/swap/leg.js'
import type { Swap } from '../domain/swap/swap.js'

/** Reads one leg on its rail and reports it in the swap's states, not the rail's. */
// TODO(shadow): remove once the shadows are gone. Only they need a leg that cannot act.
export interface LegReader {
  observe(swap: Swap, now: Timestamp): Promise<Observation>
}

export const TransferKind = {
  Final: 'final',
  NothingLeft: 'nothing_left',
  Partial: 'partial',
  NotSent: 'not_sent',
  Blocked: 'blocked',
  BlockedAfterPartial: 'blocked_after_partial',
} as const

export type TransferKind = ValueOf<typeof TransferKind>

/**
 * What a settle or a refund came to, where the rail was certain. A throw means nobody knows: observe again.
 * Partial: part is still there, and a later pass says how it ended. Nothing left: it was already where it belongs.
 * Blocked: trying again cannot change it, and the swap is left to a person.
 */
export type Transfer =
  | { readonly kind: typeof TransferKind.Final | typeof TransferKind.Partial; readonly reference: Reference }
  | { readonly kind: typeof TransferKind.NothingLeft }
  | { readonly kind: typeof TransferKind.NotSent; readonly cause: string }
  | { readonly kind: typeof TransferKind.Blocked; readonly reason: Reason }
  | { readonly kind: typeof TransferKind.BlockedAfterPartial; readonly reason: Reason; readonly reference: Reference }

export const Transfer = {
  final: (reference: Reference): Transfer => ({ kind: TransferKind.Final, reference }),
  nothingLeft: (): Transfer => ({ kind: TransferKind.NothingLeft }),
  partial: (reference: Reference): Transfer => ({ kind: TransferKind.Partial, reference }),
  notSent: (cause: string): Transfer => ({ kind: TransferKind.NotSent, cause }),
  blocked: (reason: Reason): Transfer => ({ kind: TransferKind.Blocked, reason }),
  blockedAfterPartial: (reason: Reason, reference: Reference): Transfer => ({
    kind: TransferKind.BlockedAfterPartial,
    reason,
    reference,
  }),
}

export const SettlementKind = { ByClaim: 'by_claim', ByFill: 'by_fill' } as const

/** How the deposit becomes ours: by a claim of our own, or by the fill, which takes it in the one transaction. */
export type Settlement =
  | { readonly kind: typeof SettlementKind.ByClaim; settle(swap: Swap): Promise<Transfer> }
  | { readonly kind: typeof SettlementKind.ByFill }

export const DepositReturnKind = { ByUs: 'by_us', ByExpiry: 'by_expiry', ByClient: 'by_client' } as const

/** How the deposit of a refused swap gets back to the client: we send it, it expires, or the client takes it. */
export type DepositReturn =
  | { readonly kind: typeof DepositReturnKind.ByUs; refund(swap: Swap): Promise<Transfer> }
  | { readonly kind: typeof DepositReturnKind.ByExpiry }
  | { readonly kind: typeof DepositReturnKind.ByClient }

/** The client's side. */
export interface FromLeg extends LegReader {
  readonly settlement: Settlement
  readonly depositReturn: DepositReturn
  /** Stops the rail taking a deposit for a swap refused before one came. Cleanup: it never throws. */
  closeDeposit(swap: Swap): Promise<void>
}

export const FillKind = {
  Sent: 'sent',
  Final: 'final',
  Prepared: 'prepared',
  Deferred: 'deferred',
  NotSent: 'not_sent',
  Blocked: 'blocked',
} as const

export type FillKind = ValueOf<typeof FillKind>

/**
 * What a fill came to, where the rail was certain. A throw means nobody knows whether it left: observe again.
 * Final: the one transaction that paid the client also took the deposit. Prepared: on record and not sent.
 * Deferred: nothing left, and a later pass may send. Not sent: nothing left, and none will.
 * Blocked: trying again cannot change it, and the swap is left to a person.
 */
export type Fill =
  | { readonly kind: typeof FillKind.Sent | typeof FillKind.Final; readonly reference: Reference }
  | { readonly kind: typeof FillKind.Prepared }
  | { readonly kind: typeof FillKind.Deferred | typeof FillKind.NotSent; readonly cause: string }
  | { readonly kind: typeof FillKind.Blocked; readonly reason: Reason }

export const Fill = {
  sent: (reference: Reference): Fill => ({ kind: FillKind.Sent, reference }),
  final: (reference: Reference): Fill => ({ kind: FillKind.Final, reference }),
  prepared: (): Fill => ({ kind: FillKind.Prepared }),
  deferred: (cause: string): Fill => ({ kind: FillKind.Deferred, cause }),
  notSent: (cause: string): Fill => ({ kind: FillKind.NotSent, cause }),
  blocked: (reason: Reason): Fill => ({ kind: FillKind.Blocked, reason }),
}

/** Our side. */
export interface ToLeg extends LegReader {
  fill(swap: Swap, now: Timestamp): Promise<Fill>
  refund(swap: Swap, now: Timestamp): Promise<Transfer>
  /** True when the rail shows a fill the swap has no record of. The deposit is not handed back over one. */
  hasUnrecordedFill(swap: Swap): Promise<boolean>
}
