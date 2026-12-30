import type { ValueOf } from '../shared/brand.js'
import type { Rail } from '../shared/endpoint.js'
import type { ContractKind } from './leg.js'
import type { FillWindows, Observations, Step } from './next_step.js'
import type { Swap } from './swap.js'

/** Stable: a route is switched on, logged and stored under this name. */
export const RouteId = {
  LightningSend: 'lightning_send',
  LightningReceive: 'lightning_receive',
  OnchainSend: 'onchain_send',
  AssetRfq: 'asset_rfq',
} as const

export type RouteId = ValueOf<typeof RouteId>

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
    readonly id: RouteId,
    readonly ends: RouteEnds,
    readonly windows: FillWindows,
  ) {}

  static of(id: RouteId, ends: RouteEnds, windows: FillWindows): Route {
    return new Route(id, ends, windows)
  }

  /** The same route with other windows. */
  with(windows: FillWindows): Route {
    return new Route(this.id, this.ends, windows)
  }

  serves(swap: Swap): boolean {
    return isAt(this.ends.from, swap.from) && isAt(this.ends.to, swap.to)
  }
}
