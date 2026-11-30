import { DomainError } from '../error.js'
import type { IntentId } from '../intent.js'
import type { Time } from '../intent.js'
import { value, type Value } from '../value.js'

export type LegId = string

/** Seen from the solver. */
export type Direction = 'in' | 'out'

/**
 * Where a leg's value is. `released` means it reached the one it was meant for; `returned` means it went back to the
 * one who put it up. `opening`, `releasing` and `returning` mark an act we started and have not yet seen land.
 */
export type LegState = 'absent' | 'opening' | 'locked' | 'releasing' | 'returning' | 'released' | 'returned'

const TRANSITIONS: Record<LegState, readonly LegState[]> = {
  // A rail may skip states between two looks: a leg can be locked and returned before we ever see it locked.
  absent: ['opening', 'locked', 'released', 'returned'],
  opening: ['absent', 'locked', 'released', 'returned'],
  locked: ['releasing', 'returning', 'released', 'returned'],
  releasing: ['released', 'returned'],
  returning: ['released', 'returned'],
  released: [],
  returned: [],
}

// How far along a leg is. A rail showing an earlier stage than ours is lagging, never a reason to go back.
const PROGRESS: Record<LegState, number> = {
  absent: 0,
  opening: 1,
  locked: 2,
  releasing: 3,
  returning: 3,
  released: 4,
  returned: 4,
}

/** Opaque to the domain: only the leg's rail reads it. */
export type Party = Readonly<Record<string, string>>

export interface Contract {
  readonly definition: string
  readonly arguments: Readonly<Record<string, string>>
  /** Where the value is paid, when the rail derives one. */
  readonly address?: string
}

interface CommonTerms {
  readonly id: LegId
  readonly value: Value
  readonly serves: IntentId
  /** When the one who put the value up can take it back. */
  readonly deadline: Time | null
  readonly payer?: Party
  readonly payee?: Party
  /** Where the value sits. For an in leg the client pays into it, so it is known when the plan is made. */
  readonly contract?: Contract
}

/** Its contract is written with the planned deadline; the rail reports the one in force. */
export interface InTerms extends CommonTerms {
  readonly direction: 'in'
  readonly collectWindow: number
}

export interface OutTerms extends CommonTerms {
  readonly direction: 'out'
}

export type LegTerms = InTerms | OutTerms

export type ContractTerms = Pick<LegTerms, 'id' | 'direction' | 'value' | 'payer' | 'payee' | 'deadline'>

/**
 * What a rail reports about a leg, in the one vocabulary every rail uses.
 * A rail reports `released` or `returned` only once final, and `locked` only once it cannot be undone before the
 * deadline. It reports a secret as soon as it sees one, on the leg where it saw it.
 */
export type Observation =
  | { readonly state: 'absent' | 'returned' | 'unknown'; readonly railRef?: string }
  | {
      readonly state: 'locked'
      readonly railRef?: string
      /** Rounded in our disfavour: for an in leg the earliest the payer could reclaim, for an out leg the latest. */
      readonly deadline?: Time
      /** How much is locked, in the leg's own asset. An in leg reported without it never counts as locked. */
      readonly units?: bigint
      readonly secret?: string
    }
  | {
      readonly state: 'released'
      readonly railRef?: string
      readonly secret?: string
      /** How much was released, when a client could have released less than agreed. */
      readonly units?: bigint
    }

interface Contradiction {
  readonly contradiction: string
}

export interface Leg {
  readonly id: LegId
  readonly direction: Direction
  readonly value: Value
  readonly serves: IntentId
  readonly payer?: Party
  readonly payee?: Party
  /** Zero for an out leg: we never collect one. */
  readonly collectWindow: number
  /** The deadline the plan gave, which the leg's contract was first written with. */
  readonly plannedDeadline: Time | null
  readonly state: LegState
  /** The deadline in force: planned at first, then as the rail reports it, or renewed for a late owed open. */
  readonly deadline: Time | null
  readonly contract: Contract | null
  readonly railRef: string | null
  readonly changedAt: Time
}

export namespace Leg {
  export function fromTerms(terms: LegTerms, at: Time): Leg {
    return {
      id: terms.id,
      direction: terms.direction,
      value: terms.value,
      serves: terms.serves,
      payer: terms.payer,
      payee: terms.payee,
      collectWindow: terms.direction === 'in' ? terms.collectWindow : 0,
      plannedDeadline: terms.deadline,
      state: 'absent',
      deadline: terms.direction === 'out' ? terms.deadline : null,
      contract: terms.contract ?? null,
      railRef: null,
      changedAt: at,
    }
  }

  export function restore(stored: Leg): Leg {
    if (!Object.hasOwn(TRANSITIONS, stored.state)) {
      throw new DomainError('invalid', `leg ${stored.id}: no state ${stored.state}`)
    }
    const { rail, asset, units } = stored.value
    return { ...stored, value: value(rail, asset, units) }
  }

  export function is(leg: Leg, ...states: LegState[]): boolean {
    return states.includes(leg.state)
  }

  export function isFinal(leg: Leg): boolean {
    return is(leg, 'released', 'returned')
  }

  export function isSecured(leg: Leg): boolean {
    return is(leg, 'locked', 'releasing', 'released')
  }

  /** Its value has reached the other side, or still could. */
  export function mayBeOut(leg: Leg): boolean {
    return !is(leg, 'absent', 'returned')
  }

  export function moveTo(leg: Leg, state: LegState, at: Time, deadline = leg.deadline): Leg {
    if (!TRANSITIONS[leg.state].includes(state)) {
      throw new DomainError('illegal_move', `leg ${leg.id} cannot go ${leg.state} -> ${state}`)
    }
    return { ...leg, state, changedAt: at, deadline }
  }

  /** Only while the open is on record and not yet sent. */
  export function bind(leg: Leg, contract: Contract): Leg {
    if (leg.state !== 'opening') {
      throw new DomainError('illegal_move', `leg ${leg.id} is ${leg.state}, not opening`)
    }
    return { ...leg, contract }
  }

  /**
   * Applies what the rail reports. A leg never moves backwards: a rail behind us is lagging, and an open we started
   * is not forgotten just because the rail does not show it yet.
   */
  export function observe(leg: Leg, observation: Observation, at: Time): Leg | Contradiction {
    const locked = observation.state === 'locked' ? observation : undefined
    const short = (units: bigint | undefined) =>
      leg.direction === 'in' && units !== undefined && units < leg.value.units
    // A client who locked less than agreed has not paid yet: they may still top up, or take it back.
    if (locked !== undefined && short(locked.units ?? 0n)) return leg
    if (observation.state === 'released' && short(observation.units)) {
      return { contradiction: `leg ${leg.id} was released short: ${observation.units} of ${leg.value.units}` }
    }

    const railRef = observation.railRef ?? leg.railRef
    const deadline = locked?.deadline ?? leg.deadline
    const unchanged = railRef === leg.railRef && deadline === leg.deadline
    const noted = unchanged ? leg : { ...leg, railRef, deadline }

    if (observation.state === 'unknown' || observation.state === leg.state) return noted
    if (PROGRESS[observation.state] > PROGRESS[leg.state]) return moveTo(noted, observation.state, at)
    // The rail reports the opposite final state to ours.
    if (PROGRESS[observation.state] === PROGRESS.released) {
      return { contradiction: `leg ${leg.id} is ${leg.state}, the rail says ${observation.state}` }
    }
    return noted
  }
}
