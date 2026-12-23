import { Duration, type Timestamp } from '../shared/time.js'
import { durationToBlocks } from './timing.js'

export const SPARE_TIME_BEFORE_THE_REFUND = Duration.hours(2)
export const SMALLEST_ROUTING_FEE_CAP_SATS = 25
export const SECONDS_A_NEW_PAYMENT_MAY_BE_MISSING = Duration.minutes(1)

/** How many blocks the payment's HTLC can take, as the invoice asks and the node allows. */
export interface HtlcBlocks {
  readonly finalHop: number
  readonly worstRouteHint: number
  readonly bestRouteHint: number
  readonly routeBudget: number
  /** A node that cannot cap the route is judged by the worst hint, and by the whole budget. */
  readonly nodeCapsTheRoute: boolean
}

const hintBlocks = (blocks: HtlcBlocks): number =>
  blocks.nodeCapsTheRoute ? blocks.bestRouteHint : blocks.worstRouteHint

export const shortestRouteBlocks = (blocks: HtlcBlocks): number => blocks.finalHop + hintBlocks(blocks)

const mostBlocksTheHtlcCouldTake = (blocks: HtlcBlocks): number => shortestRouteBlocks(blocks) + blocks.routeBudget

export const blocksThePaymentMayTake = (blocks: HtlcBlocks, refundOpensAt: Timestamp, now: Timestamp): number =>
  Math.min(
    mostBlocksTheHtlcCouldTake(blocks),
    durationToBlocks(refundOpensAt.since(now).minus(SPARE_TIME_BEFORE_THE_REFUND)),
  )

export const routingFeeCapSats = (amountSats: number): number =>
  Math.max(SMALLEST_ROUTING_FEE_CAP_SATS, Math.ceil(amountSats * 0.005))

/** A node may not show a payment it was sent moments ago. Until then "no record" does not mean it failed. */
export const tooSoonToBelieveNoRecord = (sentAt: Timestamp | null, now: Timestamp): boolean =>
  sentAt !== null && now.since(sentAt).isShorterThan(SECONDS_A_NEW_PAYMENT_MAY_BE_MISSING)
