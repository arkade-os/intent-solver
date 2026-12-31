import type { OutputScript } from './output_script.js'
import type { ValueOf } from './brand.js'

/** Stable: a code is kept in rows and shown to clients, so it is never renamed. */
export const ReasonCode = {
  QuoteExpired: 'quote_expired',
  DepositNotLocked: 'deposit_not_locked',
  SettleWindowTooShort: 'settle_window_too_short',
  RefundOpensTooLate: 'refund_opens_too_late',
  UnilateralRefundTooLate: 'unilateral_refund_too_late',
  DepositTakenElsewhere: 'deposit_taken_elsewhere',
  FillNotSent: 'fill_not_sent',

  FillNeverSeen: 'fill_never_seen',
  RefusedHoldingPreimage: 'refused_holding_preimage',
  SettledWithoutPreimage: 'settled_without_preimage',
  ClaimedWithoutPreimage: 'claimed_without_preimage',
  SettleFailedRefundOpen: 'settle_failed_refund_open',
  DepositNotReturned: 'deposit_not_returned',
  UnexpectedError: 'unexpected_error',

  RailContradictsLeg: 'rail_contradicts_leg',
  DepositClaimedWithoutPreimage: 'deposit_claimed_without_preimage',
  PreimageDoesNotOpenHashlock: 'preimage_does_not_open_hashlock',
  LegsContradict: 'legs_contradict',
  LegsMakeNoSense: 'legs_make_no_sense',
  ClientTookBoth: 'client_took_both',
  DepositReturnedBeforeFill: 'deposit_returned_before_fill',

  LockupOverfunded: 'lockup_overfunded',
  LockupInTooManyOutputs: 'lockup_in_too_many_outputs',
  LockupOnAssetOutput: 'lockup_on_asset_output',
  InvoiceExpiredBeforeFunding: 'invoice_expired_before_funding',
  LockupArrivedLate: 'lockup_arrived_late',
  LockupTimeoutPartial: 'lockup_timeout_partial',
  LockupTimeout: 'lockup_timeout',
  KeyRotated: 'key_rotated',
  UnilateralRefundTooEarly: 'unilateral_refund_too_early',
  LockupExpiresTooSoon: 'lockup_expires_too_soon',
  LockupInsufficient: 'lockup_insufficient',
  ClaimUnproven: 'claim_unproven',
  OutputsUncollected: 'outputs_uncollected',
  LockupUnrolled: 'lockup_unrolled',
  LockupSwept: 'lockup_swept',

  NoIdempotencyKey: 'no_idempotency_key',
  WrongPreimage: 'wrong_preimage',
  PaymentFailed: 'payment_failed',
  OwnInvoiceUnpaid: 'own_invoice_unpaid',
  OwnInvoiceNotAsked: 'own_invoice_not_asked',
  OwnInvoiceMayCollect: 'own_invoice_may_collect',
  InvoiceExpiresTooSoon: 'invoice_expires_too_soon',
  OwnInvoice: 'own_invoice',
  PaymentOnAnotherNode: 'payment_on_another_node',
  OrphanedRegistration: 'orphaned_registration',

  ClaimWindowTooShort: 'claim_window_too_short',
  NoFundingOutpoint: 'no_funding_outpoint',
  SpentByAnother: 'spent_by_another',
  RefundedOffchain: 'refunded_offchain',
  RefundUnaffordable: 'refund_unaffordable',
  NoFundedOutpoint: 'no_funded_outpoint',
  FundedOutputGone: 'funded_output_gone',
  RefundFailing: 'refund_failing',
  HoldExpiryUnknown: 'hold_expiry_unknown',
  BoardingExitDelayNotMet: 'boarding_exit_delay_not_met',
  ClaimedAfterRefund: 'claimed_after_refund',

  InsufficientInventory: 'insufficient_inventory',
  DepositShort: 'deposit_short',

  /** A row written before reasons had codes, kept in its own words. */
  LegacyUnmapped: 'legacy_unmapped',
} as const

export type ReasonCode = ValueOf<typeof ReasonCode>

