import type { UnixSeconds } from '../../domain/shared/time.js'
import { LegState, Shown, type Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { FillPhase, type Inventory, type Offers } from '../../ports/arkade.js'
import type { LegReader } from '../../ports/leg.js'

export const INSUFFICIENT_INVENTORY = 'insufficient_inventory'

/** The `to` leg of an asset swap: what we pay the client inside the one transaction that takes their deposit. */
export class ToPayment implements LegReader {
  constructor(
    private readonly offers: Offers,
    private readonly inventory: Inventory,
  ) {}

  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const { payoutAssetId, payoutAmount, fillPhase } = await this.offers.offer(swap.id)
    switch (swap.to.state) {
      case LegState.Pending: {
        const held = (await this.inventory.available()).get(payoutAssetId) ?? 0n
        if (held < payoutAmount) {
          const figures = { held: held.toString(), needed: payoutAmount.toString() }
          return { state: Shown.Unusable, reason: INSUFFICIENT_INVENTORY, figures }
        }
        const paidAndFinalInTheTransactionThatCollects = now
        return { state: Shown.Pending, expiresAt: paidAndFinalInTheTransactionThatCollects }
      }
      case LegState.Locking: {
        // Once submitting, only the chain could say whether the fill landed, and it is not asked.
        const nothingSentYet = fillPhase === FillPhase.Selecting
        return nothingSentYet ? { state: Shown.Pending, nothingWentOut: true } : { state: Shown.Unknown }
      }
      default:
        return { state: Shown.Unknown }
    }
  }
}
