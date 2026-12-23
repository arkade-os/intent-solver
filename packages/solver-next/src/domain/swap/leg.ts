import type { Amount } from '../shared/amount.js'
import { nonEmpty, type Brand, type ValueOf } from '../shared/brand.js'
import type { Rail } from '../shared/endpoint.js'
import { IllegalTransition, InvalidValue } from '../shared/error.js'
import type { Seconds, UnixSeconds } from '../shared/time.js'
import type { Preimage } from './hashlock.js'

export const Side = {
  From: 'from',
  To: 'to',
} as const

export type Side = ValueOf<typeof Side>

export const ContractKind = {
  Vhtlc: 'vhtlc',
  Lightning: 'lightning',
  OnchainHtlc: 'onchain-htlc',
  EvmHtlc: 'evm-htlc',
  Offer: 'offer',
  /** A plain output paid inside the transaction that takes an offer: no contract of its own. */
  Payment: 'payment',
} as const

export type ContractKind = ValueOf<typeof ContractKind>

export const LegState = {
  Pending: 'pending',
  Locking: 'locking',
  Locked: 'locked',
  Claiming: 'claiming',
  Claimed: 'claimed',
  Refunding: 'refunding',
  Refunded: 'refunded',
} as const

export type LegState = ValueOf<typeof LegState>

const { Pending, Locking, Locked, Claiming, Claimed, Refunding, Refunded } = LegState

export const LEG_MOVES: Readonly<Record<LegState, readonly LegState[]>> = {
  [Pending]: [Locking, Locked, Claiming, Claimed],
  [Locking]: [Pending, Locked, Claiming, Claimed, Refunding],
  [Locked]: [Claiming, Claimed, Refunding, Refunded],
  // `-> refunded`: our claim lost the race to the other side's refund. Without it a loss could not be recorded.
  [Claiming]: [Claimed, Refunded],
  [Refunding]: [Claiming, Claimed, Refunded],
  [Claimed]: [],
  [Refunded]: [],
}

/** The states a rail can show a leg in. */
export const ObservedState = {
  Unknown: 'unknown',
  Unusable: 'unusable',
  Pending,
  Locked,
  /** Still there, and whoever put it up can take it back now. Only the leg can say: contracts count in their own units. */
  Refundable: 'refundable',
  Claimed,
  Refunded,
} as const

export const FactKind = {
  Funding: 'funding',
  Claim: 'claim',
  Refund: 'refund',
} as const

export type FactKind = ValueOf<typeof FactKind>

export type Reference = Brand<string, 'Reference'>
export const Reference = { of: (value: string): Reference => nonEmpty('reference', value) }

export type ContractVersion = Brand<string, 'ContractVersion'>
export const ContractVersion = { of: (value: string): ContractVersion => nonEmpty('contract version', value) }

/** The numbers and names that go with a code. Whoever shows it to a person chooses the words. */
export type Figures = Readonly<Record<string, string | number>>

/** Something a person should hear about while the swap goes on as it is. */
export interface Warning {
  readonly code: string
  readonly figures?: Figures
}

export type FactHistory = Readonly<Record<FactKind, readonly Reference[]>>

export type LegFacts = Partial<Record<FactKind, Reference>>

/** Value that is there, or on its way. */
interface Held<S> {
  readonly state: S
  readonly units?: bigint
  /** When whoever put the value up can take it back. An estimate where the contract counts blocks. */
  readonly refundOpensAt?: UnixSeconds
  /** From funding until they can take it back with nobody's help. Absent when that is not asked for. */
  readonly refundAloneAfter?: Seconds
  readonly reference?: Reference
  /** With `pending`: the rail is certain a fill we started never left. */
  readonly nothingWentOut?: boolean
  /** With `pending`: the rail cannot say whether a fill we started left, and sending it again is safe. */
  readonly mayResend?: boolean
  readonly warning?: Warning
}

/**
 * What a rail says about a leg. `locked`: it cannot be undone before `refundOpensAt`. `claimed` and `refunded` only
 * once final. `unknown` whenever the rail cannot say for sure. `unusable`: the leg cannot be used as agreed, in
 * the rail's own words; `units` is what sits there for its owner to take back.
 */
