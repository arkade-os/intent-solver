import type { Time } from '../intent.js'
import { Leg, type LegId } from './leg.js'
import { Solution, type Act } from './solution.js'

export type Step =
  | { readonly do: 'wait' }
  | { readonly do: Act; readonly leg: LegId }
  | { readonly do: 'close' | 'halt'; readonly reason: string }

const WAIT: Step = { do: 'wait' }

// How long a started open with no deadline (an atomic one) may go unseen on its rail before a person looks.
const OPEN_SEEN_WITHIN = 60 * 60

const isStray = (leg: Leg, now: Time): boolean =>
  leg.state === 'opening' && now >= (leg.deadline ?? leg.changedAt + OPEN_SEEN_WITHIN)

export const nextStep = (solution: Solution, now: Time): Step => {
  if (Solution.isDone(solution)) return WAIT
  const position = Solution.position(solution)
  // We hold the client's value while none of ours is out: take nothing more until a person looks.
  if (position === 'irregular') {
    return solution.haltReason === null ? { do: 'halt', reason: 'we hold their value with ours back' } : WAIT
  }

  // Getting paid comes first, then taking ours back. Neither is stopped by a halt.
  for (const act of ['collect', 'reclaim'] as const) {
    const leg = solution.legs.find((each) => Solution.refusal(solution, each.id, act, now) === null)
    if (leg !== undefined) return { do: act, leg: leg.id }
  }
  if (solution.haltReason !== null) return WAIT

  // An open is never sent twice. One that was started and never showed up on the rail needs a person.
  const outs = Solution.outgoing(solution)
  const stray = outs.find((leg) => isStray(leg, now))
  if (stray !== undefined) return { do: 'halt', reason: `leg ${stray.id} was opened and never seen` }

  for (const out of outs) {
    const refusal = Solution.refusal(solution, out.id, 'open', now)
    if (refusal === null) return { do: 'open', leg: out.id }
    // Too late to pay safely, with nothing of ours out: give up and let the client reclaim.
    if ((refusal === 'too_late' || refusal === 'expired') && position === 'secured')
      return { do: 'close', reason: refusal }
    // Paid, nothing on its way, and this one cannot go: a person must look.
    const nothingInFlight = outs.every((leg) => leg.state === 'absent' || Leg.isFinal(leg))
    if (position === 'owing' && out.state === 'absent' && nothingInFlight) {
      return { do: 'halt', reason: `paid, but leg ${out.id} cannot be opened: ${refusal}` }
    }
  }
  if (position === 'waiting' && now >= solution.validUntil) return { do: 'close', reason: 'expired' }
  return WAIT
}
