import type { ValueOf } from '../shared/brand.js'
import type { Duration } from '../shared/time.js'
import type { Observation, Warning } from './leg.js'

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
  NotSent: 'fill_not_sent',
} as const

export type FillRefusal = ValueOf<typeof FillRefusal>

export const HaltReason = {
  FillNeverSeen: 'the fill was started and never seen on its rail',
  ClaimedWithoutPreimage: 'the payout is claimed and no preimage is known',
  SettleFailedRefundOpen: 'the settle failed and the deposit can already be taken back',
  DepositNotReturned: 'the deposit was not handed back',
} as const

export type Step =
  | { readonly kind: typeof StepKind.Wait; readonly warning?: Warning }
  | { readonly kind: typeof StepKind.Fill | typeof StepKind.Settle | typeof StepKind.Refund }
  | { readonly kind: typeof StepKind.Refuse | typeof StepKind.Halt; readonly reason: string }

export const Step = {
  wait: (warning?: Warning): Step =>
    warning === undefined ? { kind: StepKind.Wait } : { kind: StepKind.Wait, warning },
  fill: (): Step => ({ kind: StepKind.Fill }),
  settle: (): Step => ({ kind: StepKind.Settle }),
  refund: (): Step => ({ kind: StepKind.Refund }),
  refuse: (reason: string): Step => ({ kind: StepKind.Refuse, reason }),
  halt: (reason: string): Step => ({ kind: StepKind.Halt, reason }),
}

/** What the rails showed on this pass. A fill is decided from this, not from what an earlier pass recorded. */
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

export const warningOf = (seen: Observation): Warning | undefined => ('warning' in seen ? seen.warning : undefined)

export const waitingOn = (observed: Observations): Step => Step.wait(warningOf(observed.to) ?? warningOf(observed.from))
