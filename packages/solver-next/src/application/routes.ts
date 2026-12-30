import { Rail } from '../domain/shared/endpoint.js'
import { Duration } from '../domain/shared/time.js'
import { ContractKind } from '../domain/swap/leg.js'
import type { FillWindows } from '../domain/swap/next_step.js'
import { DEPOSIT_REFUND_MARGIN, MIN_FUNDING_WINDOW } from '../domain/contract/onchain_htlc.js'
import type { RouteEnds } from './route.js'

const ARKADE_LOCKUP = { rail: Rail.Arkade, contract: ContractKind.Vhtlc }

export const LIGHTNING_RECEIVE_ENDS: RouteEnds = {
  from: { rail: Rail.Lightning, contract: ContractKind.Lightning },
  to: ARKADE_LOCKUP,
}
export const LIGHTNING_SEND_ENDS: RouteEnds = {
  from: ARKADE_LOCKUP,
  to: { rail: Rail.Lightning, contract: ContractKind.Lightning },
}
export const ONCHAIN_SEND_ENDS: RouteEnds = {
  from: ARKADE_LOCKUP,
  to: { rail: Rail.Onchain, contract: ContractKind.OnchainHtlc },
}
export const ASSET_RFQ_ENDS: RouteEnds = {
  from: { rail: Rail.Arkade, contract: ContractKind.AssetSwap },
  to: { rail: Rail.Arkade, contract: ContractKind.AssetSwapPayout },
}

/** The client's hold invoice (`FromLightningHold`) against our lockup within Arkade (`ToArkadeLockup`). */
export const LIGHTNING_RECEIVE_WINDOWS: FillWindows = {
  timeToSettle: Duration.minutes(90),
  refundMargin: Duration.minutes(15), // today's value; not derived
  unilateralMargin: Duration.minutes(30), // reasoned, not measured
}

/** The client's lockup within Arkade (`FromArkadeLockupReader`) against our payment of their invoice (`ToLightningPayment`). */
export const LIGHTNING_SEND_WINDOWS: FillWindows = {
  timeToSettle: Duration.minutes(90),
  refundMargin: Duration.minutes(120),
  unilateralMargin: Duration.minutes(120),
}

/** The client's lockup within Arkade (`FromArkadeLockupReader`) against our HTLC on Bitcoin (`ToOnchainHtlc`). */
export const ONCHAIN_SEND_WINDOWS: FillWindows = {
  // One second more: today's rule also refuses with exactly the window left.
  timeToSettle: MIN_FUNDING_WINDOW.plus(Duration.seconds(1)),
  refundMargin: DEPOSIT_REFUND_MARGIN,
  unilateralMargin: Duration.ZERO, // our Bitcoin refund needs no cosigner
}

/** The client's deposit at an offer (`FromAssetSwap`) against our payment in the transaction that takes it (`ToAssetSwapPayout`). */
export const ASSET_RFQ_WINDOWS: FillWindows = {
  // Atomic: one transaction pays and claims, so there is nothing to outlast.
  timeToSettle: Duration.ZERO,
  refundMargin: Duration.ZERO,
  unilateralMargin: Duration.ZERO,
}
