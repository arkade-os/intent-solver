import type { Asset } from './asset.js'
import type { ValueOf } from './brand.js'
import type { SwapId } from './ids.js'
import type { Reason } from './reason.js'

export const ErrorKind = {
  Invalid: 'invalid',
  NotFound: 'not_found',
  Conflict: 'conflict',
  RuleViolated: 'rule_violated',
  Blocked: 'blocked',
  NotSent: 'not_sent',
  Deferred: 'deferred',
} as const

export type ErrorKind = ValueOf<typeof ErrorKind>

/** Every code of the package, also of the errors declared in `domain/swap/error.ts`. */
export const ErrorCode = {
  EmptyValue: 'empty_value',
  BpsOutOfRange: 'bps_out_of_range',
  NegativeAmount: 'negative_amount',
  AssetMismatch: 'asset_mismatch',
  InvalidDuration: 'invalid_duration',
  InvalidTimestamp: 'invalid_timestamp',
  NotHex32: 'not_hex32',
  RouteRegisteredTwice: 'route_registered_twice',
  QuoteBindingMismatch: 'quote_binding_mismatch',
  LegAmountNotPositive: 'leg_amount_not_positive',

  DepositAlreadyMoved: 'deposit_already_moved',
  FillNotStarted: 'fill_not_started',
  NotStuck: 'not_stuck',
  AlreadyEnded: 'already_ended',
  LegCannotMove: 'leg_cannot_move',

  QuoteExpiredAtCreation: 'quote_expired_at_creation',
  NoHashlock: 'no_hashlock',
  DepositBindingMismatch: 'deposit_binding_mismatch',
  FillMayStillLand: 'fill_may_still_land',
  PayoutMayBeOut: 'payout_may_be_out',
  RearmUnresolved: 'rearm_unresolved',
  ClaimBeforePreimage: 'claim_before_preimage',
  UnrecordedFill: 'unrecorded_fill',
  SettleWithoutPreimage: 'settle_without_preimage',
  PreimageDoesNotOpen: 'preimage_does_not_open',
  HeldPaymentNotRefunded: 'held_payment_not_refunded',
  NotAnOutpoint: 'not_an_outpoint',
  NoOutpointToRefund: 'no_outpoint_to_refund',
  ClaimRevealedWrongPreimage: 'claim_revealed_wrong_preimage',
  OfferDepositNotSettled: 'offer_deposit_not_settled',
  OfferDepositNotRefunded: 'offer_deposit_not_refunded',
  ClaimWithoutPreimage: 'claim_without_preimage',
  ShortLockupUnproven: 'short_lockup_unproven',
  RefundBeforeRefusal: 'refund_before_refusal',
  QuoteWithoutExpiry: 'quote_without_expiry',
  AnsweringNodeUnread: 'answering_node_unread',
  FailureOnUnreadNode: 'failure_on_unread_node',
  FailureOnOtherNode: 'failure_on_other_node',
  DepositWithoutDeadline: 'deposit_without_deadline',
  DepositEndsTooSoon: 'deposit_ends_too_soon',
  Unhandled: 'unhandled',
  NotOneOf: 'not_one_of',
  LegsMakeNoSense: 'legs_make_no_sense',
  MoveBreaksLegs: 'move_breaks_legs',
  FillWithoutOutpoint: 'fill_without_outpoint',
  NoRowState: 'no_row_state',
  NoWordForLegState: 'no_word_for_leg_state',
  RefundUnaffordable: 'refund_unaffordable',
  PreimageMismatch: 'preimage_mismatch',

  SwapChangedSinceLoad: 'swap_changed_since_load',
  SwapChangedDuringSave: 'swap_changed_during_save',
  FundingBeingSigned: 'funding_being_signed',
  FundingSignedFirst: 'funding_signed_first',

  SwapNotFound: 'swap_not_found',
  UnknownRoute: 'unknown_route',

  RefundNotOpen: 'refund_not_open',
  LockupEmptyUnproven: 'lockup_empty_unproven',
  PaymentNeverStarted: 'payment_never_started',
  OfferDepositGone: 'offer_deposit_gone',

  LockupNotFunded: 'lockup_not_funded',
  OfferFillNotSent: 'offer_fill_not_sent',

  FillBlocked: 'fill_blocked',
  SettleBlocked: 'settle_blocked',
  RefundBlocked: 'refund_blocked',
} as const

export type ErrorCode = ValueOf<typeof ErrorCode>

