import { causeOf, SwapContractDepositGone, SwapContractFillNotSent } from '../../domain/shared/error.js'
import { Reason } from '../../domain/shared/reason.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { FactKind, type Observation, Reference } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import {
  FillPhase,
  type FillPhases,
  type Inventory,
  type SwapContractFills,
  type SwapContracts,
} from '../../ports/arkade.js'
import { Fill, Transfer, type ToLeg } from '../../ports/leg.js'
import { ToAssetSwapPayoutReader } from './to_asset_swap_payout_reader.js'

/** `ToAssetSwapPayoutReader` as a leg that acts: one transaction pays the client and takes their deposit. */
export class ToAssetSwapPayout implements ToLeg {
  private readonly reader: ToAssetSwapPayoutReader

  constructor(
    private readonly contracts: SwapContracts,
    inventory: Inventory,
    private readonly fills: SwapContractFills,
    private readonly phases: FillPhases,
    private readonly clock: () => Timestamp,
  ) {
    this.reader = new ToAssetSwapPayoutReader(contracts, inventory)
  }

  observe(swap: Swap, now: Timestamp): Promise<Observation> {
    return this.reader.observe(swap, now)
  }

  async fill(swap: Swap): Promise<Fill> {
    const contract = await this.contracts.of(swap.id)
    const isQuoteOver = (): boolean => swap.quote.expiredAt(this.clock())
    // Choosing the coins takes time, so the quote is asked on both sides of the move to submitting.
    const beforeSending = async (): Promise<boolean> => {
      if (isQuoteOver() || !(await this.phases.startSubmitting(swap.id))) {
        return false
      }
      if (!isQuoteOver()) {
        return true
      }
      await this.phases.backToSelecting(swap.id)
      return false
    }

    let txid: string
    try {
      txid = await this.fills.fill(contract, beforeSending)
    } catch (error) {
      if (error instanceof SwapContractFillNotSent) {
        return Fill.deferred(error.message)
      }
      if (error instanceof SwapContractDepositGone) {
        return Fill.notSent(error.message)
      }
      // It may have left: the swap is not filled again, and a person finds out how it ended.
      return Fill.blocked(Reason.unexpectedError(causeOf(error)))
    }
    return Fill.final(Reference.of(txid))
  }

  /** A payment made is final, so there is never one to take back. */
  async refund(): Promise<Transfer> {
    return Transfer.notSent('a payment made is final')
  }

  async hasUnrecordedFill(swap: Swap): Promise<boolean> {
    const { fillPhase } = await this.contracts.of(swap.id)
    return fillPhase === FillPhase.Submitting && swap.to.fact(FactKind.Funding) === null
  }
}
