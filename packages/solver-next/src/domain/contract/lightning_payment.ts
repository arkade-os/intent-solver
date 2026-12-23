import { Duration, type Timestamp } from '../shared/time.js'
import { durationToBlocks } from './timing.js'

export const REFUND_SAFETY_MARGIN = Duration.hours(2)
export const MIN_ROUTING_FEE_CAP_SATS = 25
export const PAYMENT_LOOKUP_GRACE = Duration.minutes(1)

/** How many blocks the payment's HTLC can take, as the invoice asks and the node allows. */
export interface HtlcBlocks {
  readonly finalHop: number
  readonly worstRouteHint: number
  readonly bestRouteHint: number
  readonly routeBudget: number
  /** A node that cannot cap the route is judged by the worst hint, and by the whole budget. */
  readonly isRouteCapped: boolean
}

const hintBlocks = (blocks: HtlcBlocks): number => (blocks.isRouteCapped ? blocks.bestRouteHint : blocks.worstRouteHint)

export const minRouteBlocks = (blocks: HtlcBlocks): number => blocks.finalHop + hintBlocks(blocks)

const maxRouteBlocks = (blocks: HtlcBlocks): number => minRouteBlocks(blocks) + blocks.routeBudget

export const maxPaymentBlocks = (blocks: HtlcBlocks, refundOpensAt: Timestamp, now: Timestamp): number =>
  Math.min(maxRouteBlocks(blocks), durationToBlocks(refundOpensAt.since(now).minus(REFUND_SAFETY_MARGIN)))

export const routingFeeCapSats = (amountSats: number): number =>
  Math.max(MIN_ROUTING_FEE_CAP_SATS, Math.ceil(amountSats * 0.005))

/** A node may not show a payment it was sent moments ago. Until then "no record" does not mean it failed. */
export const isWithinLookupGrace = (sentAt: Timestamp | null, now: Timestamp): boolean =>
  sentAt !== null && now.since(sentAt).isShorterThan(PAYMENT_LOOKUP_GRACE)
