import type { UnixSeconds } from '../../domain/shared/time.js'

const MINUTE = 60
const HOUR = 60 * MINUTE

export const SECONDS_PER_BLOCK = 10 * MINUTE
export const SHORTEST_INVOICE_LIFE_LEFT = 2 * MINUTE
export const SPARE_TIME_BEFORE_THE_REFUND = 2 * HOUR
export const SMALLEST_ROUTING_FEE_CAP_SATS = 25
export const SECONDS_A_NEW_PAYMENT_MAY_BE_MISSING = 60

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

const mostBlocksTheHtlcCouldTake = (blocks: HtlcBlocks): number =>
  blocks.finalHop + hintBlocks(blocks) + blocks.routeBudget

/** The cap sent with the payment: its HTLC must be over well before the client's refund opens. */
export const blocksThePaymentMayTake = (blocks: HtlcBlocks, refundOpensAt: number, now: number): number =>
  Math.min(
    mostBlocksTheHtlcCouldTake(blocks),
    Math.floor((refundOpensAt - now - SPARE_TIME_BEFORE_THE_REFUND) / SECONDS_PER_BLOCK),
  )

export const routingFeeCapSats = (amountSats: number): number =>
  Math.max(SMALLEST_ROUTING_FEE_CAP_SATS, Math.ceil(amountSats * 0.005))

/** A node may not show a payment it was sent moments ago. Until then "no record" does not mean it failed. */
export const tooSoonToBelieveNoRecord = (sentAt: UnixSeconds | null, now: UnixSeconds): boolean =>
  sentAt !== null && now - sentAt < SECONDS_A_NEW_PAYMENT_MAY_BE_MISSING
