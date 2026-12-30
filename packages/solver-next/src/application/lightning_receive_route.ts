import type { FromLeg, ToLeg } from '../ports/leg.js'
import { Route } from './route.js'
import { LIGHTNING_RECEIVE_ENDS, LIGHTNING_RECEIVE_WINDOWS } from './routes.js'

/** The client's hold invoice on Lightning against our lockup within Arkade, with legs that act. Nothing gates its fill. */
export class LightningReceiveRoute extends Route<FromLeg, ToLeg> {
  constructor(legs: { readonly from: FromLeg; readonly to: ToLeg }) {
    super(LIGHTNING_RECEIVE_ENDS, legs, LIGHTNING_RECEIVE_WINDOWS)
  }
}
