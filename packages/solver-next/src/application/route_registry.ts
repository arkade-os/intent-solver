import { InvalidValue, UnknownRoute } from '../domain/shared/error.js'
import type { Swap } from '../domain/swap/swap.js'
import type { FromLeg, ToLeg } from '../ports/leg.js'
import type { Route, RouteEnds } from './route.js'

/** A route whose legs can act, so a swap on it can be advanced. */
export type ActingRoute = Route<FromLeg, ToLeg>

const nameOf = ({ from, to }: RouteEnds): string => `${from.rail}/${from.contract} -> ${to.rail}/${to.contract}`

export class RouteRegistry {
  private constructor(private readonly routes: readonly ActingRoute[]) {}

  static of(routes: readonly ActingRoute[]): RouteRegistry {
    const names = routes.map((route) => nameOf(route.ends))
    const twice = names.find((name, at) => names.indexOf(name) !== at)
    if (twice !== undefined) {
      throw new InvalidValue(`route ${twice} is registered twice`)
    }
    return new RouteRegistry(routes)
  }

  /** Throws `UnknownRoute`. */
  for(swap: Swap): ActingRoute {
    const route = this.routes.find((candidate) => candidate.serves(swap))
    if (route === undefined) {
      throw new UnknownRoute(`swap ${swap.id}: no route is registered for ${nameOf(swap)}`)
    }
    return route
  }
}
