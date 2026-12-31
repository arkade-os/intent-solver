import type { Amount } from '../shared/amount.js'
import { nonEmpty, type Brand, type ValueOf } from '../shared/brand.js'
import type { Rail } from '../shared/endpoint.js'
import type { Reason } from '../shared/reason.js'
import type { Duration, Timestamp } from '../shared/time.js'
import { LegAmountNotPositive, LegCannotMove } from './error.js'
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
  AssetSwap: 'asset_swap',
  /** A plain output paid inside the transaction that takes an offer: no contract of its own. */
  AssetSwapPayout: 'asset_swap_payout',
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

/** The values that go with a code. The text shown to a person is chosen by whoever displays it. */
export type Figures = Readonly<Record<string, string | number>>

/** Something a person should hear about while the swap goes on as it is. */
export interface Warning {
  readonly code: string
  readonly figures?: Figures
}

export type FactHistory = Readonly<Record<FactKind, readonly Reference[]>>

export type LegFacts = Partial<Record<FactKind, Reference>>

interface Held<S> {
  readonly state: S
  readonly units?: bigint
  /** When whoever put the value up can take it back. An estimate where the contract counts blocks. */
  readonly refundOpensAt?: Timestamp
  readonly reference?: Reference
  readonly warning?: Warning
}

/** `never`: the rail is certain nothing of ours left on this leg, whatever the swap has on record. */
export const Sent = { Never: 'never', Maybe: 'maybe' } as const
export type Sent = ValueOf<typeof Sent>

/** `safe`: sending the fill we started again cannot pay twice. */
export const Resend = { Safe: 'safe', Unsafe: 'unsafe' } as const
export type Resend = ValueOf<typeof Resend>

interface Pending extends Held<typeof ObservedState.Pending> {
  /** From funding until they can take it back with nobody's help. Absent when that is not asked for. */
  readonly unilateralRefundAfter?: Duration
  readonly sent: Sent
  readonly resend: Resend
}

/** What a fill sent now would be held to. A null `unilateralRefundAfter` says the rail has no such refund to wait out. */
export interface FillTerms {
  readonly refundOpensAt: Timestamp
  readonly unilateralRefundAfter: Duration | null
}

const termsOf = (fill?: FillTerms): Pick<Pending, 'refundOpensAt' | 'unilateralRefundAfter'> => {
  if (fill === undefined) {
    return {}
  }
  const { refundOpensAt, unilateralRefundAfter } = fill
  return unilateralRefundAfter === null ? { refundOpensAt } : { refundOpensAt, unilateralRefundAfter }
}

type HeldDetails = Omit<Held<never>, 'state'>

/**
 * What a rail says about a leg. `locked`: it cannot be undone before `refundOpensAt`. `claimed` and `refunded` only
 * once final. `unknown` whenever the rail cannot say for sure. `unusable`: the leg cannot be used as agreed;
 * `units` is what sits there for its owner to take back.
 */
export type Observation =
  | { readonly state: typeof ObservedState.Unknown }
  | {
      readonly state: typeof ObservedState.Unusable
      readonly reason: Reason
      readonly units?: bigint
      /** Names what sits there. With it the swap keeps the value as held, so that it can be handed back. */
      readonly reference?: Reference
      readonly sent: Sent
    }
  | Pending
  | Held<typeof ObservedState.Locked>
  | Held<typeof ObservedState.Refundable>
  | {
      readonly state: typeof ObservedState.Claimed
      readonly preimage?: Preimage
      readonly reference?: Reference
      readonly warning?: Warning
    }
  | { readonly state: typeof ObservedState.Refunded; readonly reference?: Reference }

type Seen<S extends keyof typeof ObservedState> = Extract<Observation, { readonly state: (typeof ObservedState)[S] }>