/** The words the messages already name each table's swaps with. */
export const SwapStore = {
  LightningSend: 'send',
  LightningReceive: 'receive',
  OnchainSend: 'onchain send',
  AssetRfq: 'asset',
} as const

export type SwapStore = ValueOf<typeof SwapStore>

export abstract class DomainError extends Error {
  abstract readonly code: ErrorCode
  abstract readonly kind: ErrorKind

  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

export abstract class InvalidValue extends DomainError {
  readonly kind = ErrorKind.Invalid
}

export abstract class IllegalTransition extends DomainError {
  readonly kind = ErrorKind.RuleViolated
}

export abstract class RuleViolated extends DomainError {
  readonly kind = ErrorKind.RuleViolated
}

/** Another writer saved the swap first. Nothing was written over it: load it again. */
export abstract class StaleSwap extends DomainError {
  readonly kind = ErrorKind.Conflict
}

export abstract class NothingSent extends DomainError {
  readonly kind = ErrorKind.NotSent
}

/** Certain that nothing moved, and nothing says it never will: the fill is taken back and a later pass decides anew. */
export abstract class FillDeferred extends DomainError {
  readonly kind = ErrorKind.Deferred
}

export class EmptyValue extends InvalidValue {
  readonly code = ErrorCode.EmptyValue

  constructor(readonly what: string) {
    super(`${what} must not be empty`)
  }
}

export class BpsOutOfRange extends InvalidValue {
  readonly code = ErrorCode.BpsOutOfRange

  constructor(
    readonly what: string,
    readonly value: number,
  ) {
    super(`${what} must be 0..9999 bps, got ${value}`)
  }
}

export class NegativeAmount extends InvalidValue {
  readonly code = ErrorCode.NegativeAmount

  constructor(
    readonly asset: Asset,
    readonly units: bigint,
  ) {
    super(`amount of ${asset} cannot be negative: ${units}`)
  }
}

export class AssetMismatch extends InvalidValue {
  readonly code = ErrorCode.AssetMismatch

  constructor(
    readonly asset: Asset,
    readonly other: Asset,
  ) {
    super(`cannot combine ${asset} with ${other}`)
  }
}

export class InvalidDuration extends InvalidValue {
  readonly code = ErrorCode.InvalidDuration

  constructor(readonly value: number) {
    super(`not a duration in seconds: ${value}`)
  }
}

export class InvalidTimestamp extends InvalidValue {
  readonly code = ErrorCode.InvalidTimestamp

  constructor(readonly value: number) {
    super(`not a unix timestamp in seconds: ${value}`)
  }
}

export class NotHex32 extends InvalidValue {
  readonly code = ErrorCode.NotHex32

  constructor(readonly what: string) {
    super(`${what} must be 32 bytes of lowercase hex`)
  }
}

export class RouteRegisteredTwice extends InvalidValue {
  readonly code = ErrorCode.RouteRegisteredTwice

  constructor(readonly route: string) {
    super(`route ${route} is registered twice`)
  }
}

export class QuoteBindingMismatch extends InvalidValue {
  readonly code = ErrorCode.QuoteBindingMismatch

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: an offer is atomic, and nothing else is`)
  }
}

export class DepositAlreadyMoved extends IllegalTransition {
  readonly code = ErrorCode.DepositAlreadyMoved

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the deposit can only change before anything has moved`)
  }
}

export class QuoteExpiredAtCreation extends RuleViolated {
  readonly code = ErrorCode.QuoteExpiredAtCreation

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: quote expired at creation`)
  }
}

export class NoHashlock extends RuleViolated {
  readonly code = ErrorCode.NoHashlock

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId} is atomic: it has no hashlock`)
  }
}

export class DepositBindingMismatch extends RuleViolated {
  readonly code = ErrorCode.DepositBindingMismatch

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: an offer is atomic, and nothing else is`)
  }
}

export class FillMayStillLand extends RuleViolated {
  readonly code = ErrorCode.FillMayStillLand

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: to leg has a transaction that may still land`)
  }
}

export class PayoutMayBeOut extends RuleViolated {
  readonly code = ErrorCode.PayoutMayBeOut

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: our payout may be out, so it cannot be refused`)
  }
}

export class RearmUnresolved extends RuleViolated {
  readonly code = ErrorCode.RearmUnresolved

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: no preimage is known and our payout is not back`)
  }
}

export class ClaimBeforePreimage extends RuleViolated {
  readonly code = ErrorCode.ClaimBeforePreimage

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the from leg cannot be collected before the preimage is known`)
  }
}

export class UnrecordedFill extends RuleViolated {
  readonly code = ErrorCode.UnrecordedFill

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: deposit not handed back: the rail shows a fill the swap has no record of`)
  }
}

