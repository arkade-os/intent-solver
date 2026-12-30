import type { FillGates } from '../ports/gates.js'
import type { FromLeg, ToLeg } from '../ports/leg.js'
import { Route } from './route.js'
import { ONCHAIN_SEND_ENDS, ONCHAIN_SEND_WINDOWS } from './routes.js'

/** The client's lockup within Arkade against our HTLC on Bitcoin, with legs that act. Its gates are never left out. */
export class OnchainSendRoute extends Route<FromLeg, ToLeg> {
  constructor(legs: { readonly from: FromLeg; readonly to: ToLeg }, gates: FillGates) {
    super(ONCHAIN_SEND_ENDS, legs, ONCHAIN_SEND_WINDOWS, gates)
  }
}
