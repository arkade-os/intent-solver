import { type DomainError, IllegalTransition, InvalidValue, RuleViolated } from '../shared/error.js'
import type { RfqId, SwapId } from '../shared/ids.js'
import type { UnixSeconds } from '../shared/time.js'
import { Binding, BindingKind } from './binding.js'
import { Preimage, type Hashlock } from './hashlock.js'
import {
  ContractKind,
  FactKind,
  Leg,
  LegState,
  Shown,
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
  readonly at: UnixSeconds
}

const noted = (fact: FactKind, reference?: Reference): LegFacts =>
  reference === undefined ? {} : { [fact]: reference }

const FACT_SEEN = {
  [Shown.Pending]: FactKind.Funding,
  [Shown.Locked]: FactKind.Funding,
  [Shown.Claimed]: FactKind.Claim,
  [Shown.Refunded]: FactKind.Refund,
} as const

type OnRecord = Exclude<Observation, { readonly state: typeof Shown.Refundable }>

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
    const offer = args.from.contract === ContractKind.Offer || args.to.contract === ContractKind.Offer
    if (offer !== (args.binding.kind === BindingKind.Atomic)) {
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
  depositComesFrom(terms: LegTerms, at: UnixSeconds): Swap {
    if (!this.nothingMovedYet) throw this.illegal('the deposit can only change before anything has moved')
    const offer = terms.contract === ContractKind.Offer
    if (offer !== (this.binding.kind === BindingKind.Atomic)) {
      throw this.againstRule('an offer is atomic, and nothing else is')
    }
    return this.with({ from: Leg.open(Side.From, terms, at) })
  }

  /** Call this before sending on the rail, so a crash in between still leaves the payout on record. */
  startFill(at: UnixSeconds, funding?: Reference): Swap {
    return this.move(Side.To, LegState.Locking, at, noted(FactKind.Funding, funding))
  }

  /** A Lightning payment can fail for good; a signed transaction can still land. */
  get canAbortFill(): boolean {
    const { to } = this
    return (
      to.state === LegState.Locking && (to.contract === ContractKind.Lightning || to.fact(FactKind.Funding) === null)
    )
  }

  abortFill(at: UnixSeconds): Swap {
    if (this.to.state !== LegState.Locking) throw this.illegal(`to leg is ${this.to.state}, not locking`)
    if (!this.canAbortFill) throw this.againstRule('to leg has a transaction that may still land')
    return this.move(Side.To, LegState.Pending, at)
  }

  startSettle(at: UnixSeconds, claim?: Reference): Swap {
    return this.move(Side.From, LegState.Claiming, at, noted(FactKind.Claim, claim))
  }

  startRefund(at: UnixSeconds, refund?: Reference): Swap {
    return this.move(Side.To, LegState.Refunding, at, noted(FactKind.Refund, refund))
  }

  startClientRefund(at: UnixSeconds, refund?: Reference): Swap {
    return this.move(Side.From, LegState.Refunding, at, noted(FactKind.Refund, refund))
  }

  /**
   * Takes in what a rail shows. A leg never goes back: a rail behind us is lagging. A rail that contradicts
   * the record sticks the swap instead of throwing, since a throw would repeat on every pass.
   */
  record(side: Side, shown: Observation, at: UnixSeconds): Swap {
    if (shown.state === Shown.Unknown) return this
    // Whether a refund is open is for the decision. On the record the value is locked either way.
    const seen: OnRecord = shown.state === Shown.Refundable ? { ...shown, state: Shown.Locked } : shown
    // A fill we started and the rail is certain never left is taken back before anything else is judged.
    const neverLeft = 'nothingWentOut' in seen && seen.nothingWentOut === true && side === Side.To && this.canAbortFill
    const takenBack = neverLeft ? this.with({ to: this.to.moveTo(LegState.Pending, at) }) : this
    if (seen.state === Shown.Unusable) return takenBack.endedOn(seen.reason)
    if (neverLeft) return takenBack
    const leg = this[side]
    const facts = noted(FACT_SEEN[seen.state], seen.reference)
    const expiresAt = 'expiresAt' in seen ? (seen.expiresAt ?? leg.expiresAt) : leg.expiresAt
    // A refund begun and not yet landed still shows locked: nothing moved, but when it opens may now be known.
    const stillThere = seen.state === Shown.Locked && leg.state === LegState.Refunding
    if (seen.state === Shown.Pending || seen.state === leg.state || stillThere) {
      const nothingNew = leg.knows(facts) && expiresAt === leg.expiresAt
      return nothingNew ? this : this.with({ [side]: leg.record(facts, expiresAt) })
    }
    // A client who locked less than agreed has not paid yet: they may still top up, or take it back.
    const short = seen.state === Shown.Locked && side === Side.From && (seen.units ?? 0n) < leg.amount.units
    if (short) return this
    if (
      seen.state !== Shown.Locked &&
      leg.state === (seen.state === Shown.Claimed ? LegState.Refunded : LegState.Claimed)
    ) {
      return this.stuckOn(`${side} leg is ${leg.state}, the rail says ${seen.state}`)
    }
    if (!leg.canMoveTo(seen.state)) return this

    let known: Swap = this
    const { binding } = this
    if (seen.state === Shown.Claimed && binding.kind === BindingKind.Hashlock) {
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
    return known.with({ ...this.judged(legs), [side]: leg.moveTo(seen.state, at, facts, expiresAt) })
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

  // `refused` and `lost` are final. A stuck swap may be judged again. The same outcome twice changes nothing.
  private fail(outcome: SwapOutcome, reason: string): Swap {
    const current = this.outcome
    if (current === outcome) return this
    if (current !== null && current !== SwapOutcome.Stuck) throw this.illegal(`already ${current}`)
    const legs = this.legsState
    if (current === null && legs !== null && SwapState.isTerminal(legs)) throw this.illegal(`already ${legs}`)
    return this.with({ outcome, outcomeReason: reason })
  }

  // What a pair of legs that names no swap state means for us.
  private judged(legs: { from: LegState; to: LegState }): Partial<SwapProps> {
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

  private move(side: Side, state: LegState, at: UnixSeconds, facts: LegFacts = {}): Swap {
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
    // A failed swap still records what the rails do; only a live one must keep its legs coherent.
    const [from, to] = side === Side.From ? [state, this.to.state] : [this.from.state, state]
    const makesSense = this.outcome !== null || SwapState.derive(from, to) !== null
    return makesSense ? null : this.againstRule(`legs ${from}/${to} make no sense; fail the swap`)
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
