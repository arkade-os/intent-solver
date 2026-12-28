import type { FromLeg, ToLeg } from '../ports/leg.js'
import { Route } from './route.js'
import { RECEIVE_ENDS, RECEIVE_WINDOWS } from './routes.js'

/** The client's hold invoice on Lightning against our lockup on Arkade, with legs that act. Nothing gates its fill. */
export class ReceiveRoute extends Route<FromLeg, ToLeg> {
  constructor(legs: { readonly from: FromLeg; readonly to: ToLeg }) {
    super(RECEIVE_ENDS, legs, RECEIVE_WINDOWS)
  }
}
