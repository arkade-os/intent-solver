import type { FillWindows } from '../domain/swap/next.js'
import { DEPOSIT_OUTLASTS_OUR_REFUND_BY, SHORTEST_TIME_LEFT_TO_FUND } from '../domain/contract/onchain_send_rules.js'

const MINUTE = 60

/** The client's hold invoice (`FromLightning`) against our lockup on Arkade (`ToArkade`). */
export const RECEIVE_WINDOWS: FillWindows = {
  timeToSettle: 90 * MINUTE,
  spareAfterRefundOpens: 15 * MINUTE,
  spareAfterRefundAlone: 30 * MINUTE,
}

/** The client's lockup on Arkade (`FromArkade`) against our payment of their invoice (`ToLightning`). */
export const SEND_WINDOWS: FillWindows = {
  timeToSettle: 90 * MINUTE,
  spareAfterRefundOpens: 120 * MINUTE,
  spareAfterRefundAlone: 120 * MINUTE,
}

/** The client's lockup on Arkade (`FromArkade`) against our HTLC on Bitcoin (`ToOnchain`). */
export const ONCHAIN_SEND_WINDOWS: FillWindows = {
  // One second more: today's rule refuses with exactly that much left, a window only with less.
  timeToSettle: SHORTEST_TIME_LEFT_TO_FUND + 1,
  spareAfterRefundOpens: DEPOSIT_OUTLASTS_OUR_REFUND_BY,
  // Our refund on Bitcoin needs nobody's help, so there is no later moment to keep spare for.
  spareAfterRefundAlone: 0,
}

/** The client's deposit at an offer (`FromOffer`) against our payment in the transaction that takes it (`ToPayment`). */
export const ASSET_RFQ_WINDOWS: FillWindows = {
  // One transaction pays out and collects, so the deposit has to outlast nothing.
  timeToSettle: 0,
  spareAfterRefundOpens: 0,
  spareAfterRefundAlone: 0,
}
