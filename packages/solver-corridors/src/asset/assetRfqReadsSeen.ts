import type { AssetLeg } from '@arkade-os/solver-core/core/assetRfq.js'
import type { AssetRfqSwapState } from '../machines/assetRfq.js'
import type { ObservedDeposit } from './assetRfqOrchestrator.js'

export const AssetRfqMove = {
  Funded: 'funded',
  FillStarted: 'filling',
  Refused: 'refused',
  Stuck: 'stuck',
} as const satisfies Record<string, AssetRfqSwapState>

export type AssetRfqMove = (typeof AssetRfqMove)[keyof typeof AssetRfqMove]

export interface AssetRfqDecided {
  readonly to: AssetRfqMove | null
  readonly reason: string | null
}

/** What one tick read to decide, under the name of each read. A read it did not make is absent. */
export interface AssetRfqReadsSeen {
  now?: number
  /** Null: it looked and found none it accepts. */
  deposit?: ObservedDeposit | null
  available?: ReadonlyMap<AssetLeg, bigint>
  approved?: boolean
}

export interface AssetRfqTickNotes {
  readonly seen: AssetRfqReadsSeen
  decided: AssetRfqDecided | null
}

export const LEFT_ALONE: AssetRfqDecided = { to: null, reason: null }

export const movedTo = (to: AssetRfqMove, reason: string | null = null): AssetRfqDecided => ({ to, reason })
