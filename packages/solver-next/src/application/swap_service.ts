import type { Timestamp } from '../domain/shared/time.js'
import { ObservedState, type Observation } from '../domain/swap/leg.js'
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

const UNREAD: Observation = { state: ObservedState.Unknown }
const UNOBSERVED: Observations = { from: UNREAD, to: UNREAD }

const NO_GATES: FillGates = { isApproved: async () => true, takeDeposit: async () => true }

const REFUSE_DEPOSIT_TAKEN: Step = { kind: StepKind.Refuse, reason: FillRefusal.DepositTakenElsewhere }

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
    if (SwapState.isTerminal(swap.state)) return { swap, step: WAIT, observed: UNOBSERVED }

    const observed = await this.observe(swap, now)
    const recorded = swap.recordAll(observed, now)
    if (recorded.hasMovedSince(swap)) return { swap: recorded, step: waitingOn(observed), observed }

    const step = recorded.nextStep(observed, now, this.windows)
    return { swap: recorded, step: await this.throughGates(recorded, step), observed }
  }

  private async observe(swap: Swap, now: Timestamp): Promise<Observations> {
    const to = swap.isPayoutWorthReading ? await this.legs.to.observe(swap, now) : UNREAD
    const from = swap.isDepositWorthReading(to) ? await this.legs.from.observe(swap, now) : UNREAD
    return { from, to }
  }

  private async throughGates(swap: Swap, step: Step): Promise<Step> {
    if (step.kind !== StepKind.Fill) return step
    if (!(await this.gates.isApproved(swap))) return WAIT
    if (!(await this.gates.takeDeposit(swap))) return REFUSE_DEPOSIT_TAKEN
    return step
  }
}
