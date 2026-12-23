import type { UnixSeconds } from '../domain/shared/time.js'
import { LegState, ObservedState, Side, type Observation } from '../domain/swap/leg.js'
import {
  StepKind,
  FillRefusal,
  nextStep,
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

const WAIT: Step = { kind: StepKind.Wait }
const NOTHING: Observations = { from: { state: ObservedState.Unknown }, to: { state: ObservedState.Unknown } }

const isOver = (state: LegState): boolean => state === LegState.Claimed || state === LegState.Refunded

const NO_GATES: FillGates = { approved: async () => true, takeDeposit: async () => true }

const moved = (before: Swap, after: Swap): boolean =>
  before.state !== after.state || before.from.state !== after.from.state || before.to.state !== after.to.state

/**
 * One pass over one swap: reads both legs, records, decides. Changes nothing outside.
 * A pass that learned something new only records it; the step waits for the next one, which reads again.
 */
export const decide = async (
  swap: Swap,
  legs: { readonly from: LegReader; readonly to: LegReader },
  now: UnixSeconds,
  windows: FillWindows,
  gates: FillGates = NO_GATES,
): Promise<Decision> => {
  if (SwapState.isTerminal(swap.state)) return { swap, step: WAIT, observed: NOTHING }
  const { from, to } = swap
  const UNREAD: Observation = { state: ObservedState.Unknown }
  // We never fill first.
  const payoutCouldBeOurs = to.state !== LegState.Pending || from.state === LegState.Locked
  const payout = !isOver(to.state) && payoutCouldBeOurs ? await legs.to.observe(swap, now) : UNREAD
  const fillFoundBeforeItWasRecorded =
    to.state === LegState.Pending && (payout.state === ObservedState.Locked || payout.state === ObservedState.Claimed)
  const fillInFlight = to.state === LegState.Locking
  const fillMayBeSentAgain = payout.state === ObservedState.Pending && payout.mayResend === true
  const depositStillMatters =
    !isOver(from.state) && !fillFoundBeforeItWasRecorded && (!fillInFlight || fillMayBeSentAgain)
  const deposit = depositStillMatters ? await legs.from.observe(swap, now) : UNREAD
  const observed: Observations = { from: deposit, to: payout }
  const recorded = swap.record(Side.From, observed.from, now).record(Side.To, observed.to, now)
  if (moved(swap, recorded)) return { swap: recorded, step: waitingOn(observed), observed }
  const step = nextStep(recorded, observed, now, windows)
  if (step.kind !== StepKind.Fill) return { swap: recorded, step, observed }
  if (!(await gates.approved(recorded))) return { swap: recorded, step: WAIT, observed }
  const depositIsOurs = await gates.takeDeposit(recorded)
  return {
    swap: recorded,
    step: depositIsOurs ? step : { kind: StepKind.Refuse, reason: FillRefusal.DepositTakenElsewhere },
    observed,
  }
}
