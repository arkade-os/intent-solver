import type { Timestamp } from '../domain/shared/time.js'
import { Observation } from '../domain/swap/leg.js'
import { StepKind, Step, waitingOn, type Observations } from '../domain/swap/next_step.js'
import type { Decision, Route } from '../domain/swap/route.js'
import type { Swap } from '../domain/swap/swap.js'
import { SwapState } from '../domain/swap/swap_state.js'
import type { FillGates } from '../ports/gates.js'
import type { FromLeg, LegReader, ToLeg } from '../ports/leg.js'

const UNREAD = Observation.unknown()
const UNOBSERVED: Observations = { from: UNREAD, to: UNREAD }

/** For a route whose fill nothing holds back and whose deposit no other swap can take. */
export const NO_GATES: FillGates = { isApproved: async () => true, takeDeposit: async () => true }

/** A route with the legs that read it and the gates its fill passes. With legs that only read it can only decide. */
// TODO(shadow): drop the type parameters with `LegReader`: every route then has legs that act.
export class RouteLegs<From extends LegReader = LegReader, To extends LegReader = LegReader> {
  constructor(
    readonly route: Route,
    readonly legs: { readonly from: From; readonly to: To },
    readonly gates: FillGates,
  ) {}

  /**
   * One pass over one swap: reads both legs, records, decides. Changes nothing outside.
   * A pass that learned something new only records it; the step waits for the next one, which reads again.
   */
  async decide(swap: Swap, now: Timestamp): Promise<Decision> {
    if (SwapState.isTerminal(swap.state)) {
      return { swap, step: swap.stepOnceOver(), observed: UNOBSERVED }
    }

    const observed = await this.observe(swap, now)
    const recorded = swap.recordAll(observed, now)
    if (recorded.hasMovedSince(swap)) {
      return { swap: recorded, step: waitingOn(observed), observed }
    }

    const step = recorded.nextStep(observed, now, this.route.windows)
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
    return (await this.gates.takeDeposit(swap)) ? step : swap.stepWithoutDeposit()
  }
}

/** A route whose legs can act, so a swap on it can be advanced. */
export type ActingRoute = RouteLegs<FromLeg, ToLeg>
