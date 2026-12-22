import type { UnixSeconds } from '../domain/shared/time.js'
import { LegState, Shown, Side, type Observation } from '../domain/swap/leg.js'
import { Do, FillRefusal, next, waitingOn, type FillWindows, type Seen, type Step } from '../domain/swap/next.js'
import type { Swap } from '../domain/swap/swap.js'
import { SwapState } from '../domain/swap/swap_state.js'
import type { LegReader } from './legs/leg.js'

export interface Looked {
  readonly swap: Swap
  readonly step: Step
  readonly seen: Seen
}

const WAIT: Step = { do: Do.Wait }
const NOTHING: Seen = { from: { state: Shown.Unknown }, to: { state: Shown.Unknown } }

const isOver = (state: LegState): boolean => state === LegState.Claimed || state === LegState.Refunded

/** Asked in this order once nothing else stops the fill, and only then. */
export interface FillGates {
  /** An operator may hold a fill back; the swap then waits. */
  approved(swap: Swap): Promise<boolean>
  /** Takes the deposit for this swap alone. False when another swap already has it: the fill is refused. */
  takeDeposit(swap: Swap): Promise<boolean>
}

const NO_GATES: FillGates = { approved: async () => true, takeDeposit: async () => true }

const moved = (before: Swap, after: Swap): boolean =>
  before.state !== after.state || before.from.state !== after.from.state || before.to.state !== after.to.state

/**
 * One pass over one swap: reads both legs, records, decides. Changes nothing outside.
 * A pass that learned something new only records it; the step waits for the next one, which reads again.
 */
export const look = async (
  swap: Swap,
  legs: { readonly from: LegReader; readonly to: LegReader },
  now: UnixSeconds,
  windows: FillWindows,
  gates: FillGates = NO_GATES,
): Promise<Looked> => {
  if (SwapState.isTerminal(swap.state)) return { swap, step: WAIT, seen: NOTHING }
  const { from, to } = swap
  const UNREAD: Observation = { state: Shown.Unknown }
  // We never fill first, so before the deposit is locked nothing at the payout can be ours.
  const payoutPossible = to.state !== LegState.Pending || from.state === LegState.Locked
  const payout = !isOver(to.state) && payoutPossible ? await legs.to.observe(swap, now) : UNREAD
  // A fill the rail shows before it is on record is taken on before anything else is asked.
  const fillFound = to.state === LegState.Pending && (payout.state === Shown.Locked || payout.state === Shown.Claimed)
  // While our fill is in flight the deposit matters only if the fill may be sent again.
  const inFlight = to.state === LegState.Locking && !(payout.state === Shown.Pending && payout.mayResend)
  const deposit = !isOver(from.state) && !fillFound && !inFlight ? await legs.from.observe(swap, now) : UNREAD
  const seen: Seen = { from: deposit, to: payout }
  const recorded = swap.record(Side.From, seen.from, now).record(Side.To, seen.to, now)
  if (moved(swap, recorded)) return { swap: recorded, step: waitingOn(seen), seen }
  const step = next(recorded, seen, now, windows)
  if (step.do !== Do.Fill) return { swap: recorded, step, seen }
  if (!(await gates.approved(recorded))) return { swap: recorded, step: WAIT, seen }
  const ours = await gates.takeDeposit(recorded)
  return { swap: recorded, step: ours ? step : { do: Do.Refuse, reason: FillRefusal.DepositTakenElsewhere }, seen }
}
