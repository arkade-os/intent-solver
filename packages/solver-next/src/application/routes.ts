import type { FillWindows } from '../domain/swap/next.js'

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
