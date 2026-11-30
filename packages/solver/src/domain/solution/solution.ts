import { DomainError } from '../error.js'
import type { IntentId } from '../intent.js'
import type { Time } from '../intent.js'
import type { Value } from '../value.js'
import {
  Leg,
  type Contract,
  type Direction,
  type InTerms,
  type LegId,
  type LegState,
  type LegTerms,
  type Observation,
  type OutTerms,
} from './leg.js'
import { restoreLink, unlocks, type Atomic, type Hashlock, type Link } from './link.js'

export type SolutionId = string

interface PlanHeader {
  readonly id: SolutionId
  readonly strategy: string
  readonly intents: readonly IntentId[]
  /** The quote's end: no out leg is opened after it, unless we are already paid and owe it. */
  readonly validUntil: Time
}

/** Under a hashlock, what we pay out must come back to us by a known time if the client never claims it. */
type Reclaimable = OutTerms & { readonly deadline: Time }

export type Plan = PlanHeader &
  (
    | { readonly link: Hashlock; readonly legs: readonly (InTerms | Reclaimable)[] }
    | { readonly link: Atomic; readonly legs: readonly LegTerms[] }
  )

export type Act = 'open' | 'collect' | 'reclaim'

/** Why an act may not happen now. `wrong_leg`: the act is for the other direction. `one_transaction`: atomic legs settle together, never one by one. */
export type Refusal =
  | 'halted'
  | 'wrong_leg'
  | 'wrong_state'
  | 'closed'
  | 'not_secured'
  | 'expired'
  | 'deadline_unknown'
  | 'too_late'
  | 'one_transaction'
  | 'no_secret'
  | 'too_early'

export type Position =
  /** Nothing of ours is out, and the client has not locked everything yet. */
  | 'waiting'
  /** Nothing of ours is out, and everything the client owes is locked to us. */
  | 'secured'
  /** Some of ours is out and we are not paid yet. */
  | 'exposed'
  /** We are paid and we delivered. */
  | 'settled'
  /** We are paid, and some of what we promised is not delivered yet. */
  | 'owing'
  /** Nothing of ours is out, and none will go. */
  | 'unwound'
  /** We delivered and the client took theirs back. */
  | 'lost'
  /** We hold some of the client's value while none of ours is out. No act of ours leads here. */
  | 'irregular'

interface ActRule {
  readonly on: Direction
  readonly from: readonly LegState[]
  /** The state written before the act is sent, so a crash in between leaves it on record. */
  readonly begun: LegState
}

const ACTS: Record<Act, ActRule> = {
  // An open is sent once. A collect or a reclaim is repeated until the rail shows it final.
  open: { on: 'out', from: ['absent'], begun: 'opening' },
  collect: { on: 'in', from: ['locked', 'releasing'], begun: 'releasing' },
  reclaim: { on: 'out', from: ['locked', 'returning'], begun: 'returning' },
}

const planFlaw = ({ intents, link, legs }: Plan): string | null => {
  const countDistinct = (key: (leg: LegTerms) => unknown): number => new Set(legs.map(key)).size

  if (countDistinct((leg) => leg.id) !== legs.length) return 'leg ids repeat'
  const hasIn = legs.some((leg) => leg.direction === 'in')
  const hasOut = legs.some((leg) => leg.direction === 'out')
  if (!hasIn || !hasOut) return 'needs value coming in and value going out'
  if (legs.some((leg) => !intents.includes(leg.serves))) return 'a leg serves an intent the plan does not name'

  if (link.kind === 'atomic') {
    return countDistinct((leg) => leg.value.rail) === 1 ? null : 'one transaction lives on one rail'
  }
  if (legs.some((leg) => leg.contract === undefined)) return 'a leg needs its contract'
  if (countDistinct((leg) => JSON.stringify(leg.contract)) !== legs.length) return 'two legs share a contract'
  return null
}

/** Every function returns the same object when nothing changed: the solver saves only on a new one. */
export interface Solution {
  readonly id: SolutionId
  readonly intents: readonly IntentId[]
  readonly link: Link
  readonly validUntil: Time
  readonly committedAt: Time
  readonly legs: readonly Leg[]
  /** The preimage of the link's hash, once any rail showed it. */
  readonly secret: string | null
  readonly closeReason: string | null
  /** Set when a person must look. Nothing more of ours goes out until it is cleared. */
  readonly haltReason: string | null
}

