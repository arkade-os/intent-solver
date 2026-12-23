import type { Timestamp } from '../../domain/shared/time.js'
import { LegState, ObservedState, type Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { FillPhase, type Inventory, type Offers } from '../../ports/arkade.js'
import type { LegReader } from '../../ports/leg.js'

export const PayoutUnusable = { InsufficientInventory: 'insufficient_inventory' } as const

/** The `to` leg of an asset swap: what we pay the client inside the one transaction that takes their deposit. */
export class ToPayment implements LegReader {
  constructor(
    private readonly offers: Offers,
    private readonly inventory: Inventory,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const { payoutAssetId, payoutAmount, fillPhase } = await this.offers.offer(swap.id)
    switch (swap.to.state) {
      case LegState.Pending: {
        const held = (await this.inventory.available()).get(payoutAssetId) ?? 0n
        if (held < payoutAmount) {
          const figures = { held: held.toString(), needed: payoutAmount.toString() }
          return { state: ObservedState.Unusable, reason: PayoutUnusable.InsufficientInventory, figures }
        }
        const paidAndFinalInTheTransactionThatCollects = now
        return { state: ObservedState.Pending, refundOpensAt: paidAndFinalInTheTransactionThatCollects }
      }
      case LegState.Locking: {
        // Once submitting, only the chain could say whether the fill landed, and it is not asked.
        const nothingSentYet = fillPhase === FillPhase.Selecting
        return nothingSentYet
          ? { state: ObservedState.Pending, nothingWentOut: true }
          : { state: ObservedState.Unknown }
      }
      default:
        return { state: ObservedState.Unknown }
    }
  }
}