export const Observation = {
  unknown: (): Seen<'Unknown'> => ({ state: ObservedState.Unknown }),
  unusable: (reason: Reason, details: { readonly units?: bigint } = {}): Seen<'Unusable'> => ({
    state: ObservedState.Unusable,
    reason,
    ...details,
    sent: Sent.Maybe,
  }),
  /** Unusable with value at it. A reference names what sits there, so that it can be handed back. */
  unusableHolding: (
    reason: Reason,
    held: { readonly units: bigint; readonly reference: Reference | null },
  ): Seen<'Unusable'> => ({
    state: ObservedState.Unusable,
    reason,
    units: held.units,
    ...(held.reference === null ? {} : { reference: held.reference }),
    sent: Sent.Maybe,
  }),
  unusableNotSent: (reason: Reason): Seen<'Unusable'> => ({ state: ObservedState.Unusable, reason, sent: Sent.Never }),
  pending: (fill?: FillTerms): Seen<'Pending'> => ({
    state: ObservedState.Pending,
    ...termsOf(fill),
    sent: Sent.Maybe,
    resend: Resend.Unsafe,
  }),
  pendingNotSent: (): Seen<'Pending'> => ({ state: ObservedState.Pending, sent: Sent.Never, resend: Resend.Unsafe }),
  pendingNotSentResendable: (fill: FillTerms): Seen<'Pending'> => ({
    state: ObservedState.Pending,
    ...termsOf(fill),
    sent: Sent.Never,
    resend: Resend.Safe,
  }),
  pendingResendable: (pending: Seen<'Pending'>): Seen<'Pending'> => ({ ...pending, resend: Resend.Safe }),
  locked: (held: HeldDetails = {}): Seen<'Locked'> => ({ state: ObservedState.Locked, ...held }),
  refundable: (held: HeldDetails = {}): Seen<'Refundable'> => ({ state: ObservedState.Refundable, ...held }),
  claimed: (details: Omit<Seen<'Claimed'>, 'state'> = {}): Seen<'Claimed'> => ({
    state: ObservedState.Claimed,
    ...details,
  }),
  refunded: (reference?: Reference): Seen<'Refunded'> =>
    reference === undefined ? { state: ObservedState.Refunded } : { state: ObservedState.Refunded, reference },
}

export interface LegTerms {
  readonly rail: Rail
  readonly amount: Amount
  readonly contract: ContractKind
  readonly version: ContractVersion | null
}

// A payment we send is `locking` while in flight: it never waits locked, and never refunds.
// A payment held for us is never handed back by us: it goes back to its payer when it expires.
const UNREACHABLE_STATES: Partial<Record<ContractKind, Partial<Record<Side, readonly LegState[]>>>> = {
  [ContractKind.Lightning]: { [Side.From]: [Refunding], [Side.To]: [Locked, Refunding, Refunded] },
  [ContractKind.AssetSwap]: { [Side.From]: [Refunding, Refunded], [Side.To]: [Refunding, Refunded] },
  [ContractKind.AssetSwapPayout]: { [Side.To]: [Locked, Refunding, Refunded] },
}

const NO_FACTS: FactHistory = { funding: [], claim: [], refund: [] }

const withFacts = (history: FactHistory, added: LegFacts): FactHistory => {
  const next = { ...history }
  for (const kind of Object.keys(added) as FactKind[]) {
    const reference = added[kind]
    if (reference !== undefined && history[kind].at(-1) !== reference) {
      next[kind] = [...history[kind], reference]
    }
  }
  return next
}

export class Leg {
  private constructor(
    readonly side: Side,
    readonly terms: LegTerms,
    readonly state: LegState,
    readonly facts: FactHistory,
    readonly since: Timestamp,
    readonly refundOpensAt: Timestamp | null,
    /** When this move was last tried: `since`, until it is tried again. */
    readonly lastTriedAt: Timestamp,
  ) {}

  static open(side: Side, terms: LegTerms, at: Timestamp): Leg {
    if (terms.amount.isZero) {
      throw new LegAmountNotPositive(side)
    }
    return new Leg(side, terms, Pending, NO_FACTS, at, null, at)
  }

  static restore(
    side: Side,
    terms: LegTerms,
    state: LegState,
    facts: FactHistory,
    since: Timestamp,
    refundOpensAt: Timestamp | null = null,
    lastTriedAt: Timestamp = since,
  ): Leg {
    return new Leg(side, terms, state, facts, since, refundOpensAt, lastTriedAt)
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
    return moves.includes(to) && !UNREACHABLE_STATES[leg.contract]?.[leg.side]?.includes(to)
  }

  hasFacts(facts: LegFacts): boolean {
    return (Object.keys(facts) as FactKind[]).every(
      (kind) => facts[kind] === undefined || facts[kind] === this.fact(kind),
    )
  }

  static hasNothingOutIn(state: LegState): boolean {
    return state === LegState.Pending || state === LegState.Refunded
  }

  get hasNothingOut(): boolean {
    return Leg.hasNothingOutIn(this.state)
  }

  canMoveTo(state: LegState): boolean {
    return Leg.canTransition(this, this.state, state)
  }

  moveTo(state: LegState, at: Timestamp, facts: LegFacts = {}, refundOpensAt: Timestamp | null = null): Leg {
    if (!this.canMoveTo(state)) {
      throw new LegCannotMove(this.side, this.state, state)
    }
    const opensAt = refundOpensAt ?? this.refundOpensAt
    return new Leg(this.side, this.terms, state, withFacts(this.facts, facts), at, opensAt, at)
  }

  tryAgain(at: Timestamp): Leg {
    return new Leg(this.side, this.terms, this.state, this.facts, this.since, this.refundOpensAt, at)
  }

  record(facts: LegFacts, refundOpensAt: Timestamp | null = this.refundOpensAt): Leg {
    const known = withFacts(this.facts, facts)
    return new Leg(this.side, this.terms, this.state, known, this.since, refundOpensAt, this.lastTriedAt)
  }
}
