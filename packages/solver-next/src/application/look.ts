import type { UnixSeconds } from '../domain/shared/time.js'
import type { LegState, Observation } from '../domain/swap/leg.js'
import { next, type FillWindows, type Seen, type Step } from '../domain/swap/next.js'
import type { Swap } from '../domain/swap/swap.js'
import { SwapState } from '../domain/swap/swap_state.js'
import type { LegReader } from './legs/leg.js'

export interface Looked {
  readonly swap: Swap
  readonly step: Step
  readonly seen: Seen
}

const WAIT: Step = { do: 'wait' }
const NOTHING: Seen = { from: { state: 'unknown' }, to: { state: 'unknown' } }

const isOver = (state: LegState): boolean => state === 'claimed' || state === 'refunded'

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
  /** Asked last, once nothing else stops the fill. */
  mayFill: (swap: Swap) => Promise<boolean> = async () => true,
): Promise<Looked> => {
  if (SwapState.isTerminal(swap.state)) return { swap, step: WAIT, seen: NOTHING }
  const { from, to } = swap
  const UNREAD: Observation = { state: 'unknown' }
  // We never fill first, so before the deposit is locked nothing at the payout can be ours.
  const payoutPossible = to.state !== 'pending' || from.state === 'locked'
  const payout = !isOver(to.state) && payoutPossible ? await legs.to.observe(swap, now) : UNREAD
  // A fill the rail shows before it is on record is taken on before anything else is asked.
  const fillFound = to.state === 'pending' && (payout.state === 'locked' || payout.state === 'claimed')
  // While our fill is in flight the deposit matters only if the fill may be sent again.
  const inFlight = to.state === 'locking' && !(payout.state === 'pending' && payout.mayResend)
  const deposit = !isOver(from.state) && !fillFound && !inFlight ? await legs.from.observe(swap, now) : UNREAD
  const seen: Seen = { from: deposit, to: payout }
  const recorded = swap.record('from', seen.from, now).record('to', seen.to, now)
  if (moved(swap, recorded)) return { swap: recorded, step: WAIT, seen }
  const step = next(recorded, seen, now, windows)
  return { swap: recorded, step: step.do === 'fill' && !(await mayFill(recorded)) ? WAIT : step, seen }
}