export namespace Solution {
  /** The moment we are bound: from here the client may fund the in legs, and we owe what the plan says. */
  export function commit(plan: Plan, at: Time): Solution {
    const flaw = planFlaw(plan)
    if (flaw !== null) throw new DomainError('invalid', `plan ${plan.id}: ${flaw}`)
    if (at >= plan.validUntil) throw new DomainError('rule', `plan ${plan.id}: expired before it was committed`)
    return {
      id: plan.id,
      intents: plan.intents,
      link: plan.link,
      validUntil: plan.validUntil,
      committedAt: at,
      legs: plan.legs.map((terms) => Leg.fromTerms(terms, at)),
      secret: null,
      closeReason: null,
      haltReason: null,
    }
  }

  export function restore(stored: Solution): Solution {
    const link = restoreLink(stored.link)
    if (new Set(stored.legs.map((each) => each.id)).size !== stored.legs.length) {
      throw new DomainError('invalid', `solution ${stored.id}: leg ids repeat`)
    }
    if (stored.secret !== null && !unlocks(stored.secret, link)) {
      throw new DomainError('invalid', `solution ${stored.id}: its secret does not open its link`)
    }
    return { ...stored, link, legs: stored.legs.map(Leg.restore) }
  }

  export function leg(solution: Solution, id: LegId): Leg {
    const found = solution.legs.find((each) => each.id === id)
    if (found === undefined) throw new DomainError('invalid', `solution ${solution.id} has no leg ${id}`)
    return found
  }

  export function incoming(solution: Solution): readonly Leg[] {
    return solution.legs.filter((each) => each.direction === 'in')
  }

  export function outgoing(solution: Solution): readonly Leg[] {
    return solution.legs.filter((each) => each.direction === 'out')
  }

  function isPaid(solution: Solution): boolean {
    return incoming(solution).every((each) => each.state === 'released')
  }

  /** Paid, with the secret known: every out leg left is owed, however late. */
  function isOwed(solution: Solution): boolean {
    return solution.secret !== null && isPaid(solution)
  }

  export function position(solution: Solution): Position {
    const ins = incoming(solution)
    const outs = outgoing(solution)
    const delivered = outs.some((each) => each.state === 'released')

    if (isPaid(solution)) {
      if (!outs.every(Leg.isFinal)) return 'owing'
      return delivered ? 'settled' : 'irregular'
    }
    if (outs.some(Leg.mayBeOut)) {
      const clientTookBack = ins.some((each) => each.state === 'returned')
      return delivered && clientTookBack ? 'lost' : 'exposed'
    }
    // From here, nothing of ours is out.
    if (ins.some((each) => Leg.is(each, 'releasing', 'released'))) return 'irregular'
    if (solution.closeReason !== null || outs.some((each) => each.state === 'returned')) return 'unwound'
    return ins.every((each) => each.state === 'locked') ? 'secured' : 'waiting'
  }

  export function isDone(solution: Solution): boolean {
    const where = position(solution)
    // A loss can still leave legs to take: ours once its deadline passes, the client's with the secret.
    if (where === 'lost') return solution.legs.every((each) => Leg.is(each, 'absent', 'released', 'returned'))
    return where === 'settled' || where === 'unwound'
  }

  /** It ended with nothing locked and no secret out, so its intent may be quoted again. */
  export function isReusable(solution: Solution): boolean {
    return (
      solution.closeReason !== null &&
      solution.secret === null &&
      outgoing(solution).every((each) => each.state === 'absent') &&
      incoming(solution).every((each) => Leg.is(each, 'absent', 'returned'))
    )
  }

  export function exposure(solution: Solution): readonly Value[] {
    return isPaid(solution)
      ? []
      : outgoing(solution)
          .filter(Leg.mayBeOut)
          .map((each) => each.value)
  }

  /** Recorded even when it is bad news. A lying rail halts rather than throws: a throw would repeat every pass. */
  export function record(solution: Solution, legId: LegId, observation: Observation, at: Time): Solution {
    const observed = Leg.observe(leg(solution, legId), observation, at)
    // A contradiction halts, and a valid secret it carries is still kept: what is ours is still taken.
    const recorded = 'contradiction' in observed ? halt(solution, observed.contradiction) : withLeg(solution, observed)
    const secret = 'secret' in observation ? observation.secret : undefined
    if (secret === undefined || secret === solution.secret) return recorded
    if (!unlocks(secret, solution.link))
      return halt(recorded, `leg ${legId} showed a secret that does not open the hash`)
    return { ...recorded, secret }
  }

