import type { Decision } from '../../domain/swap/route.js'
import { ReasonCode } from '../../domain/shared/reason.js'
import { StepKind } from '../../domain/swap/next_step.js'
import type { Swap } from '../../domain/swap/swap.js'
import { ObservedState } from '../../domain/swap/leg.js'
import { modelWords } from './reason_words.js'
import { LOCKUP_TAKEN, refusedToPay } from './lightning_send_reasons.js'

/** The steps of the `swap` planner, as it names them. */
export const LightningSendStepKind = {
  AdoptLockup: 'adopt_lockup',
  StartPaying: 'start_paying',
  Fail: 'fail',
} as const

export interface LightningSendStep {
  readonly kind: string
  readonly reason?: string | null
  /** With `fail`: what the client has at the lockup to take back. */
  readonly lockupValue?: number
}

/** One pass in the words of the `swap` planner, up to starting the payment. */
export const lightningSendStep = (before: Swap, { swap, step, observed }: Decision): LightningSendStep => {
  if (swap.outcome !== before.outcome) {
    const held = observed.from.state === ObservedState.Unusable ? observed.from.units : undefined
    const { outcomeReason } = swap
    const fail = { kind: LightningSendStepKind.Fail, reason: outcomeReason === null ? null : modelWords(outcomeReason) }
    return held === undefined ? fail : { ...fail, lockupValue: Number(held) }
  }
  if (swap.from.state !== before.from.state) {
    return { kind: LightningSendStepKind.AdoptLockup }
  }
  if (step.kind === StepKind.Fill) {
    return { kind: LightningSendStepKind.StartPaying }
  }
  if (step.kind !== StepKind.Refuse) {
    return { kind: step.kind }
  }
  if (step.reason.is(ReasonCode.DepositTakenElsewhere)) {
    return { kind: LightningSendStepKind.Fail, reason: LOCKUP_TAKEN }
  }
  return { kind: LightningSendStepKind.Fail, reason: refusedToPay(step.reason.code) }
}
