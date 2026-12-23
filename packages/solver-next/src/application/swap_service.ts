import type { Timestamp } from '../domain/shared/time.js'
import { LegState, ObservedState, Side, type Observation } from '../domain/swap/leg.js'
import {
  StepKind,
  FillRefusal,
  WAIT,
  waitingOn,
  type FillWindows,
  type Observations,
  type Step,
} from '../domain/swap/next_step.js'
import type { Swap } from '../domain/swap/swap.js'
import { SwapState } from '../domain/swap/swap_state.js'
import type { FillGates } from '../ports/gates.js'
import type { LegReader } from '../ports/leg.js'

export interface Decision {
  readonly swap: Swap
  readonly step: Step
  readonly observed: Observations
}

const UNOBSERVED: Observations = { from: { state: ObservedState.Unknown }, to: { state: ObservedState.Unknown } }

const isOver = (state: LegState): boolean => state === LegState.Claimed || state === LegState.Refunded

const NO_GATES: FillGates = { isApproved: async () => true, takeDeposit: async () => true }

const hasMoved = (before: Swap, after: Swap): boolean =>
  before.state !== after.state || before.from.state !== after.from.state || before.to.state !== after.to.state

export class SwapService {
  constructor(
    private readonly legs: { readonly from: LegReader; readonly to: LegReader },
    private readonly windows: FillWindows,
    private readonly gates: FillGates = NO_GATES,
  ) {}

  /**
   * One pass over one swap: reads both legs, records, decides. Changes nothing outside.
   * A pass that learned something new only records it; the step waits for the next one, which reads again.
   */
  async decide(swap: Swap, now: Timestamp): Promise<Decision> {
    const { legs, windows, gates } = this
    if (SwapState.isTerminal(swap.state)) return { swap, step: WAIT, observed: UNOBSERVED }
    const { from, to } = swap
    const UNREAD: Observation = { state: ObservedState.Unknown }
    // Our payout is read only once the deposit is locked or a fill was started.
    const canPayoutBeOut = to.state !== LegState.Pending || from.state === LegState.Locked
    const payout = !isOver(to.state) && canPayoutBeOut ? await legs.to.observe(swap, now) : UNREAD
    const isFillUnrecorded =
      to.state === LegState.Pending && (payout.state === ObservedState.Locked || payout.state === ObservedState.Claimed)
    const isFillInFlight = to.state === LegState.Locking
    const canResendFill = payout.state === ObservedState.Pending && payout.canResend === true
    const isDepositNeeded = !isOver(from.state) && !isFillUnrecorded && (!isFillInFlight || canResendFill)
    const deposit = isDepositNeeded ? await legs.from.observe(swap, now) : UNREAD
    const observed: Observations = { from: deposit, to: payout }
    const recorded = swap.record(Side.From, observed.from, now).record(Side.To, observed.to, now)
    if (hasMoved(swap, recorded)) return { swap: recorded, step: waitingOn(observed), observed }
    const step = recorded.nextStep(observed, now, windows)
    if (step.kind !== StepKind.Fill) return { swap: recorded, step, observed }
    if (!(await gates.isApproved(recorded))) return { swap: recorded, step: WAIT, observed }
    const isDepositTaken = await gates.takeDeposit(recorded)
    return {
      swap: recorded,
      step: isDepositTaken ? step : { kind: StepKind.Refuse, reason: FillRefusal.DepositTakenElsewhere },
      observed,
    }
  }
}
