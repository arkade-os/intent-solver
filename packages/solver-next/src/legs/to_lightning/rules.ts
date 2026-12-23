import { Seconds, type UnixSeconds } from '../../domain/shared/time.js'
import type { HtlcBlocks } from '../../ports/lightning.js'
import { SECONDS_PER_BLOCK } from '../shared/timing.js'

const MINUTE = 60
const HOUR = 60 * MINUTE

export const SPARE_TIME_BEFORE_THE_REFUND = Seconds.of(2 * HOUR)
export const SMALLEST_ROUTING_FEE_CAP_SATS = 25
export const SECONDS_A_NEW_PAYMENT_MAY_BE_MISSING = Seconds.of(60)

const hintBlocks = (blocks: HtlcBlocks): number =>
  blocks.nodeCapsTheRoute ? blocks.bestRouteHint : blocks.worstRouteHint

export const shortestRouteBlocks = (blocks: HtlcBlocks): number => blocks.finalHop + hintBlocks(blocks)

const mostBlocksTheHtlcCouldTake = (blocks: HtlcBlocks): number => shortestRouteBlocks(blocks) + blocks.routeBudget

export const blocksThePaymentMayTake = (blocks: HtlcBlocks, refundOpensAt: UnixSeconds, now: UnixSeconds): number =>
  Math.min(
    mostBlocksTheHtlcCouldTake(blocks),
    Math.floor((refundOpensAt - now - SPARE_TIME_BEFORE_THE_REFUND) / SECONDS_PER_BLOCK),
  )

export const routingFeeCapSats = (amountSats: number): number =>
  Math.max(SMALLEST_ROUTING_FEE_CAP_SATS, Math.ceil(amountSats * 0.005))

/** A node may not show a payment it was sent moments ago. Until then "no record" does not mean it failed. */
export const tooSoonToBelieveNoRecord = (sentAt: UnixSeconds | null, now: UnixSeconds): boolean =>
  sentAt !== null && now - sentAt < SECONDS_A_NEW_PAYMENT_MAY_BE_MISSING
