import type { Rail } from '../domain/shared/endpoint.js'
import { Reason, ReasonCode } from '../domain/shared/reason.js'
import type { Timestamp } from '../domain/shared/time.js'
import { LegState, Observation, type ContractKind } from '../domain/swap/leg.js'
import { StepKind, Step, waitingOn, type FillWindows, type Observations } from '../domain/swap/next_step.js'
import type { Swap } from '../domain/swap/swap.js'
import { SwapState } from '../domain/swap/swap_state.js'
import type { FillGates } from '../ports/gates.js'
import type { LegReader } from '../ports/leg.js'

export interface Decision {
  readonly swap: Swap
  readonly step: Step
  readonly observed: Observations
}

export interface LegEnd {
  readonly rail: Rail
  readonly contract: ContractKind
}

/** The pair of legs a route serves. */
export interface RouteEnds {
  readonly from: LegEnd
  readonly to: LegEnd
}

const UNREAD = Observation.unknown()
const UNOBSERVED: Observations = { from: UNREAD, to: UNREAD }

export const NO_GATES: FillGates = { isApproved: async () => true, takeDeposit: async () => true }

const isAt = (end: LegEnd, leg: LegEnd): boolean => end.rail === leg.rail && end.contract === leg.contract

/** One pair of rails: its legs, and what a fill on it must outlast. With legs that only read it can only decide. */
// TODO(shadow): drop the type parameters with `LegReader`: every route then has legs that act.
export class Route<From extends LegReader = LegReader, To extends LegReader = LegReader> {
  constructor(
    readonly ends: RouteEnds,
    readonly legs: { readonly from: From; readonly to: To },
    private readonly windows: FillWindows,
    readonly gates: FillGates = NO_GATES,
  ) {}

  serves(swap: Swap): boolean {
    return isAt(this.ends.from, swap.from) && isAt(this.ends.to, swap.to)
  }

  /**
   * One pass over one swap: reads both legs, records, decides. Changes nothing outside.
   * A pass that learned something new only records it; the step waits for the next one, which reads again.
   */
  async decide(swap: Swap, now: Timestamp): Promise<Decision> {
    if (SwapState.isTerminal(swap.state)) {
      return { swap, step: Step.wait(), observed: UNOBSERVED }
    }

    const observed = await this.observe(swap, now)
    const recorded = swap.recordAll(observed, now)
    if (recorded.hasMovedSince(swap)) {
      return { swap: recorded, step: waitingOn(observed), observed }
    }

    const step = recorded.nextStep(observed, now, this.windows)
    return { swap: recorded, step: await this.throughGates(recorded, step), observed }
  }

  private async observe(swap: Swap, now: Timestamp): Promise<Observations> {
    const to = swap.isPayoutWorthReading ? await this.legs.to.observe(swap, now) : UNREAD
    const from = swap.isDepositWorthReading(to) ? await this.legs.from.observe(swap, now) : UNREAD
    return { from, to }
  }

  private async throughGates(swap: Swap, step: Step): Promise<Step> {
    if (step.kind !== StepKind.Fill) {
      return step
    }
    if (!(await this.gates.isApproved(swap))) {
      return Step.wait()
    }
    if (await this.gates.takeDeposit(swap)) {
      return step
    }
    // A fill already started may be out: it is not sent again, and only a person can say how it ended.
    if (swap.to.state !== LegState.Pending) {
      return Step.halt(Reason.of(ReasonCode.DepositTakenElsewhere))
    }
    return Step.refuse(Reason.of(ReasonCode.DepositTakenElsewhere))
  }
}
