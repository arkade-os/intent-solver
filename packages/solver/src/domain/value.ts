import { DomainError } from './error.js'

export type RailId = string
export type Asset = string

/** `units` in the asset's smallest unit. */
export interface Value {
  readonly rail: RailId
  readonly asset: Asset
  readonly units: bigint
}

export const value = (rail: RailId, asset: Asset, units: bigint): Value => {
  if (units <= 0n) throw new DomainError('invalid', `a value must be positive, got ${units}`)
  return { rail, asset, units }
}
