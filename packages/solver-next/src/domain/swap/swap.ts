import {
  ClaimBeforePreimage,
  DepositAlreadyMoved,
  DepositBindingMismatch,
  FillMayStillLand,
  NoHashlock,
  PayoutMayBeOut,
  QuoteBindingMismatch,
  QuoteExpiredAtCreation,
  RearmUnresolved,
} from '../shared/error.js'
import type { RfqId, SwapId } from '../shared/ids.js'
import { Reason, ReasonCode } from '../shared/reason.js'
import type { Duration, Timestamp } from '../shared/time.js'
import { Binding, BindingKind } from './binding.js'
import { AlreadyEnded, FillNotStarted, LegCannotMove, LegsMakeNoSense, MoveBreaksLegs, NotStuck } from './error.js'
import { Preimage, type Hashlock } from './hashlock.js'
import {
  ContractKind,
  FactKind,
  Leg,
  LegState,
  ObservedState,
  Resend,
  Sent,
  Side,
  type LegFacts,
  type LegTerms,
  type Observation,
  type Reference,
} from './leg.js'
import { Step, waitingOn, type FillWindows, type Observations } from './next_step.js'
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
  readonly outcomeReason: Reason | null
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

const factOf = (fact: FactKind, reference?: Reference): LegFacts =>
  reference === undefined ? {} : { [fact]: reference }

const FACT_OF_STATE = {
  [ObservedState.Pending]: FactKind.Funding,
  [ObservedState.Locked]: FactKind.Funding,
  [ObservedState.Claimed]: FactKind.Claim,
  [ObservedState.Refunded]: FactKind.Refund,
} as const

type Readable = Exclude<Observation, { readonly state: typeof ObservedState.Unknown }>
type OnRecord = Exclude<Readable, { readonly state: typeof ObservedState.Refundable }>

const isSameMoment = (a: Timestamp | null, b: Timestamp | null): boolean =>
  a === null || b === null ? a === b : a.equals(b)

const toRecordedState = (observation: Readable): OnRecord =>
  observation.state === ObservedState.Refundable ? { ...observation, state: ObservedState.Locked } : observation

type PendingPayout = Extract<Observation, { readonly state: typeof ObservedState.Pending }>

/** Whether the payout rail gave the terms a fill is checked against. */
const hasFillTerms = (payout: Observation): payout is PendingPayout & { readonly refundOpensAt: Timestamp } =>
  payout.state === ObservedState.Pending && payout.refundOpensAt !== undefined

const isOver = (state: LegState): boolean => state === LegState.Claimed || state === LegState.Refunded

export class Swap {
  private constructor(
    readonly id: SwapId,
    readonly rfqId: RfqId | null,
    readonly quote: Quote,
    readonly binding: Binding,
    readonly from: Leg,
    readonly to: Leg,
    readonly outcome: SwapOutcome | null,
    private readonly reason: Reason | null,
    /** What the store held at load. */
    readonly version: number,
  ) {}

