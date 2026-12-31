import { Reason } from '../../domain/shared/reason.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { LegState, Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { FillPhase, type Inventory, type SwapContracts } from '../../ports/arkade.js'
import type { LegReader } from '../../ports/leg.js'

/** The `to` leg of an asset swap: what we pay the client inside the one transaction that takes their deposit. */
export class ToAssetSwapPayoutReader implements LegReader {
  constructor(
    private readonly contracts: SwapContracts,
    private readonly inventory: Inventory,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const { payoutAssetId, payoutAmount, fillPhase } = await this.contracts.of(swap.id)
    switch (swap.to.state) {
      case LegState.Pending: {
        const held = (await this.inventory.available()).get(payoutAssetId) ?? 0n
        if (held < payoutAmount) {
          return Observation.unusable(Reason.insufficientInventory(held, payoutAmount))
        }
        // The payout is final in the transaction that claims the deposit, so it needs no time after now.
        return Observation.pending({ refundOpensAt: now, unilateralRefundAfter: null })
      }
      case LegState.Locking: {
        // Once submitting, only the chain could say whether the fill landed, and it is not asked.
        const isUnsent = fillPhase === FillPhase.Selecting
        return isUnsent ? Observation.pendingNotSent() : Observation.unknown()
      }
      default:
        return Observation.unknown()
    }
  }
}
