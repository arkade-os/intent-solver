import { type DomainError, IllegalTransition, InvalidValue, RuleViolated } from '../shared/error.js'
import type { RfqId, SwapId } from '../shared/ids.js'
import type { Timestamp } from '../shared/time.js'
import { Binding, BindingKind } from './binding.js'
import { Preimage, type Hashlock } from './hashlock.js'
import {
  ContractKind,
  FactKind,
  Leg,
  LegState,
  ObservedState,
  Side,
  type LegFacts,
  type LegTerms,
  type Observation,
  type Reference,
} from './leg.js'
import type { Quote } from './quote.js'
import { SwapOutcome, SwapState, type DerivedSwapState } from './swap_state.js'

export interface SwapProps {
  readonly id: SwapId
  readonly rfqId: RfqId | null
  readonly quote: Quote
  readonly binding: Binding
  readonly from: Leg
  readonly to: Leg
  readonly outcome: SwapOutcome | null
  readonly outcomeReason: string | null
}

export interface NewSwap {
  readonly id: SwapId
  readonly rfqId: RfqId | null
  readonly quote: Quote
  readonly binding: Binding
  readonly from: LegTerms
  readonly to: LegTerms
  readonly at: Timestamp
}

const noted = (fact: FactKind, reference?: Reference): LegFacts =>
  reference === undefined ? {} : { [fact]: reference }

const FACT_SEEN = {
  [ObservedState.Pending]: FactKind.Funding,
  [ObservedState.Locked]: FactKind.Funding,
  [ObservedState.Claimed]: FactKind.Claim,
  [ObservedState.Refunded]: FactKind.Refund,
} as const

type Readable = Exclude<Observation, { readonly state: typeof ObservedState.Unknown }>
type OnRecord = Exclude<Readable, { readonly state: typeof ObservedState.Refundable }>

const isSameMoment = (a: Timestamp | null, b: Timestamp | null): boolean =>
  a === null || b === null ? a === b : a.equals(b)

const lockedOnRecordEvenIfRefundable = (observation: Readable): OnRecord =>
  observation.state === ObservedState.Refundable ? { ...observation, state: ObservedState.Locked } : observation

export class Swap {
  private constructor(
    readonly id: SwapId,
    readonly rfqId: RfqId | null,
    readonly quote: Quote,
    readonly binding: Binding,
    readonly from: Leg,
    readonly to: Leg,
    readonly outcome: SwapOutcome | null,
    private readonly reason: string | null,
    /** What the store held at load. */
    readonly version: number,
  ) {}

  static quote(args: NewSwap): Swap {
    const hasAnOfferLeg = args.from.contract === ContractKind.Offer || args.to.contract === ContractKind.Offer
    if (hasAnOfferLeg !== (args.binding.kind === BindingKind.Atomic)) {
      throw new InvalidValue(`swap ${args.id}: an offer is atomic, and nothing else is`)
    }
    if (args.quote.expiredAt(args.at)) throw new RuleViolated(`swap ${args.id}: quote expired at creation`)
    const from = Leg.open(Side.From, args.from, args.at)
    const to = Leg.open(Side.To, args.to, args.at)
    return new Swap(args.id, args.rfqId, args.quote, args.binding, from, to, null, null, 0)
  }

  static restore(props: SwapProps, version: number): Swap {
    const { id, rfqId, quote, binding, from, to, outcome, outcomeReason } = props
    return new Swap(id, rfqId, quote, binding, from, to, outcome, outcomeReason, version)
  }

  get snapshot(): SwapProps {
    const { id, rfqId, quote, binding, from, to, outcome } = this
    return { id, rfqId, quote, binding, from, to, outcome, outcomeReason: this.reason }
  }

  get preimage(): Preimage | null {
    return this.binding.kind === BindingKind.Hashlock ? this.binding.preimage : null
  }

  get awaitsPreimage(): boolean {
    return this.binding.kind === BindingKind.Hashlock && this.binding.preimage === null
  }

  /** Throws for an atomic swap: a leg that needs a hash cannot serve one. */
  get hashlock(): Hashlock {
    if (this.binding.kind === BindingKind.Hashlock) return this.binding.hash
    throw new RuleViolated(`swap ${this.id} is atomic: it has no hashlock`)
  }

  get outcomeReason(): string | null {
    if (this.outcome !== null) return this.reason
    return this.legsState === null ? `legs ${this.from.state}/${this.to.state} contradict each other` : null
  }

  // The fallback is only reached by a restored row whose legs disagree: no command produces one.
  get state(): SwapState {
    return this.outcome ?? this.legsState ?? SwapOutcome.Stuck
  }

  get exposed(): boolean {
    return SwapState.isExposed(this.state)
  }

  get nothingMovedYet(): boolean {
    const untouched = (leg: Leg): boolean => leg.state === LegState.Pending && leg.fact(FactKind.Funding) === null
    return this.outcome === null && untouched(this.from) && untouched(this.to)
  }

