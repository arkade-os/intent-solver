import type { Rail } from '../shared/endpoint.js'
import type { ContractKind } from './leg.js'
import type { FillWindows, Observations, Step } from './next_step.js'
import type { Swap } from './swap.js'

export interface LegEnd {
  readonly rail: Rail
  readonly contract: ContractKind
}

export interface RouteEnds {
  readonly from: LegEnd
  readonly to: LegEnd
}

/** What one pass over a swap came to: the swap with what was seen recorded, and the one step that follows. */
export interface Decision {
  readonly swap: Swap
  readonly step: Step
  readonly observed: Observations
}

const isAt = (end: LegEnd, leg: LegEnd): boolean => end.rail === leg.rail && end.contract === leg.contract

/** One pair of legs, and how long a deposit on it must outlast what its fill depends on. */
export class Route {
  private constructor(
    readonly ends: RouteEnds,
    readonly windows: FillWindows,
  ) {}

  static of(ends: RouteEnds, windows: FillWindows): Route {
    return new Route(ends, windows)
  }

  static nameOf({ from, to }: RouteEnds): string {
    return `${from.rail}/${from.contract} -> ${to.rail}/${to.contract}`
  }

  get name(): string {
    return Route.nameOf(this.ends)
  }

  serves(swap: Swap): boolean {
    return isAt(this.ends.from, swap.from) && isAt(this.ends.to, swap.to)
  }
}
