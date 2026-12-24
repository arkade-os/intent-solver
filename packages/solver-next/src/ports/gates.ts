import type { Swap } from '../domain/swap/swap.js'

/** Asked in this order once nothing else stops the fill, and only then. */
export interface FillGates {
  /** An operator may hold a fill back; the swap then waits. */
  isApproved(swap: Swap): Promise<boolean>
  /** Takes the deposit for this swap alone. False when another swap already has it: a first fill is refused, one already started halts. */
  takeDeposit(swap: Swap): Promise<boolean>
}