export class SettleWithoutPreimage extends RuleViolated {
  readonly code = ErrorCode.SettleWithoutPreimage

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: no preimage to settle the hold with`)
  }
}

export class PreimageDoesNotOpen extends RuleViolated {
  readonly code = ErrorCode.PreimageDoesNotOpen

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the preimage does not open the hashlock`)
  }
}

export class HeldPaymentNotRefunded extends RuleViolated {
  readonly code = ErrorCode.HeldPaymentNotRefunded

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: a held payment is not handed back, it expires`)
  }
}

export class NotAnOutpoint extends RuleViolated {
  readonly code = ErrorCode.NotAnOutpoint

  constructor(readonly reference: string) {
    super(`not an outpoint: ${reference}`)
  }
}

export class NoOutpointToRefund extends RuleViolated {
  readonly code = ErrorCode.NoOutpointToRefund

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: no funded outpoint recorded to refund`)
  }
}

export class ClaimRevealedWrongPreimage extends RuleViolated {
  readonly code = ErrorCode.ClaimRevealedWrongPreimage

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: a claim revealed a preimage that does not open the hashlock`)
  }
}

export class OfferDepositNotSettled extends RuleViolated {
  readonly code = ErrorCode.OfferDepositNotSettled

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: a deposit at an offer is taken by the fill, never settled apart`)
  }
}

export class OfferDepositNotRefunded extends RuleViolated {
  readonly code = ErrorCode.OfferDepositNotRefunded

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: a deposit at an offer is the client's alone to take back`)
  }
}

export class ClaimWithoutPreimage extends RuleViolated {
  readonly code = ErrorCode.ClaimWithoutPreimage

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: no preimage to claim the lockup with`)
  }
}

export class ShortLockupUnproven extends RuleViolated {
  readonly code = ErrorCode.ShortLockupUnproven

  constructor(
    readonly contractId: string,
    readonly heldSats: number,
    readonly amountSats: number,
  ) {
    super(`swap ${contractId}: lockup holds ${heldSats} < amount ${amountSats} while claiming but no spend is provable`)
  }
}

export class RefundBeforeRefusal extends RuleViolated {
  readonly code = ErrorCode.RefundBeforeRefusal

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the lockup is handed back only once the swap is refused`)
  }
}

export class QuoteWithoutExpiry extends RuleViolated {
  readonly code = ErrorCode.QuoteWithoutExpiry

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: a quote paid from a lockup must expire`)
  }
}

export class AnsweringNodeUnread extends RuleViolated {
  readonly code = ErrorCode.AnsweringNodeUnread

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: not re-submitting: cannot read which Lightning node is answering`)
  }
}

export class FailureOnUnreadNode extends RuleViolated {
  readonly code = ErrorCode.FailureOnUnreadNode

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: not believing that the payment failed: cannot read which Lightning node is answering`)
  }
}

export class FailureOnOtherNode extends RuleViolated {
  readonly code = ErrorCode.FailureOnOtherNode

  constructor(
    readonly swapId: SwapId,
    readonly startedOn: string,
    readonly answeringOn: string,
  ) {
    super(
      `swap ${swapId}: not believing that the payment failed: payment attempted on ${startedOn}, now on ${answeringOn}; a payment there is invisible here`,
    )
  }
}

export class DepositWithoutDeadline extends RuleViolated {
  readonly code = ErrorCode.DepositWithoutDeadline

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the deposit has no deadline to pay within`)
  }
}

export class DepositEndsTooSoon extends RuleViolated {
  readonly code = ErrorCode.DepositEndsTooSoon

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the deposit ends too soon for the payment's HTLC`)
  }
}

export class Unhandled extends RuleViolated {
  readonly code = ErrorCode.Unhandled

  constructor(readonly value: unknown) {
    super(`unhandled value: ${String(value)}`)
  }
}

/** A stored value outside the closed set its column holds. */
export class NotOneOf extends RuleViolated {
  readonly code = ErrorCode.NotOneOf

  constructor(
    readonly what: string,
    readonly value: unknown,
  ) {
    super(`${what} is not a known value: ${String(value)}`)
  }
}

export class RefundUnaffordable extends RuleViolated {
  readonly code = ErrorCode.RefundUnaffordable