  export function refusal(solution: Solution, legId: LegId, act: Act, at: Time): Refusal | null {
    const target = leg(solution, legId)
    // Only an open adds to what we have out, so it is the only act a halt stops.
    if (act === 'open' && solution.haltReason !== null) return 'halted'
    if (target.direction !== ACTS[act].on) return 'wrong_leg'
    if (!ACTS[act].from.includes(target.state)) return 'wrong_state'

    switch (act) {
      case 'open':
        return openRefusal(solution, target, at)
      case 'collect':
        if (solution.link.kind === 'atomic') return 'one_transaction'
        return solution.secret === null ? 'no_secret' : null
      case 'reclaim':
        // Past its deadline the leg is ours again, secret out or not: the payee had until then to claim it.
        return target.deadline === null || at < target.deadline ? 'too_early' : null
    }
  }

  function openRefusal(solution: Solution, out: Leg, at: Time): Refusal | null {
    if (solution.closeReason !== null) return 'closed'
    // We never pay first: every in leg must be locked to us, or already ours.
    if (!incoming(solution).every(Leg.isSecured)) return 'not_secured'
    // Once we are paid, the rest is owed whatever the clock says.
    if (isOwed(solution)) return null
    if (at >= solution.validUntil) return 'expired'
    return solution.link.kind === 'hashlock' ? deadlineRefusal(solution, out, at) : null
  }

  /**
   * Under a hashlock, once we pay out the client can claim it with the secret until the out leg's deadline. We then
   * need that secret to collect each in leg before its payer can reclaim it.
   */
  function deadlineRefusal(solution: Solution, out: Leg, at: Time): Refusal | null {
    if (out.deadline === null) return 'deadline_unknown'
    const lastSecretAt = Math.max(at, out.deadline)
    for (const each of incoming(solution)) {
      if (each.deadline === null) return 'deadline_unknown'
      if (lastSecretAt + each.collectWindow > each.deadline) return 'too_late'
    }
    return null
  }

  /** Records the act as started. Save the result before acting on the rail: a crash in between leaves it on record. */
  export function begin(solution: Solution, legId: LegId, act: Act, at: Time): Solution {
    const why = refusal(solution, legId, act, at)
    if (why !== null) throw new DomainError('rule', `solution ${solution.id}: cannot ${act} ${legId}: ${why}`)
    const target = leg(solution, legId)
    const { begun } = ACTS[act]
    if (target.state === begun) return solution
    const deadline = act === 'open' ? openDeadline(solution, target, at) : target.deadline
    return withLeg(solution, Leg.moveTo(target, begun, at, deadline))
  }

  /** An owed leg opened late still gives the payee as long as the plan did, counted from now. */
  function openDeadline(solution: Solution, out: Leg, at: Time): Time | null {
    if (!isOwed(solution) || out.plannedDeadline === null || out.deadline === null) return out.deadline
    const plannedDuration = out.plannedDeadline - solution.committedAt
    return Math.max(out.deadline, at + plannedDuration)
  }

  export function bind(solution: Solution, legId: LegId, contract: Contract): Solution {
    return withLeg(solution, Leg.bind(leg(solution, legId), contract))
  }

  /** Undoes a started open. Only when it is certain nothing left our wallet. */
  export function abort(solution: Solution, legId: LegId, at: Time): Solution {
    return withLeg(solution, Leg.moveTo(leg(solution, legId), 'absent', at))
  }

  export function close(solution: Solution, reason: string): Solution {
    if (solution.closeReason !== null) return solution
    if (outgoing(solution).some(Leg.mayBeOut)) {
      throw new DomainError('rule', `solution ${solution.id}: our value may be out, so it cannot be closed`)
    }
    return { ...solution, closeReason: reason }
  }

  /** Keeps the first reason. */
  export function halt(solution: Solution, reason: string): Solution {
    return solution.haltReason !== null ? solution : { ...solution, haltReason: reason }
  }

  export function resume(solution: Solution): Solution {
    return solution.haltReason === null ? solution : { ...solution, haltReason: null }
  }

  function withLeg(solution: Solution, changed: Leg): Solution {
    const current = leg(solution, changed.id)
    if (changed === current) return solution
    return { ...solution, legs: solution.legs.map((each) => (each === current ? changed : each)) }
  }
}
