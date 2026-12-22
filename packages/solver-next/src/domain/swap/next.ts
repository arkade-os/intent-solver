import type { ValueOf } from '../shared/brand.js'
import type { UnixSeconds } from '../shared/time.js'
import { LegState, Shown, type Observation, type Warning } from './leg.js'
import type { Swap } from './swap.js'
import { SwapState } from './swap_state.js'

export const Do = {
  Wait: 'wait',
  Fill: 'fill',
  Settle: 'settle',
  Refund: 'refund',
  Refuse: 'refuse',
  Stick: 'stick',
} as const

export type Do = ValueOf<typeof Do>

export const FillRefusal = {
  QuoteExpired: 'quote_expired',
  DepositNotLocked: 'deposit_not_locked',
  TooLittleTimeToSettle: 'settle_window_too_short',
  RefundOpensTooLate: 'refund_opens_too_late',
  RefundAloneOpensTooLate: 'refund_alone_opens_too_late',
  /** The deposit already backs another swap. Learned last, when it is taken for this one. */
  DepositTakenElsewhere: 'deposit_taken_elsewhere',
} as const

export type FillRefusal = ValueOf<typeof FillRefusal>

export const FILL_NEVER_SEEN = 'the fill was started and never seen on its rail'
export const CLAIMED_WITHOUT_PREIMAGE = 'the payout is claimed and no preimage is known'

export type Step =
  | { readonly do: typeof Do.Wait; readonly warning?: Warning }
  | { readonly do: typeof Do.Fill | typeof Do.Settle | typeof Do.Refund }
  | { readonly do: typeof Do.Refuse | typeof Do.Stick; readonly reason: string }

/** What the rails showed on this pass. A fill goes by this, never by what an earlier pass recorded. */
export interface Seen {
  readonly from: Observation
  readonly to: Observation
}

/** How long the deposit must outlast each moment the fill depends on. */
export interface FillWindows {
  readonly timeToSettle: number
  readonly spareAfterRefundOpens: number
  readonly spareAfterRefundAlone: number
}

const WAIT: Step = { do: Do.Wait }

export const warningOf = (seen: Observation): Warning | undefined => ('warning' in seen ? seen.warning : undefined)

/** Nothing to do on this pass. What a leg warned about is passed on, ours first. */
export const waitingOn = (seen: Seen): Step => {
  const warning = warningOf(seen.to) ?? warningOf(seen.from)
  return warning === undefined ? WAIT : { do: Do.Wait, warning }
}

/**
 * Why the `to` leg must not be filled right now. Once filled, the client can claim it until our refund opens,
 * and only then do we hold the preimage: the deposit must still be ours to settle after that.
 */
export const whatStopsTheFill = (
  swap: Swap,
  deposit: Observation,
  payout: { readonly expiresAt: UnixSeconds; readonly refundAloneAfter?: number },
  now: UnixSeconds,
  windows: FillWindows,
): FillRefusal | null => {
  if (swap.quote.expiredAt(now)) return FillRefusal.QuoteExpired
  const locked = deposit.state === Shown.Locked && (deposit.units ?? 0n) >= swap.from.amount.units
  if (!locked || deposit.expiresAt === undefined) return FillRefusal.DepositNotLocked
  const { expiresAt } = deposit
  const { refundAloneAfter } = payout
  if (expiresAt < now + windows.timeToSettle) return FillRefusal.TooLittleTimeToSettle
  if (expiresAt < payout.expiresAt + windows.spareAfterRefundOpens) return FillRefusal.RefundOpensTooLate
  if (refundAloneAfter !== undefined && expiresAt < now + refundAloneAfter + windows.spareAfterRefundAlone) {
    return FillRefusal.RefundAloneOpensTooLate
  }
  return null
}

/** The one decision, for every pair of rails. Record what the rails show first. */
export const next = (swap: Swap, seen: Seen, now: UnixSeconds, windows: FillWindows): Step => {
  if (SwapState.isTerminal(swap.state)) return WAIT
  const { from, to } = swap
  const waiting = waitingOn(seen)
  const refundOpen = to.expiresAt !== null && now >= to.expiresAt

  // Getting paid comes first, then taking ours back, and that only while the rail shows it there to take.
  if (swap.preimage !== null && (from.state === LegState.Locked || from.state === LegState.Claiming))
    return { do: Do.Settle }
  // Only a stored swap can say this, and nothing here can ever collect for it.
  if (to.state === LegState.Claimed && swap.preimage === null && !swap.isOffer) {
    return { do: Do.Stick, reason: CLAIMED_WITHOUT_PREIMAGE }
  }
  const refunding = to.state === LegState.Refunding || (to.state === LegState.Locked && refundOpen)
  if (refunding && seen.to.state === Shown.Locked) return { do: Do.Refund }

  const payout = seen.to
  const stops =
    payout.state === Shown.Pending && payout.expiresAt !== undefined
      ? whatStopsTheFill(swap, seen.from, { ...payout, expiresAt: payout.expiresAt }, now, windows)
      : undefined
  if (to.state === LegState.Locking) {
    // A fill is sent twice only where its rail says that is safe. It cannot be refused: the first may be out.
    if (payout.state === Shown.Pending && payout.mayResend && stops !== undefined) {
      return stops === null ? { do: Do.Fill } : { do: Do.Stick, reason: stops }
    }
    return refundOpen ? { do: Do.Stick, reason: FILL_NEVER_SEEN } : waiting
  }
  if (to.state === LegState.Pending && from.state === LegState.Locked) {
    if (stops === undefined) return waiting
    return stops === null ? { do: Do.Fill } : { do: Do.Refuse, reason: stops }
  }
  if (from.state === LegState.Pending && swap.quote.expiredAt(now))
    return { do: Do.Refuse, reason: FillRefusal.QuoteExpired }
  return waiting
}