interface DataByCode {
  [ReasonCode.DepositNotLocked]: { readonly heldUnits: string; readonly neededUnits: string }
  [ReasonCode.UnexpectedError]: { readonly detail: string }
  [ReasonCode.RailContradictsLeg]: { readonly side: string; readonly recorded: string; readonly seen: string }
  [ReasonCode.LegsContradict]: { readonly from: string; readonly to: string }
  [ReasonCode.LegsMakeNoSense]: { readonly from: string; readonly to: string }
  [ReasonCode.LockupOverfunded]: { readonly claimableSats: number; readonly amountSats: number }
  [ReasonCode.LockupInTooManyOutputs]: { readonly outputs: number; readonly maxOutputs: number }
  [ReasonCode.LockupOnAssetOutput]: { readonly heldSats: number; readonly spendableSats: number }
  [ReasonCode.LockupTimeoutPartial]: { readonly claimableSats: number }
  [ReasonCode.LockupExpiresTooSoon]: { readonly expiresAt: number; readonly neededUntil: number }
  [ReasonCode.ClaimUnproven]: { readonly heldSats: number; readonly amountSats: number }
  [ReasonCode.OutputsUncollected]: { readonly outputs: readonly string[] }
  [ReasonCode.LockupUnrolled]: { readonly outputs: readonly string[] }
  [ReasonCode.LockupSwept]: { readonly outputs: readonly string[] }
  [ReasonCode.PaymentOnAnotherNode]: { readonly startedOn: string; readonly answeringOn: string }
  [ReasonCode.OrphanedRegistration]: { readonly detail: string }
  [ReasonCode.ClaimWindowTooShort]: {
    readonly secondsLeft: number
    readonly secondsNeeded: number
    readonly refundNotBefore: number
    readonly confirmationsToClaim: number
    readonly depositRefundOpensAt: number
  }
  [ReasonCode.RefundedOffchain]: { readonly pkScript: string }
  [ReasonCode.RefundUnaffordable]: { readonly payoutSats: number; readonly vsize: number }
  [ReasonCode.NoFundedOutpoint]: { readonly isRefunding: boolean }
  [ReasonCode.RefundFailing]: { readonly detail: string }
  [ReasonCode.InsufficientInventory]: { readonly heldUnits: string; readonly neededUnits: string }
  [ReasonCode.LegacyUnmapped]: { readonly text: string }
}

export type ReasonData<C extends ReasonCode> = C extends keyof DataByCode ? DataByCode[C] : null

/** These say what came next: each is built from the reason it follows. */
type FollowingCode = typeof ReasonCode.SettleFailedRefundOpen | typeof ReasonCode.DepositNotReturned

/** A code that is the whole reason: no data, and nothing it follows. */
export type PlainCode = Exclude<ReasonCode, keyof DataByCode | FollowingCode>

type Data = Readonly<Record<string, unknown>> | null

const isSameData = (one: Data, other: Data): boolean => {
  if (one === null || other === null) {
    return one === other
  }
  const keys = Object.keys(one)
  return keys.length === Object.keys(other).length && keys.every((key) => String(one[key]) === String(other[key]))
}

/** Why a swap was refused, halted or lost. Words for a person are chosen where it is shown. */
export class Reason<C extends ReasonCode = ReasonCode> {
  private constructor(
    readonly code: C,
    readonly data: ReasonData<C>,
    /** The reason this one came after. */
    readonly after: Reason | null,
  ) {}

  private static with<C extends keyof DataByCode>(code: C, data: DataByCode[C]): Reason<C> {
    return new Reason(code, data as ReasonData<C>, null)
  }

  static of<C extends PlainCode>(code: C): Reason<C> {
    return new Reason(code, null as ReasonData<C>, null)
  }

  static settleFailedRefundOpen(cause: Reason) {
    return new Reason(ReasonCode.SettleFailedRefundOpen, null, cause)
  }

  static depositNotReturned(refusal: Reason | null) {
    return new Reason(ReasonCode.DepositNotReturned, null, refusal)
  }

  static depositNotLocked(heldUnits: bigint, neededUnits: bigint) {
    const data = { heldUnits: heldUnits.toString(), neededUnits: neededUnits.toString() }
    return Reason.with(ReasonCode.DepositNotLocked, data)
  }

