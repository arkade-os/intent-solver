import { DEPOSIT_REFUND_MARGIN, MIN_FUNDING_WINDOW } from '../contract/onchain_htlc.js'
import { Rail } from '../shared/endpoint.js'
import { Duration } from '../shared/time.js'
import { ContractKind } from './leg.js'
import { Route, RouteId } from './route.js'

const ARKADE_LOCKUP = { rail: Rail.Arkade, contract: ContractKind.Vhtlc }

/** The client's hold invoice (`FromLightningHold`) against our lockup within Arkade (`ToArkadeLockup`). */
export const LIGHTNING_RECEIVE = Route.of(
  RouteId.LightningReceive,
  {
    from: { rail: Rail.Lightning, contract: ContractKind.Lightning },
    to: ARKADE_LOCKUP,
  },
  {
    timeToSettle: Duration.minutes(90),
    refundMargin: Duration.minutes(15), // today's value; not derived
    unilateralMargin: Duration.minutes(30), // reasoned, not measured
  },
)

/** The client's lockup within Arkade (`FromArkadeLockupReader`) against our payment of their invoice (`ToLightningPayment`). */
export const LIGHTNING_SEND = Route.of(
  RouteId.LightningSend,
  {
    from: ARKADE_LOCKUP,
    to: { rail: Rail.Lightning, contract: ContractKind.Lightning },
  },
  {
    timeToSettle: Duration.minutes(90),
    refundMargin: Duration.minutes(120),
    unilateralMargin: Duration.minutes(120),
  },
)

/** The client's lockup within Arkade (`FromArkadeLockupReader`) against our HTLC on Bitcoin (`ToOnchainHtlc`). */
export const ONCHAIN_SEND = Route.of(
  RouteId.OnchainSend,
  {
    from: ARKADE_LOCKUP,
    to: { rail: Rail.Onchain, contract: ContractKind.OnchainHtlc },
  },
  {
    // One second more: today's rule also refuses with exactly the window left.
    timeToSettle: MIN_FUNDING_WINDOW.plus(Duration.seconds(1)),
    refundMargin: DEPOSIT_REFUND_MARGIN,
    unilateralMargin: Duration.ZERO, // our Bitcoin refund needs no cosigner
  },
)

/** The client's deposit at an offer (`FromAssetSwap`) against our payment in the transaction that takes it (`ToAssetSwapPayout`). */
export const ASSET_RFQ = Route.of(
  RouteId.AssetRfq,
  {
    from: { rail: Rail.Arkade, contract: ContractKind.AssetSwap },
    to: { rail: Rail.Arkade, contract: ContractKind.AssetSwapPayout },
  },
  {
    // Atomic: one transaction pays and claims, so there is nothing to outlast.
    timeToSettle: Duration.ZERO,
    refundMargin: Duration.ZERO,
    unilateralMargin: Duration.ZERO,
  },
)
