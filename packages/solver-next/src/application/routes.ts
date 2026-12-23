import { Duration } from '../domain/shared/time.js'
import type { FillWindows } from '../domain/swap/next_step.js'
import { DEPOSIT_OUTLASTS_OUR_REFUND_BY, SHORTEST_TIME_LEFT_TO_FUND } from '../domain/contract/onchain_htlc.js'

/** A window refuses only with less left than itself; today's rule also refuses with exactly that much. */
const refusingAlsoAtExactly = (window: Duration): Duration => window.plus(Duration.seconds(1))

const NO_SPARE_OUR_BITCOIN_REFUND_NEEDS_NOBODY = Duration.ZERO
const NOTHING_TO_OUTLAST_ONE_TRANSACTION_PAYS_AND_COLLECTS = Duration.ZERO

/** The client's hold invoice (`FromLightning`) against our lockup on Arkade (`ToArkade`). */
export const RECEIVE_WINDOWS: FillWindows = {
  timeToSettle: Duration.minutes(90),
  spareAfterRefundOpens: Duration.minutes(15),
  spareAfterRefundAlone: Duration.minutes(30),
}

/** The client's lockup on Arkade (`FromArkade`) against our payment of their invoice (`ToLightning`). */
export const SEND_WINDOWS: FillWindows = {
  timeToSettle: Duration.minutes(90),
  spareAfterRefundOpens: Duration.minutes(120),
  spareAfterRefundAlone: Duration.minutes(120),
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
