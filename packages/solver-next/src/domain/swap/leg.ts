import type { Amount } from '../shared/amount.js'
import { nonEmpty, type Brand, type ValueOf } from '../shared/brand.js'
import type { Rail } from '../shared/endpoint.js'
import { IllegalTransition, InvalidValue } from '../shared/error.js'
import type { UnixSeconds } from '../shared/time.js'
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

export const LEG_MOVES = {
  pending: ['locking', 'locked', 'claiming', 'claimed'],
  locking: ['pending', 'locked', 'claiming', 'claimed', 'refunding'],
  locked: ['claiming', 'claimed', 'refunding', 'refunded'],
  // `-> refunded`: our claim lost the race to the other side's refund. Without it a loss could not be recorded.
  claiming: ['claimed', 'refunded'],
  refunding: ['claiming', 'claimed', 'refunded'],
  claimed: [],
  refunded: [],
} as const satisfies Record<string, readonly string[]>

export type LegState = keyof typeof LEG_MOVES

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

export type FactHistory = Readonly<Record<FactKind, readonly Reference[]>>

export type LegFacts = Partial<Record<FactKind, Reference>>

/**
 * What a rail says about a leg. `locked`: it cannot be undone before `expiresAt`. `claimed` and `refunded` only
 * once final. `unknown` whenever the rail cannot say for sure. `unusable`: the leg cannot be used as agreed, in
 * the rail's own words; `units` is what sits there for its owner to take back.
 */
export type Observation =
  | { readonly state: 'unknown' }
  | {
      readonly state: 'unusable'
      readonly reason: string
      readonly units?: bigint
      /** The rail is certain that nothing of ours is out on this leg, whatever the swap has on record. */
      readonly nothingWentOut?: boolean
    }
  | {
      readonly state: 'pending' | 'locked'
      readonly units?: bigint
      /** When whoever put the value up can take it back. */
      readonly expiresAt?: UnixSeconds
      /** Seconds after funding until they can take it back with nobody's help. Absent when that is not asked for. */
      readonly refundAloneAfter?: number
      readonly reference?: Reference
      /** With `pending`: the rail is certain a fill we started never left. */
      readonly nothingWentOut?: boolean
      /** With `pending`: the rail cannot say whether a fill we started left, and sending it again is safe. */
      readonly mayResend?: boolean
    }
  | { readonly state: 'claimed'; readonly preimage?: Preimage; readonly reference?: Reference }
  | { readonly state: 'refunded'; readonly reference?: Reference }

export interface LegTerms {
  readonly rail: Rail
  readonly amount: Amount
  readonly contract: ContractKind
  readonly version: ContractVersion | null
}

// A payment we send is `locking` while in flight: it never waits locked, and never refunds.
const STATES_NEVER_ENTERED: Partial<Record<ContractKind, Partial<Record<Side, readonly LegState[]>>>> = {
  lightning: { to: ['locked', 'refunding', 'refunded'] },
  offer: { from: ['refunding', 'refunded'], to: ['refunding', 'refunded'] },
  payment: { to: ['locked', 'refunding', 'refunded'] },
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
    readonly expiresAt: UnixSeconds | null,
  ) {}

  static open(side: Side, terms: LegTerms, at: UnixSeconds): Leg {
    if (terms.amount.isZero) throw new InvalidValue(`${side} leg amount must be positive`)
    return new Leg(side, terms, 'pending', NO_FACTS, at, null)
  }

  static restore(
    side: Side,
    terms: LegTerms,
    state: LegState,
    facts: FactHistory,
    since: UnixSeconds,
    expiresAt: UnixSeconds | null = null,
  ): Leg {
    return new Leg(side, terms, state, facts, since, expiresAt)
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

  moveTo(state: LegState, at: UnixSeconds, facts: LegFacts = {}, expiresAt: UnixSeconds | null = null): Leg {
    if (!this.canMoveTo(state)) throw new IllegalTransition(`${this.side} leg cannot go ${this.state} -> ${state}`)
    const expires = expiresAt ?? this.expiresAt
    return new Leg(this.side, this.terms, state, withFacts(this.facts, facts), at, expires)
  }

  record(facts: LegFacts, expiresAt: UnixSeconds | null = this.expiresAt): Leg {
    return new Leg(this.side, this.terms, this.state, withFacts(this.facts, facts), this.since, expiresAt)
  }
}