export type Observation =
  | { readonly state: typeof ObservedState.Unknown }
  | {
      readonly state: typeof ObservedState.Unusable
      readonly reason: string
      readonly figures?: Figures
      readonly units?: bigint
      /** The rail is certain that nothing of ours is out on this leg, whatever the swap has on record. */
      readonly nothingWentOut?: boolean
    }
  | Held<typeof ObservedState.Pending>
  | Held<typeof ObservedState.Locked>
  | Held<typeof ObservedState.Refundable>
  | {
      readonly state: typeof ObservedState.Claimed
      readonly preimage?: Preimage
      readonly reference?: Reference
      readonly warning?: Warning
    }
  | { readonly state: typeof ObservedState.Refunded; readonly reference?: Reference }

export interface LegTerms {
  readonly rail: Rail
  readonly amount: Amount
  readonly contract: ContractKind
  readonly version: ContractVersion | null
}

// A payment we send is `locking` while in flight: it never waits locked, and never refunds.
const STATES_NEVER_ENTERED: Partial<Record<ContractKind, Partial<Record<Side, readonly LegState[]>>>> = {
  [ContractKind.Lightning]: { [Side.To]: [Locked, Refunding, Refunded] },
  [ContractKind.Offer]: { [Side.From]: [Refunding, Refunded], [Side.To]: [Refunding, Refunded] },
  [ContractKind.Payment]: { [Side.To]: [Locked, Refunding, Refunded] },
}

const NO_FACTS: FactHistory = { funding: [], claim: [], refund: [] }

const withFacts = (history: FactHistory, added: LegFacts): FactHistory => {
  const next = { ...history }
  for (const kind of Object.keys(added) as FactKind[]) {
    const reference = added[kind]
    if (reference !== undefined && history[kind].at(-1) !== reference) next[kind] = [...history[kind], reference]
  }
  return next
}

export class Leg {
  private constructor(
    readonly side: Side,
    readonly terms: LegTerms,
    readonly state: LegState,
    readonly facts: FactHistory,
    readonly since: UnixSeconds,
    readonly refundOpensAt: UnixSeconds | null,
  ) {}

  static open(side: Side, terms: LegTerms, at: UnixSeconds): Leg {
    if (terms.amount.isZero) throw new InvalidValue(`${side} leg amount must be positive`)
    return new Leg(side, terms, Pending, NO_FACTS, at, null)
  }

  static restore(
    side: Side,
    terms: LegTerms,
    state: LegState,
    facts: FactHistory,
    since: UnixSeconds,
    refundOpensAt: UnixSeconds | null = null,
  ): Leg {
    return new Leg(side, terms, state, facts, since, refundOpensAt)
  }

  get rail(): Rail {
    return this.terms.rail
  }
  get amount(): Amount {
    return this.terms.amount
  }
  get contract(): ContractKind {
    return this.terms.contract
  }

  fact(kind: FactKind): Reference | null {
    return this.facts[kind].at(-1) ?? null
  }

  static canTransition(leg: { side: Side; contract: ContractKind }, from: LegState, to: LegState): boolean {
    const moves: readonly LegState[] = LEG_MOVES[from]
    return moves.includes(to) && !STATES_NEVER_ENTERED[leg.contract]?.[leg.side]?.includes(to)
  }

  knows(facts: LegFacts): boolean {
    return (Object.keys(facts) as FactKind[]).every(
      (kind) => facts[kind] === undefined || facts[kind] === this.fact(kind),
    )
  }

  canMoveTo(state: LegState): boolean {
    return Leg.canTransition(this, this.state, state)
  }

  moveTo(state: LegState, at: UnixSeconds, facts: LegFacts = {}, refundOpensAt: UnixSeconds | null = null): Leg {
    if (!this.canMoveTo(state)) throw new IllegalTransition(`${this.side} leg cannot go ${this.state} -> ${state}`)
    const opensAt = refundOpensAt ?? this.refundOpensAt
    return new Leg(this.side, this.terms, state, withFacts(this.facts, facts), at, opensAt)
  }

  record(facts: LegFacts, refundOpensAt: UnixSeconds | null = this.refundOpensAt): Leg {
    return new Leg(this.side, this.terms, this.state, withFacts(this.facts, facts), this.since, refundOpensAt)
  }
}