  static quote(args: NewSwap): Swap {
    const hasAnOfferLeg = args.from.contract === ContractKind.AssetSwap || args.to.contract === ContractKind.AssetSwap
    if (hasAnOfferLeg !== (args.binding.kind === BindingKind.Atomic)) {
      throw new QuoteBindingMismatch(args.id)
    }
    if (args.quote.expiredAt(args.at)) {
      throw new QuoteExpiredAtCreation(args.id)
    }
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

  get isAwaitingPreimage(): boolean {
    return this.binding.kind === BindingKind.Hashlock && this.binding.preimage === null
  }

  /** Throws for an atomic swap: a leg that needs a hash cannot serve one. */
  get hashlock(): Hashlock {
    if (this.binding.kind === BindingKind.Hashlock) {
      return this.binding.hash
    }
    throw new NoHashlock(this.id)
  }

  get outcomeReason(): Reason | null {
    if (this.outcome !== null) {
      return this.reason
    }
    return this.legsState === null ? Reason.legsContradict(this.from.state, this.to.state) : null
  }

  // The fallback is only reached by a restored row whose legs disagree: no command produces one.
  get state(): SwapState {
    return this.outcome ?? this.legsState ?? SwapOutcome.Stuck
  }

  get isExposed(): boolean {
    return SwapState.isExposed(this.state)
  }

  get isUntouched(): boolean {
    const isLegUntouched = (leg: Leg): boolean => leg.state === LegState.Pending && leg.fact(FactKind.Funding) === null
    return this.outcome === null && isLegUntouched(this.from) && isLegUntouched(this.to)
  }

  get isDepositPending(): boolean {
    return this.from.state === LegState.Pending
  }

  get hasFillStarted(): boolean {
    return this.to.state !== LegState.Pending
  }

  /** Sent or about to be: only the rail can say which. */
  get isFilling(): boolean {
    return this.to.state === LegState.Locking
  }

  get isSettling(): boolean {
    return this.from.state === LegState.Claiming
  }

  get isRefunding(): boolean {
    return this.to.state === LegState.Refunding
  }

  /** The payer deposits elsewhere than quoted: the one our hold invoice names turned out to be our own client. */
  replaceDeposit(terms: LegTerms, at: Timestamp): Swap {
    if (!this.isUntouched) {
      throw new DepositAlreadyMoved(this.id)
    }
    const isOfferDeposit = terms.contract === ContractKind.AssetSwap
    if (isOfferDeposit !== (this.binding.kind === BindingKind.Atomic)) {
      throw new DepositBindingMismatch(this.id)
    }
    return this.with({ from: Leg.open(Side.From, terms, at) })
  }

  /** Call this before sending on the rail, so a crash in between still leaves the payout on record. */
  startFill(at: Timestamp, funding?: Reference): Swap {
    return this.move(Side.To, LegState.Locking, at, factOf(FactKind.Funding, funding))
  }

  /** Call this before sending a started fill again, so a pass that read the swap before it can end nothing. */
  resendFill(at: Timestamp): Swap {
    if (!this.isFilling) {
      throw new FillNotStarted(this.id, this.to.state)
    }
    return this.with({ to: this.to.tryAgain(at) })
  }

  get canAbortFill(): boolean {
    const { to } = this
    const canFailForGood = to.contract === ContractKind.Lightning
    const hasNoFundingTx = to.fact(FactKind.Funding) === null
    return this.isFilling && (canFailForGood || hasNoFundingTx)
  }

  abortFill(at: Timestamp): Swap {
    if (!this.isFilling) {
      throw new FillNotStarted(this.id, this.to.state)
    }
    if (!this.canAbortFill) {
      throw new FillMayStillLand(this.id)
    }
    return this.move(Side.To, LegState.Pending, at)
  }

  startSettle(at: Timestamp, claim?: Reference): Swap {
    return this.move(Side.From, LegState.Claiming, at, factOf(FactKind.Claim, claim))
  }

  startRefund(at: Timestamp, refund?: Reference): Swap {
    return this.move(Side.To, LegState.Refunding, at, factOf(FactKind.Refund, refund))
  }

  startClientRefund(at: Timestamp, refund?: Reference): Swap {
    return this.move(Side.From, LegState.Refunding, at, factOf(FactKind.Refund, refund))
  }

  /** A reference learned by acting, kept before the rail shows what came of it. */
  recordFact(side: Side, kind: FactKind, reference: Reference): Swap {
    return this.with({ [side]: this[side].record({ [kind]: reference }) })
  }

  /**
   * A leg never goes back: a rail behind us is lagging. A rail that contradicts the record halts the swap
   * instead of throwing, since a throw would repeat on every pass.
   */
  record(side: Side, observation: Observation, at: Timestamp): Swap {
    if (observation.state === ObservedState.Unknown) {
      return this
    }

    const seen = toRecordedState(observation)
    const isTakenBack =
      seen.state === ObservedState.Unusable || (seen.state === ObservedState.Pending && seen.resend === Resend.Unsafe)
    const wasNotSent = isTakenBack && seen.sent === Sent.Never
    const isFillUnsent = wasNotSent && side === Side.To && this.canAbortFill
    const aborted = isFillUnsent ? this.with({ to: this.to.moveTo(LegState.Pending, at) }) : this
    if (seen.state === ObservedState.Unusable) {
      return aborted.holding(side, seen.reference).endedOn(seen.reason)
    }
    if (isFillUnsent) {
      return aborted
    }

    const leg = this[side]
    const facts = factOf(FACT_OF_STATE[seen.state], seen.reference)
    const refundOpensAt = 'refundOpensAt' in seen ? (seen.refundOpensAt ?? leg.refundOpensAt) : leg.refundOpensAt
    const isRefundPending = seen.state === ObservedState.Locked && leg.state === LegState.Refunding
    if (seen.state === ObservedState.Pending || seen.state === leg.state || isRefundPending) {
      const isUnchanged = leg.hasFacts(facts) && isSameMoment(refundOpensAt, leg.refundOpensAt)
      return isUnchanged ? this : this.with({ [side]: leg.record(facts, refundOpensAt) })
    }

    const isUnderfunded =
      seen.state === ObservedState.Locked && side === Side.From && (seen.units ?? 0n) < leg.amount.units
    if (isUnderfunded) {
      return this
    }

    const isOutcomeContradicted =
      seen.state !== ObservedState.Locked &&
      leg.state === (seen.state === ObservedState.Claimed ? LegState.Refunded : LegState.Claimed)
    if (isOutcomeContradicted) {
      return this.stuckOn(Reason.railContradictsLeg({ side, recorded: leg.state, seen: seen.state }))
    }

    if (!leg.canMoveTo(seen.state)) {
      return this
    }

    let known: Swap = this
    const { binding } = this
    if (seen.state === ObservedState.Claimed && binding.kind === BindingKind.Hashlock) {
      if (side === Side.From && binding.preimage === null) {
        return this.stuckOn(Reason.of(ReasonCode.DepositClaimedWithoutPreimage))
      }
      if (side === Side.To) {
        if (seen.preimage === undefined) {
          return this
        }
        if (!Preimage.opens(seen.preimage, binding.hash)) {
          return this.stuckOn(Reason.of(ReasonCode.PreimageDoesNotOpenHashlock))
        }
        known = this.with({ binding: Binding.hashlock(binding.hash, seen.preimage) })
      }
    }

    const legs = { from: this.from.state, to: this.to.state, [side]: seen.state }
    return known.with({
      ...this.outcomeForLegs(legs),
      [side]: leg.moveTo(seen.state, at, facts, refundOpensAt),
    })
  }

  // Value that cannot be used as agreed still sits at the contract: locked, though the swap is about to end.
  private holding(side: Side, reference: Reference | undefined): Swap {
    const leg = this[side]
    if (reference === undefined || leg.state !== LegState.Pending) {
      return this
    }
    return this.with({ [side]: leg.moveTo(LegState.Locked, leg.since, factOf(FactKind.Funding, reference)) })
  }

  // `halt` throws on a swap that already ended, and what a rail shows must never throw.
  private stuckOn(reason: Reason): Swap {
    return this.outcome === null && !SwapState.isTerminal(this.state) ? this.halt(reason) : this
  }

  private endedOn(reason: Reason): Swap {
    const hasNothingOut = this.to.state === LegState.Pending || this.to.state === LegState.Refunded
    return hasNothingOut && this.outcome === null && !SwapState.isTerminal(this.state)
      ? this.refuse(reason)
      : this.stuckOn(reason)
  }

  /** Nothing of ours went out. Asked of the leg: a stuck swap can hold legs that name no swap state. */
  refuse(reason: Reason): Swap {
    const refused = this.fail(SwapOutcome.Refused, reason)
    const hasNothingOut = this.to.state === LegState.Pending || this.to.state === LegState.Refunded
    if (refused !== this && !hasNothingOut) {
      throw new PayoutMayBeOut(this.id)
    }
    return refused
  }

  markLost(reason: Reason): Swap {
    return this.fail(SwapOutcome.Lost, reason)
  }

  halt(reason: Reason): Swap {
    return this.fail(SwapOutcome.Stuck, reason)
  }

  /** Refused with the deposit still locked: nothing of ours is out, so it goes back to the client. */
  get hasDepositToReturn(): boolean {
    const hasNothingOut = this.to.state === LegState.Pending || this.to.state === LegState.Refunded
    const isOursToReturn = this.from.state === LegState.Locked && this.from.canMoveTo(LegState.Refunding)
    return this.outcome === SwapOutcome.Refused && hasNothingOut && isOursToReturn
  }

  /** Our payout came back to us with the deposit still locked: it goes back once that refund is final. */
  get hasDepositLeftAfterRefund(): boolean {
    const isPayoutBack = this.outcome === null && this.to.state === LegState.Refunded
    return isPayoutBack && this.from.state === LegState.Locked && this.from.canMoveTo(LegState.Refunding)
  }

  /** The payout we refunded reads claimed after all. The preimage is kept, and the deposit is a person's to claim. */
  haltOnClaimAfterRefund(preimage: Preimage): Swap {
    const { binding } = this
    if (!this.hasDepositLeftAfterRefund || binding.kind !== BindingKind.Hashlock) {
      return this
    }
    if (!Preimage.opens(preimage, binding.hash)) {
      return this
    }
    return this.with({
      binding: Binding.hashlock(binding.hash, preimage),
      outcome: SwapOutcome.Stuck,
      outcomeReason: Reason.of(ReasonCode.ClaimedAfterRefund),
    })
  }

  /** Halted over a question answered since: with both legs claimed nothing is left to a person. */
  liftHaltOnceSettled(): Swap {
    const isSettled = this.from.state === LegState.Claimed && this.to.state === LegState.Claimed
    return this.outcome === SwapOutcome.Stuck && isSettled ? this.with({ outcome: null, outcomeReason: null }) : this
  }

  get canRearm(): boolean {
    return this.outcome === SwapOutcome.Stuck && this.isResolved && this.legsState !== null
  }

  /** A stuck swap goes back to being driven: it can be collected, or nothing is out any more. */
  rearm(): Swap {
    if (this.outcome !== SwapOutcome.Stuck) {
      throw new NotStuck(this.id, this.state)
    }
    if (!this.isResolved) {
      throw new RearmUnresolved(this.id)
    }
    if (this.legsState === null) {
      throw new LegsMakeNoSense(this.id, this.from.state, this.to.state)
    }
    return this.with({ outcome: null, outcomeReason: null })
  }

  /**
   * Once filled, the client can claim the `to` leg until our refund opens, and only then do we hold the preimage:
   * the deposit must still be ours to settle after that.
   */
  fillRefusal(
    deposit: Observation,
    payout: { readonly refundOpensAt: Timestamp; readonly unilateralRefundAfter?: Duration },
    now: Timestamp,
    windows: FillWindows,
  ): Reason | null {
    return this.quote.expiredAt(now)
      ? Reason.of(ReasonCode.QuoteExpired)
      : this.resendRefusal(deposit, payout, now, windows)
  }

  /** A fill sent again is held to everything but the quote, which was live when the fill started. */
  private resendRefusal(
    deposit: Observation,
    payout: { readonly refundOpensAt: Timestamp; readonly unilateralRefundAfter?: Duration },
    now: Timestamp,
    windows: FillWindows,
  ): Reason | null {
    const needed = this.from.amount.units
    const isLockedInFull = deposit.state === ObservedState.Locked && (deposit.units ?? 0n) >= needed
    if (!isLockedInFull || deposit.refundOpensAt === undefined) {
      const held = 'units' in deposit ? (deposit.units ?? 0n) : 0n
      return Reason.depositNotLocked(held, needed)
    }
    const depositRefundOpensAt = deposit.refundOpensAt
    const { unilateralRefundAfter } = payout
    if (depositRefundOpensAt.isBefore(now.plus(windows.timeToSettle))) {
      return Reason.of(ReasonCode.SettleWindowTooShort)
    }
    if (depositRefundOpensAt.isBefore(payout.refundOpensAt.plus(windows.refundMargin))) {
      return Reason.of(ReasonCode.RefundOpensTooLate)
    }
    const unilateralOpensAt = unilateralRefundAfter === undefined ? undefined : now.plus(unilateralRefundAfter)
    if (
      unilateralOpensAt !== undefined &&
      depositRefundOpensAt.isBefore(unilateralOpensAt.plus(windows.unilateralMargin))
    ) {
      return Reason.of(ReasonCode.UnilateralRefundTooLate)
    }
    return null
  }

  recordAll(observed: Observations, at: Timestamp): Swap {
    return this.record(Side.From, observed.from, at).record(Side.To, observed.to, at)
  }

  /** A fill whose transaction is newly on record counts: the next pass can read how it landed. */
  hasMovedSince(before: Swap): boolean {
    const isFillTxNew = before.canAbortFill && !this.canAbortFill
    return (
      this.state !== before.state ||
      this.from.state !== before.from.state ||
      this.to.state !== before.to.state ||
      isFillTxNew
    )
  }

  /** Our payout can be out only once the deposit is locked or a fill was started. */
  get isPayoutWorthReading(): boolean {
    const canBeOut = this.to.state !== LegState.Pending || this.from.state === LegState.Locked
    return !isOver(this.to.state) && canBeOut
  }

  /** The deposit is not read while a fill is in flight, unless the rail says the fill may be sent again. */
  isDepositWorthReading(payout: Observation): boolean {
    const isFillUnrecorded =
      this.to.state === LegState.Pending &&
      (payout.state === ObservedState.Locked || payout.state === ObservedState.Claimed)
    const isFillInFlight = this.to.state === LegState.Locking
    const canResendFill = payout.state === ObservedState.Pending && payout.resend === Resend.Safe
    return !isOver(this.from.state) && !isFillUnrecorded && (!isFillInFlight || canResendFill)
  }

  /** The one decision, for every pair of rails. Record what the rails show first. */
  nextStep(observed: Observations, now: Timestamp, windows: FillWindows): Step {
    const { from, to } = this
    if (SwapState.isTerminal(this.state)) {
      return this.stepOnceOver()
    }
    // Order matters: claiming the deposit comes before refunding our payout.
    if (this.canClaimDeposit) {
      return Step.settle()
    }
    // Only a restored row can be in this state. Without the preimage the deposit cannot be claimed.
    if (to.state === LegState.Claimed && this.isAwaitingPreimage) {
      return Step.halt(Reason.of(ReasonCode.ClaimedWithoutPreimage))
    }
    if (this.isPayoutLocked && observed.to.state === ObservedState.Refundable) {
      return Step.refund()
    }
    if (to.state === LegState.Locking) {
      return this.stepWhileFilling(observed, now, windows)
    }
    if (to.state === LegState.Pending && from.state === LegState.Locked) {
      return this.stepBeforeFill(observed, now, windows)
    }
    if (from.state === LegState.Pending && this.quote.expiredAt(now)) {
      return Step.refuse(Reason.of(ReasonCode.QuoteExpired))
    }
    return waitingOn(observed)
  }

  /** Asked without reading a rail: a swap that is over has nothing to wait for, but may still need a person. */
  stepOnceOver(): Step {
    return this.isRefusedAfterPaying ? Step.halt(Reason.of(ReasonCode.RefusedHoldingPreimage)) : Step.wait()
  }

  /** The client was paid, so the swap is not over, whatever refused it. Nothing says where the deposit is. */
  private get isRefusedAfterPaying(): boolean {
    return this.outcome === SwapOutcome.Refused && this.preimage !== null
  }

  private get canClaimDeposit(): boolean {
    const { state } = this.from
    return this.preimage !== null && (state === LegState.Locked || state === LegState.Claiming)
  }

  private get isPayoutLocked(): boolean {
    return this.to.state === LegState.Locked || this.to.state === LegState.Refunding
  }

  private stepBeforeFill(observed: Observations, now: Timestamp, windows: FillWindows): Step {
    const payout = observed.to
    if (!hasFillTerms(payout)) {
      return waitingOn(observed)
    }
    const refusal = this.fillRefusal(observed.from, payout, now, windows)
    return refusal === null ? Step.fill() : Step.refuse(refusal)
  }

  private stepWhileFilling(observed: Observations, now: Timestamp, windows: FillWindows): Step {
    const payout = observed.to
    if (hasFillTerms(payout) && payout.resend === Resend.Safe) {
      const isSentNever = payout.sent === Sent.Never
      const refusal = isSentNever
        ? this.resendRefusal(observed.from, payout, now, windows)
        : this.fillRefusal(observed.from, payout, now, windows)
      if (refusal === null) {
        return Step.fill()
      }
      // The first attempt may be out unless the rail is certain: then only a person can say how it ended.
      return isSentNever ? Step.refuse(refusal) : Step.halt(refusal)
    }
    const { refundOpensAt } = this.to
    const isRefundDue = refundOpensAt !== null && now.isAtOrAfter(refundOpensAt)
    return isRefundDue ? Step.halt(Reason.of(ReasonCode.FillNeverSeen)) : waitingOn(observed)
  }

  /** Another swap holds the deposit. A fill already started may be out: it is not sent again, and only a person can say how it ended. */
  stepWithoutDeposit(): Step {
    const reason = Reason.of(ReasonCode.DepositTakenElsewhere)
    return this.hasFillStarted ? Step.halt(reason) : Step.refuse(reason)
  }

  private fail(outcome: SwapOutcome, reason: Reason): Swap {
    const current = this.outcome
    if (current === outcome) {
      return this
    }
    // A refused swap is over, but for two: the client was paid after all, or the deposit cannot be handed back.
    const isLeftToAPerson = outcome === SwapOutcome.Stuck && (this.isRefusedAfterPaying || this.hasDepositToReturn)
    const isFinal = current !== null && current !== SwapOutcome.Stuck && !isLeftToAPerson
    if (isFinal) {
      throw new AlreadyEnded(this.id, current)
    }
    const legs = this.legsState
    if (current === null && legs !== null && SwapState.isTerminal(legs)) {
      throw new AlreadyEnded(this.id, legs)
    }
    return this.with({ outcome, outcomeReason: reason })
  }

  private outcomeForLegs(legs: { from: LegState; to: LegState }): Partial<SwapProps> {
    if (this.outcome !== null || SwapState.derive(legs.from, legs.to) !== null) {
      return {}
    }
    const { from, to } = legs
    const end = (outcome: SwapOutcome, outcomeReason: Reason) => ({ outcome, outcomeReason })
    if (to === LegState.Claimed && from === LegState.Refunded) {
      return end(SwapOutcome.Lost, Reason.of(ReasonCode.ClientTookBoth))
    }
    const hasNothingOut = to === LegState.Pending || to === LegState.Refunded
    const hasTheirDeposit = from === LegState.Claiming || from === LegState.Claimed
    return hasNothingOut && !hasTheirDeposit
      ? end(SwapOutcome.Refused, Reason.of(ReasonCode.DepositReturnedBeforeFill))
      : end(SwapOutcome.Stuck, Reason.legsMakeNoSense(from, to))
  }

  private get isResolved(): boolean {
    return this.preimage !== null || this.to.state === LegState.Refunded
  }

  private move(side: Side, state: LegState, at: Timestamp, facts: LegFacts = {}): Swap {
    this.assertCanMove(side, state)
    return this.with({ [side]: this[side].moveTo(state, at, facts) })
  }

  private assertCanMove(side: Side, state: LegState): void {
    const leg = this[side]
    if (!leg.canMoveTo(state)) {
      throw new LegCannotMove(side, leg.state, state, this.id)
    }
    const isClaim = side === Side.From && (state === LegState.Claiming || state === LegState.Claimed)
    if (isClaim && this.isAwaitingPreimage) {
      throw new ClaimBeforePreimage(this.id)
    }
    const [from, to] = side === Side.From ? [state, this.to.state] : [this.from.state, state]
    const isLive = this.outcome === null
    const isIncoherent = isLive && SwapState.derive(from, to) === null
    if (isIncoherent) {
      throw new MoveBreaksLegs(this.id, from, to)
    }
  }

  private with(changes: Partial<SwapProps>): Swap {
    return Swap.restore({ ...this.snapshot, ...changes }, this.version)
  }

  private get legsState(): DerivedSwapState | null {
    return SwapState.derive(this.from.state, this.to.state)
  }
}
