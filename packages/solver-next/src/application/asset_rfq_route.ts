import type { FillGates } from '../ports/gates.js'
import type { FromLeg, ToLeg } from '../ports/leg.js'
import { Route } from './route.js'
import { ASSET_RFQ_ENDS, ASSET_RFQ_WINDOWS } from './routes.js'

/** The client's deposit at an offer against our payment in the transaction that takes it, with legs that act. */
export class AssetRfqRoute extends Route<FromLeg, ToLeg> {
  constructor(legs: { readonly from: FromLeg; readonly to: ToLeg }, gates: FillGates) {
    super(ASSET_RFQ_ENDS, legs, ASSET_RFQ_WINDOWS, gates)
  }
}