  /** The payer deposits elsewhere than quoted: the one our hold invoice names turned out to be our own client. */
  depositComesFrom(terms: LegTerms, at: Timestamp): Swap {
    if (!this.nothingMovedYet) throw this.illegal('the deposit can only change before anything has moved')
    const depositIsAnOffer = terms.contract === ContractKind.Offer
    if (depositIsAnOffer !== (this.binding.kind === BindingKind.Atomic)) {
      throw this.againstRule('an offer is atomic, and nothing else is')
    }
    return this.with({ from: Leg.open(Side.From, terms, at) })
  }

  /** Call this before sending on the rail, so a crash in between still leaves the payout on record. */
  startFill(at: Timestamp, funding?: Reference): Swap {
    return this.move(Side.To, LegState.Locking, at, noted(FactKind.Funding, funding))
  }

  get canAbortFill(): boolean {
    const { to } = this
    const canFailForGood = to.contract === ContractKind.Lightning
    const noTransactionThatCouldStillLand = to.fact(FactKind.Funding) === null
    return to.state === LegState.Locking && (canFailForGood || noTransactionThatCouldStillLand)
  }

  abortFill(at: Timestamp): Swap {
    if (this.to.state !== LegState.Locking) throw this.illegal(`to leg is ${this.to.state}, not locking`)
    if (!this.canAbortFill) throw this.againstRule('to leg has a transaction that may still land')
    return this.move(Side.To, LegState.Pending, at)
  }

  startSettle(at: Timestamp, claim?: Reference): Swap {
    return this.move(Side.From, LegState.Claiming, at, noted(FactKind.Claim, claim))
  }

  startRefund(at: Timestamp, refund?: Reference): Swap {
    return this.move(Side.To, LegState.Refunding, at, noted(FactKind.Refund, refund))
  }

  startClientRefund(at: Timestamp, refund?: Reference): Swap {
    return this.move(Side.From, LegState.Refunding, at, noted(FactKind.Refund, refund))
  }

  /**
   * A leg never goes back: a rail behind us is lagging. A rail that contradicts the record sticks the swap
   * instead of throwing, since a throw would repeat on every pass.
   */
  record(side: Side, observation: Observation, at: Timestamp): Swap {
    if (observation.state === ObservedState.Unknown) return this
    const seen = lockedOnRecordEvenIfRefundable(observation)
    const ourFillNeverLeft =
      'nothingWentOut' in seen && seen.nothingWentOut === true && side === Side.To && this.canAbortFill
    const withFillTakenBack = ourFillNeverLeft ? this.with({ to: this.to.moveTo(LegState.Pending, at) }) : this
    if (seen.state === ObservedState.Unusable) return withFillTakenBack.endedOn(seen.reason)
    if (ourFillNeverLeft) return withFillTakenBack
    const leg = this[side]
    const facts = noted(FACT_SEEN[seen.state], seen.reference)
    const refundOpensAt = 'refundOpensAt' in seen ? (seen.refundOpensAt ?? leg.refundOpensAt) : leg.refundOpensAt
    const refundBegunNotYetLanded = seen.state === ObservedState.Locked && leg.state === LegState.Refunding
    if (seen.state === ObservedState.Pending || seen.state === leg.state || refundBegunNotYetLanded) {
      const nothingNew = leg.knows(facts) && isSameMoment(refundOpensAt, leg.refundOpensAt)
      return nothingNew ? this : this.with({ [side]: leg.record(facts, refundOpensAt) })
    }
    const clientMayStillTopUp =
      seen.state === ObservedState.Locked && side === Side.From && (seen.units ?? 0n) < leg.amount.units
    if (clientMayStillTopUp) return this
    const railSaysTheOppositeEnding =
      seen.state !== ObservedState.Locked &&
      leg.state === (seen.state === ObservedState.Claimed ? LegState.Refunded : LegState.Claimed)
    if (railSaysTheOppositeEnding) {
      return this.stuckOn(`${side} leg is ${leg.state}, the rail says ${seen.state}`)
    }
    if (!leg.canMoveTo(seen.state)) return this

    let known: Swap = this
    const { binding } = this
    if (seen.state === ObservedState.Claimed && binding.kind === BindingKind.Hashlock) {
      if (side === Side.From && binding.preimage === null) {
        return this.stuckOn('the from leg was collected and no preimage is known')
      }
      if (side === Side.To) {
        if (seen.preimage === undefined) return this
        if (!Preimage.opens(seen.preimage, binding.hash)) {
          return this.stuckOn('the to leg showed a preimage that does not open the hashlock')
        }
        known = this.with({ binding: Binding.hashlock(binding.hash, seen.preimage) })
      }
    }
    const legs = { from: this.from.state, to: this.to.state, [side]: seen.state }
    return known.with({
      ...this.endWhereLegsNameNoState(legs),
      [side]: leg.moveTo(seen.state, at, facts, refundOpensAt),
    })
  }