  static unexpectedError(detail: string) {
    return Reason.with(ReasonCode.UnexpectedError, { detail })
  }

  static railContradictsLeg(data: DataByCode[typeof ReasonCode.RailContradictsLeg]) {
    return Reason.with(ReasonCode.RailContradictsLeg, data)
  }

  static legsContradict(from: string, to: string) {
    return Reason.with(ReasonCode.LegsContradict, { from, to })
  }

  static legsMakeNoSense(from: string, to: string) {
    return Reason.with(ReasonCode.LegsMakeNoSense, { from, to })
  }

  static lockupOverfunded(data: DataByCode[typeof ReasonCode.LockupOverfunded]) {
    return Reason.with(ReasonCode.LockupOverfunded, data)
  }

  static lockupInTooManyOutputs(data: DataByCode[typeof ReasonCode.LockupInTooManyOutputs]) {
    return Reason.with(ReasonCode.LockupInTooManyOutputs, data)
  }

  static lockupOnAssetOutput(data: DataByCode[typeof ReasonCode.LockupOnAssetOutput]) {
    return Reason.with(ReasonCode.LockupOnAssetOutput, data)
  }

  static lockupTimeoutPartial(claimableSats: number) {
    return Reason.with(ReasonCode.LockupTimeoutPartial, { claimableSats })
  }

  static lockupExpiresTooSoon(data: DataByCode[typeof ReasonCode.LockupExpiresTooSoon]) {
    return Reason.with(ReasonCode.LockupExpiresTooSoon, data)
  }

  static claimUnproven(data: DataByCode[typeof ReasonCode.ClaimUnproven]) {
    return Reason.with(ReasonCode.ClaimUnproven, data)
  }

  static outputsUncollected(outputs: readonly string[]) {
    return Reason.with(ReasonCode.OutputsUncollected, { outputs })
  }

  static lockupUnrolled(outputs: readonly string[]) {
    return Reason.with(ReasonCode.LockupUnrolled, { outputs })
  }

  static lockupSwept(outputs: readonly string[]) {
    return Reason.with(ReasonCode.LockupSwept, { outputs })
  }

  static paymentOnAnotherNode(data: DataByCode[typeof ReasonCode.PaymentOnAnotherNode]) {
    return Reason.with(ReasonCode.PaymentOnAnotherNode, data)
  }

  static orphanedRegistration(detail: string) {
    return Reason.with(ReasonCode.OrphanedRegistration, { detail })
  }

  static claimWindowTooShort(data: DataByCode[typeof ReasonCode.ClaimWindowTooShort]) {
    return Reason.with(ReasonCode.ClaimWindowTooShort, data)
  }

  static refundedOffchain(outputScript: OutputScript) {
    return Reason.with(ReasonCode.RefundedOffchain, { pkScript: outputScript })
  }

  static refundUnaffordable(data: DataByCode[typeof ReasonCode.RefundUnaffordable]) {
    return Reason.with(ReasonCode.RefundUnaffordable, data)
  }

  static noFundedOutpoint(data: DataByCode[typeof ReasonCode.NoFundedOutpoint]) {
    return Reason.with(ReasonCode.NoFundedOutpoint, data)
  }

  static refundFailing(detail: string) {
    return Reason.with(ReasonCode.RefundFailing, { detail })
  }

  static insufficientInventory(heldUnits: bigint, neededUnits: bigint) {
    const data = { heldUnits: heldUnits.toString(), neededUnits: neededUnits.toString() }
    return Reason.with(ReasonCode.InsufficientInventory, data)
  }

  static legacyUnmapped(text: string) {
    return Reason.with(ReasonCode.LegacyUnmapped, { text })
  }

  is<K extends ReasonCode>(code: K): this is Reason<K> {
    return (this.code as ReasonCode) === code
  }

  equals(other: Reason | null): boolean {
    if (other === null || !other.is(this.code) || !isSameData(this.data, other.data)) {
      return false
    }
    return this.after === null ? other.after === null : this.after.equals(other.after)
  }
}
