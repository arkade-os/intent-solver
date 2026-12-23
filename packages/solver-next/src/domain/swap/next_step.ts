import type { ValueOf } from '../shared/brand.js'
import type { Duration, Timestamp } from '../shared/time.js'
import { LegState, ObservedState, type Observation, type Warning } from './leg.js'
import type { Swap } from './swap.js'
import { SwapState } from './swap_state.js'

export const StepKind = {
  Wait: 'wait',
  Fill: 'fill',
  Settle: 'settle',
  Refund: 'refund',
  Refuse: 'refuse',
  Halt: 'halt',
} as const

export type StepKind = ValueOf<typeof StepKind>

export const FillRefusal = {
  QuoteExpired: 'quote_expired',
  DepositNotLocked: 'deposit_not_locked',
  SettleWindowTooShort: 'settle_window_too_short',
  RefundOpensTooLate: 'refund_opens_too_late',
  UnilateralRefundTooLate: 'refund_alone_opens_too_late',
  DepositTakenElsewhere: 'deposit_taken_elsewhere',
} as const

export type FillRefusal = ValueOf<typeof FillRefusal>

export const HaltReason = {
  FillNeverSeen: 'the fill was started and never seen on its rail',
  ClaimedWithoutPreimage: 'the payout is claimed and no preimage is known',
} as const

export type Step =
  | { readonly kind: typeof StepKind.Wait; readonly warning?: Warning }
  | { readonly kind: typeof StepKind.Fill | typeof StepKind.Settle | typeof StepKind.Refund }
  | { readonly kind: typeof StepKind.Refuse | typeof StepKind.Halt; readonly reason: string }

/** What the rails showed on this pass. A fill goes by this, never by what an earlier pass recorded. */
export interface Observations {
  readonly from: Observation
  readonly to: Observation
}

/** How long the deposit must outlast each moment the fill depends on. */
export interface FillWindows {
  readonly timeToSettle: Duration
  readonly refundMargin: Duration
  readonly unilateralMargin: Duration
}

const WAIT: Step = { kind: StepKind.Wait }

export const warningOf = (seen: Observation): Warning | undefined => ('warning' in seen ? seen.warning : undefined)

export const waitingOn = (observed: Observations): Step => {
  const warning = warningOf(observed.to) ?? warningOf(observed.from)
  return warning === undefined ? WAIT : { kind: StepKind.Wait, warning }
}

/**
 * Once filled, the client can claim the `to` leg until our refund opens, and only then do we hold the preimage:
 * the deposit must still be ours to settle after that.
 */
export const fillRefusal = (
  swap: Swap,
  deposit: Observation,
  payout: { readonly refundOpensAt: Timestamp; readonly unilateralRefundAfter?: Duration },
  now: Timestamp,
  windows: FillWindows,
): FillRefusal | null => {
  if (swap.quote.expiredAt(now)) return FillRefusal.QuoteExpired
  const isLockedInFull = deposit.state === ObservedState.Locked && (deposit.units ?? 0n) >= swap.from.amount.units
  if (!isLockedInFull || deposit.refundOpensAt === undefined) return FillRefusal.DepositNotLocked
  const depositRefundOpensAt = deposit.refundOpensAt
  const { unilateralRefundAfter } = payout
  if (depositRefundOpensAt.isBefore(now.plus(windows.timeToSettle))) return FillRefusal.SettleWindowTooShort
  if (depositRefundOpensAt.isBefore(payout.refundOpensAt.plus(windows.refundMargin))) {
    return FillRefusal.RefundOpensTooLate
  }
  const unilateralOpensAt = unilateralRefundAfter === undefined ? undefined : now.plus(unilateralRefundAfter)
  if (
    unilateralOpensAt !== undefined &&
    depositRefundOpensAt.isBefore(unilateralOpensAt.plus(windows.unilateralMargin))
  ) {
    return FillRefusal.UnilateralRefundTooLate
  }
  return null
}

/** The one decision, for every pair of rails. Record what the rails show first. */
export const nextStep = (swap: Swap, observed: Observations, now: Timestamp, windows: FillWindows): Step => {
  if (SwapState.isTerminal(swap.state)) return WAIT
  const { from, to } = swap
  const waiting = waitingOn(observed)
  const isRefundDue = to.refundOpensAt !== null && now.isAtOrAfter(to.refundOpensAt)

  // Order matters: getting paid comes before taking ours back.
  const canClaimDeposit = swap.preimage !== null && (from.state === LegState.Locked || from.state === LegState.Claiming)
  if (canClaimDeposit) return { kind: StepKind.Settle }
  // Only a stored swap can say this, and nothing here can ever collect for it.
  if (to.state === LegState.Claimed && swap.isAwaitingPreimage) {
    return { kind: StepKind.Halt, reason: HaltReason.ClaimedWithoutPreimage }
  }
  const isPayoutLocked = to.state === LegState.Locked || to.state === LegState.Refunding
  if (isPayoutLocked && observed.to.state === ObservedState.Refundable) return { kind: StepKind.Refund }

  const payout = observed.to
  const refusal =
    payout.state === ObservedState.Pending && payout.refundOpensAt !== undefined
      ? fillRefusal(swap, observed.from, { ...payout, refundOpensAt: payout.refundOpensAt }, now, windows)
      : undefined
  if (to.state === LegState.Locking) {
    // Stuck, never refused: the first send may be out.
    if (payout.state === ObservedState.Pending && payout.canResend && refusal !== undefined) {
      return refusal === null ? { kind: StepKind.Fill } : { kind: StepKind.Halt, reason: refusal }
    }
    return isRefundDue ? { kind: StepKind.Halt, reason: HaltReason.FillNeverSeen } : waiting
  }
  if (to.state === LegState.Pending && from.state === LegState.Locked) {
    if (refusal === undefined) return waiting
    return refusal === null ? { kind: StepKind.Fill } : { kind: StepKind.Refuse, reason: refusal }
  }
  if (from.state === LegState.Pending && swap.quote.expiredAt(now))
    return { kind: StepKind.Refuse, reason: FillRefusal.QuoteExpired }
  return waiting
}