  // `stick` throws on a swap that already ended, and what a rail shows must never throw.
  private stuckOn(reason: string): Swap {
    return this.outcome === null && !SwapState.isTerminal(this.state) ? this.stick(reason) : this
  }

  private endedOn(reason: string): Swap {
    const nothingOut = this.to.state === LegState.Pending || this.to.state === LegState.Refunded
    return nothingOut && this.outcome === null && !SwapState.isTerminal(this.state)
      ? this.refuse(reason)
      : this.stuckOn(reason)
  }

  /** Nothing of ours went out. Asked of the leg: a stuck swap can hold legs that name no swap state. */
  refuse(reason: string): Swap {
    const refused = this.fail(SwapOutcome.Refused, reason)
    const nothingOut = this.to.state === LegState.Pending || this.to.state === LegState.Refunded
    if (refused !== this && !nothingOut) throw this.againstRule('our payout may be out, so it cannot be refused')
    return refused
  }

  markLost(reason: string): Swap {
    return this.fail(SwapOutcome.Lost, reason)
  }

  stick(reason: string): Swap {
    return this.fail(SwapOutcome.Stuck, reason)
  }

  get canRearm(): boolean {
    return this.rearmBlocked() === null
  }

  /** A stuck swap goes back to being driven: it can be collected, or nothing is out any more. */
  rearm(): Swap {
    const blocked = this.rearmBlocked()
    if (blocked !== null) throw blocked
    return this.with({ outcome: null, outcomeReason: null })
  }

  private fail(outcome: SwapOutcome, reason: string): Swap {
    const current = this.outcome
    if (current === outcome) return this
    const endedForGood = current !== null && current !== SwapOutcome.Stuck
    if (endedForGood) throw this.illegal(`already ${current}`)
    const legs = this.legsState
    if (current === null && legs !== null && SwapState.isTerminal(legs)) throw this.illegal(`already ${legs}`)
    return this.with({ outcome, outcomeReason: reason })
  }

  private endWhereLegsNameNoState(legs: { from: LegState; to: LegState }): Partial<SwapProps> {
    if (this.outcome !== null || SwapState.derive(legs.from, legs.to) !== null) return {}
    const { from, to } = legs
    const end = (outcome: SwapOutcome, outcomeReason: string) => ({ outcome, outcomeReason })
    if (to === LegState.Claimed && from === LegState.Refunded) {
      return end(SwapOutcome.Lost, 'the client claimed our payout and took the deposit back')
    }
    const nothingOut = to === LegState.Pending || to === LegState.Refunded
    const weHoldTheirs = from === LegState.Claiming || from === LegState.Claimed
    return nothingOut && !weHoldTheirs
      ? end(SwapOutcome.Refused, 'the deposit went back before anything of ours went out')
      : end(SwapOutcome.Stuck, `legs ${from}/${to} make no sense`)
  }

  private rearmBlocked(): DomainError | null {
    if (this.outcome !== SwapOutcome.Stuck)
      return this.illegal(`only a stuck swap is rearmed, this one is ${this.state}`)
    const resolved = this.preimage !== null || this.to.state === LegState.Refunded
    if (!resolved) return this.againstRule('no preimage is known and our payout is not back')
    return this.legsState === null ? this.againstRule(`legs ${this.from.state}/${this.to.state} make no sense`) : null
  }

  private move(side: Side, state: LegState, at: Timestamp, facts: LegFacts = {}): Swap {
    const blocked = this.blocked(side, state)
    if (blocked !== null) throw blocked
    return this.with({ [side]: this[side].moveTo(state, at, facts) })
  }

  private blocked(side: Side, state: LegState): DomainError | null {
    const leg = this[side]
    if (!leg.canMoveTo(state)) return this.illegal(`${side} leg cannot go ${leg.state} -> ${state}`)
    const collects = side === Side.From && (state === LegState.Claiming || state === LegState.Claimed)
    if (collects && this.awaitsPreimage) {
      return this.againstRule('the from leg cannot be collected before the preimage is known')
    }
    const [from, to] = side === Side.From ? [state, this.to.state] : [this.from.state, state]
    const stillLive = this.outcome === null
    const incoherent = stillLive && SwapState.derive(from, to) === null
    return incoherent ? this.againstRule(`legs ${from}/${to} make no sense; fail the swap`) : null
  }

  private with(changes: Partial<SwapProps>): Swap {
    return Swap.restore({ ...this.snapshot, ...changes }, this.version)
  }

  private illegal(why: string): DomainError {
    return new IllegalTransition(`swap ${this.id}: ${why}`)
  }

  private againstRule(why: string): DomainError {
    return new RuleViolated(`swap ${this.id}: ${why}`)
  }

  private get legsState(): DerivedSwapState | null {
    return SwapState.derive(this.from.state, this.to.state)
  }
}
