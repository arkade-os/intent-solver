import { checkBps } from '../shared/bps.js'
import { Duration, type Timestamp } from '../shared/time.js'
import { durationToBlocks, durationToBlocksRoundedUp } from './timing.js'

export const REFUND_SAFETY_MARGIN = Duration.hours(2)
export const MIN_FEE_LIMIT_SATS = 25
export const MAX_ROUTING_FEE_BPS = checkBps('max routing fee', 50)
export const PAYMENT_LOOKUP_GRACE = Duration.minutes(1)

/** How many blocks the payment's HTLC can take, as the invoice asks and the node allows. */
export interface HtlcBlocks {
  readonly finalCltvDelta: number
  readonly maxRouteHintCltvDelta: number
  readonly minRouteHintCltvDelta: number
  readonly routeCltvBudget: number
  /** A node that cannot cap the route is judged by the worst hint, and by the whole budget. */
  readonly enforcesRouteCltv: boolean
}

const routeHintCltvDelta = (blocks: HtlcBlocks): number =>
  blocks.enforcesRouteCltv ? blocks.minRouteHintCltvDelta : blocks.maxRouteHintCltvDelta

export const minCltvDelta = (blocks: HtlcBlocks): number => blocks.finalCltvDelta + routeHintCltvDelta(blocks)

const maxCltvDelta = (blocks: HtlcBlocks): number => minCltvDelta(blocks) + blocks.routeCltvBudget

export const cltvLimit = (blocks: HtlcBlocks, refundOpensAt: Timestamp, now: Timestamp): number => {
  const marginStartsAt = now.plus(REFUND_SAFETY_MARGIN)
  // Negative once the refund opens inside the margin: the caller compares it with the route's minimum.
  const blocksLeft = refundOpensAt.isBefore(marginStartsAt)
    ? -durationToBlocksRoundedUp(refundOpensAt.until(marginStartsAt))
    : durationToBlocks(marginStartsAt.until(refundOpensAt))
  return Math.min(maxCltvDelta(blocks), blocksLeft)
}

export const feeLimitSats = (amountSats: number): number =>
  Math.max(MIN_FEE_LIMIT_SATS, Math.ceil((amountSats * MAX_ROUTING_FEE_BPS) / 10_000))

/** A node may not show a payment it was sent moments ago. Until then "no record" does not mean it failed. */
export const isWithinLookupGrace = (sentAt: Timestamp | null, now: Timestamp): boolean =>
  sentAt !== null && now.isBefore(sentAt.plus(PAYMENT_LOOKUP_GRACE))