  constructor(
    readonly swapId: SwapId,
    readonly payoutSats: number,
    readonly vsize: number,
    readonly dustSats: number,
  ) {
    super(`swap ${swapId}: ${RefundUnaffordable.words(payoutSats, vsize, dustSats)}`)
  }

  /** Also the words such a refund is left to a person with. */
  static words(payoutSats: number, vsize: number, dustSats: number): string {
    return `a ${payoutSats} sat HTLC cannot pay for its own ${vsize} vB refund and still clear the ${dustSats} sat dust limit`
  }
}

/** A rail showed a preimage that does not open the hashlock of the swap. */
export class PreimageMismatch extends RuleViolated {
  readonly code = ErrorCode.PreimageMismatch

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the node reported a preimage that does not open the hashlock`)
  }
}

export class SwapChangedSinceLoad extends StaleSwap {
  readonly code = ErrorCode.SwapChangedSinceLoad

  constructor(
    readonly store: SwapStore,
    readonly swapId: SwapId,
  ) {
    super(`${store} swap ${swapId} was changed since it was loaded`)
  }
}

export class SwapChangedDuringSave extends StaleSwap {
  readonly code = ErrorCode.SwapChangedDuringSave

  constructor(
    readonly store: SwapStore,
    readonly swapId: SwapId,
  ) {
    super(`${store} swap ${swapId} was changed while it was saved`)
  }
}

export class FundingBeingSigned extends StaleSwap {
  readonly code = ErrorCode.FundingBeingSigned

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: another pass is signing its funding`)
  }
}

export class FundingSignedFirst extends StaleSwap {
  readonly code = ErrorCode.FundingSignedFirst

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: another funding was signed first, so this one is not sent`)
  }
}

export class SwapNotFound extends DomainError {
  readonly code = ErrorCode.SwapNotFound
  readonly kind = ErrorKind.NotFound

  constructor(
    readonly store: SwapStore,
    readonly swapId: SwapId,
  ) {
    super(`no ${store} swap ${swapId}`)
  }
}

export class UnknownRoute extends DomainError {
  readonly code = ErrorCode.UnknownRoute
  readonly kind = ErrorKind.NotFound

  constructor(
    readonly swapId: SwapId,
    readonly route: string,
  ) {
    super(`swap ${swapId}: no route is registered for ${route}`)
  }
}

export class RefundNotOpen extends NothingSent {
  readonly code = ErrorCode.RefundNotOpen

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the lockup cannot be handed back yet`)
  }
}

export class LockupEmptyUnproven extends NothingSent {
  readonly code = ErrorCode.LockupEmptyUnproven

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the lockup is empty and no spend of it is proven`)
  }
}

export class PaymentNeverStarted extends NothingSent {
  readonly code = ErrorCode.PaymentNeverStarted

  constructor(
    readonly swapId: SwapId,
    override readonly cause: string,
  ) {
    super(`swap ${swapId}: ${cause}`)
  }
}

export class OfferDepositGone extends NothingSent {
  readonly code = ErrorCode.OfferDepositGone

  constructor(override readonly cause: string) {
    super(cause)
  }
}

export class LockupNotFunded extends FillDeferred {
  readonly code = ErrorCode.LockupNotFunded

  constructor(readonly swapId: SwapId) {
    super(`swap ${swapId}: the lockup was not funded`)
  }
}

export class OfferFillNotSent extends FillDeferred {
  readonly code = ErrorCode.OfferFillNotSent

  constructor(override readonly cause: string) {
    super(cause)
  }
}

/** The rail will not take the fill and trying again cannot change that. The swap is left to a person. */
export class FillBlocked extends DomainError {
  readonly code = ErrorCode.FillBlocked
  readonly kind = ErrorKind.Blocked

  constructor(readonly reason: Reason) {
    super(`fill blocked: ${reason.code}`)
  }
}

/** Our payout does not come back and trying again has not changed that. The swap is left to a person. */
export class RefundBlocked extends DomainError {
  readonly code = ErrorCode.RefundBlocked
  readonly kind = ErrorKind.Blocked

  constructor(readonly reason: Reason) {
    super(`refund blocked: ${reason.code}`)
  }
}

/** The deposit cannot be collected and trying again cannot change that. The swap is left to a person. */
export class SettleBlocked extends DomainError {
  readonly code = ErrorCode.SettleBlocked
  readonly kind = ErrorKind.Blocked

  /** `claim` names a claim that did go out and must stay on record. */
  constructor(
    readonly reason: Reason,
    readonly claim: string | null = null,
  ) {
    super(`settle blocked: ${reason.code}`)
  }
}
