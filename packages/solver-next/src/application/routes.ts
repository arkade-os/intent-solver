import type { FillWindows } from '../domain/swap/next_step.js'
import { DEPOSIT_OUTLASTS_OUR_REFUND_BY, SHORTEST_TIME_LEFT_TO_FUND } from '../domain/contract/onchain_send_rules.js'

const MINUTE = 60

/** A window refuses only with less left than itself; today's rule also refuses with exactly that much. */
const refusingAlsoAtExactly = (seconds: number): number => seconds + 1

const NO_SPARE_OUR_BITCOIN_REFUND_NEEDS_NOBODY = 0
const NOTHING_TO_OUTLAST_ONE_TRANSACTION_PAYS_AND_COLLECTS = 0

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
  timeToSettle: refusingAlsoAtExactly(SHORTEST_TIME_LEFT_TO_FUND),
  spareAfterRefundOpens: DEPOSIT_OUTLASTS_OUR_REFUND_BY,
  spareAfterRefundAlone: NO_SPARE_OUR_BITCOIN_REFUND_NEEDS_NOBODY,
}

/** The client's deposit at an offer (`FromOffer`) against our payment in the transaction that takes it (`ToPayment`). */
export const ASSET_RFQ_WINDOWS: FillWindows = {
  timeToSettle: NOTHING_TO_OUTLAST_ONE_TRANSACTION_PAYS_AND_COLLECTS,
  spareAfterRefundOpens: NOTHING_TO_OUTLAST_ONE_TRANSACTION_PAYS_AND_COLLECTS,
  spareAfterRefundAlone: NOTHING_TO_OUTLAST_ONE_TRANSACTION_PAYS_AND_COLLECTS,
}
