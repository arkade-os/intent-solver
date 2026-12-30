import type { ValueOf } from '../shared/brand.js'
import { Duration, Timestamp } from '../shared/time.js'
import { DEPOSIT_CLAIM_TIME } from './onchain_htlc.js'

/** About two blocks, so an ordinary confirmation comes before a replacement and does not race it. */
export const MIN_BUMP_INTERVAL = Duration.minutes(20)
/** This close to the deadline a refund pays everything above dust: missing it costs the whole HTLC. */
export const MAX_FEE_WINDOW = MIN_BUMP_INTERVAL.times(2)
/** Further out than this a refund only keeps up with the estimate. */
export const FEE_RAMP_WINDOW = MIN_BUMP_INTERVAL.times(6)
const MIN_RELAY_FEE_RATE = 1
/** About six blocks under our refund: before that a reorganisation could still undo it. */
export const MIN_REFUND_AGE_TO_RELEASE = Duration.minutes(60)
/** Of a Taproot output, which is where a refund pays. */
export const DUST_SATS = 330

/** A wallet funds at a whole number of sats per vbyte. */
export const fundingFeeRate = (estimate: number): number => Math.round(Math.max(estimate, MIN_RELAY_FEE_RATE))

export const isBumpDue = (sentAt: Timestamp, now: Timestamp): boolean => now.isAtOrAfter(sentAt.plus(MIN_BUMP_INTERVAL))

/** Until then the deposit is kept: with our refund undone, the client could still claim the HTLC. */
export const isRefundSettled = (refundedAt: Timestamp, now: Timestamp): boolean =>
  now.isAtOrAfter(refundedAt.plus(MIN_REFUND_AGE_TO_RELEASE))

export const RefundFeeKind = {
  Pay: 'pay',
  /** Even everything above dust would not relay: no later fee rate changes that. */
  Unaffordable: 'unaffordable',
  /** The refund already out pays within one relay increment of what the time left calls for. */
  Stands: 'stands',
} as const
export type RefundFeeKind = ValueOf<typeof RefundFeeKind>

export type RefundFee =
  | { readonly kind: typeof RefundFeeKind.Pay; readonly sats: number; readonly feeRate: number }
  | { readonly kind: typeof RefundFeeKind.Unaffordable }
  | { readonly kind: typeof RefundFeeKind.Stands; readonly sats: number }

export interface RefundSize {
  readonly vsize: number
  readonly valueSats: number
  readonly depositRefundOpensAt: Timestamp
  /** Null when the deposit's batch has no expiry that counts. */
  readonly depositBatchExpiresAt: Timestamp | null
}

/** Our refund of an HTLC on Bitcoin, by what it can pay and when it must have confirmed. */
export class OnchainRefund {
  private constructor(
    private readonly vsize: number,
    private readonly valueSats: number,
    /** A claim that replaces the refund later than this shows the preimage too late to claim the deposit with. */
    readonly deadline: Timestamp,
  ) {}

  static of({ vsize, valueSats, depositRefundOpensAt, depositBatchExpiresAt }: RefundSize): OnchainRefund {
    const depositEndsAt = Timestamp.earliest(depositRefundOpensAt, depositBatchExpiresAt ?? depositRefundOpensAt)
    return new OnchainRefund(vsize, valueSats, depositEndsAt.minus(DEPOSIT_CLAIM_TIME))
  }

  private get maxFeeSats(): number {
    return this.valueSats - DUST_SATS
  }

  get canPayForItself(): boolean {
    return this.maxFeeSats >= Math.ceil(this.vsize * MIN_RELAY_FEE_RATE)
  }

  /** The estimate far from the deadline, everything above dust at it, and a geometric climb between the two. */
  feeRate(estimate: number, now: Timestamp): number {
    const min = Math.max(estimate, MIN_RELAY_FEE_RATE)
    const max = this.maxFeeSats / this.vsize
    if (max <= min || now.isAtOrAfter(this.deadline.minus(MAX_FEE_WINDOW))) {
      return max
    }
    const left = now.until(this.deadline)
    if (left.isAtLeast(FEE_RAMP_WINDOW)) {
      return min
    }
    const ramp = FEE_RAMP_WINDOW.minus(MAX_FEE_WINDOW).toSeconds()
    const progress = FEE_RAMP_WINDOW.minus(left).toSeconds() / ramp
    return min * (max / min) ** progress
  }

  /** `lastFeeRate`: what the refund it replaces was built at. Null when the mempool holds none. */
  fee(estimate: number, lastFeeRate: number | null, now: Timestamp): RefundFee {
    if (!this.canPayForItself) {
      return { kind: RefundFeeKind.Unaffordable }
    }
    const feeRate = this.feeRate(estimate, now)
    const sats = this.feeAt(feeRate)
    const replaced = lastFeeRate === null ? null : this.feeAt(lastFeeRate)
    // A replacement is relayed only when it pays one sat per vbyte more than what it replaces.
    if (replaced !== null && sats - replaced < this.vsize) {
      return { kind: RefundFeeKind.Stands, sats: replaced }
    }
    return { kind: RefundFeeKind.Pay, sats, feeRate }
  }

  private feeAt(feeRate: number): number {
    return Math.min(Math.ceil(this.vsize * feeRate), this.maxFeeSats)
  }
}
