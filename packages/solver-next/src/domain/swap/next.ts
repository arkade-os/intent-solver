import type { ValueOf } from '../shared/brand.js'
import type { UnixSeconds } from '../shared/time.js'
import type { Observation } from './leg.js'
import type { Swap } from './swap.js'
import { SwapState } from './swap_state.js'

export const Act = {
  Fill: 'fill',
  Settle: 'settle',
  Refund: 'refund',
} as const

export type Act = ValueOf<typeof Act>

export const FillRefusal = {
  QuoteExpired: 'quote_expired',
  DepositNotLocked: 'deposit_not_locked',
  TooLittleTimeToSettle: 'settle_window_too_short',
  RefundOpensTooLate: 'refund_opens_too_late',
  RefundAloneOpensTooLate: 'refund_alone_opens_too_late',
} as const

export type FillRefusal = ValueOf<typeof FillRefusal>

export const FILL_NEVER_SEEN = 'the fill was started and never seen on its rail'
export const CLAIMED_WITHOUT_PREIMAGE = 'the payout is claimed and no preimage is known'

export type Step =
  { readonly do: 'wait' } | { readonly do: Act } | { readonly do: 'refuse' | 'stick'; readonly reason: string }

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

const WAIT: Step = { do: 'wait' }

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
  const locked = deposit.state === 'locked' && (deposit.units ?? 0n) >= swap.from.amount.units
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
  const refundOpen = to.expiresAt !== null && now >= to.expiresAt

  // Getting paid comes first, then taking ours back, and that only while the rail shows it there to take.
  if (swap.preimage !== null && (from.state === 'locked' || from.state === 'claiming')) return { do: Act.Settle }
  // Only a stored swap can say this, and nothing here can ever collect for it.
  if (to.state === 'claimed' && swap.preimage === null && !swap.isOffer) {
    return { do: 'stick', reason: CLAIMED_WITHOUT_PREIMAGE }
  }
  const refunding = to.state === 'refunding' || (to.state === 'locked' && refundOpen)
  if (refunding && seen.to.state === 'locked') return { do: Act.Refund }

  const payout = seen.to
  const stops =
    payout.state === 'pending' && payout.expiresAt !== undefined
      ? whatStopsTheFill(swap, seen.from, { ...payout, expiresAt: payout.expiresAt }, now, windows)
      : undefined
  if (to.state === 'locking') {
    // A fill is sent twice only where its rail says that is safe. It cannot be refused: the first may be out.
    if (payout.state === 'pending' && payout.mayResend && stops !== undefined) {
      return stops === null ? { do: Act.Fill } : { do: 'stick', reason: stops }
    }
    return refundOpen ? { do: 'stick', reason: FILL_NEVER_SEEN } : WAIT
  }
  if (to.state === 'pending' && from.state === 'locked') {
    if (stops === undefined) return WAIT
    return stops === null ? { do: Act.Fill } : { do: 'refuse', reason: stops }
  }
  if (from.state === 'pending' && swap.quote.expiredAt(now)) return { do: 'refuse', reason: FillRefusal.QuoteExpired }
  return WAIT
}
