import { FillBlocked, FillDeferred, NothingSent } from '../../domain/shared/error.js'
import { Reason } from '../../domain/shared/reason.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { FactKind, type Observation, Reference } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { FillPhase, type FillLatch, type Inventory, type OfferFills, type Offers } from '../../ports/arkade.js'
import { Fill, type ToLeg, type Transfer } from '../../ports/leg.js'
import { ToAssetSwapPayoutReader } from './to_asset_swap_payout_reader.js'

/** `ToAssetSwapPayoutReader` as a leg that acts: one transaction pays the client and takes their deposit. */
export class ToAssetSwapPayout implements ToLeg {
  private readonly reader: ToAssetSwapPayoutReader

  constructor(
    private readonly offers: Offers,
    inventory: Inventory,
    private readonly fills: OfferFills,
    private readonly latch: FillLatch,
    private readonly clock: () => Timestamp,
  ) {
    this.reader = new ToAssetSwapPayoutReader(offers, inventory)
  }

  observe(swap: Swap, now: Timestamp): Promise<Observation> {
    return this.reader.observe(swap, now)
  }

  async fill(swap: Swap): Promise<Fill> {
    const offer = await this.offers.offer(swap.id)
    const isQuoteOver = (): boolean => swap.quote.expiredAt(this.clock())
    // Choosing the coins takes time, so the quote is asked on both sides of the latch.
    const beforeSending = async (): Promise<boolean> => {
      if (isQuoteOver() || !(await this.latch.close(swap.id))) {
        return false
      }
      if (!isQuoteOver()) {
        return true
      }
      await this.latch.reopen(swap.id)
      return false
    }

    let txid: string
    try {
      txid = await this.fills.fill(offer, beforeSending)
    } catch (error) {
      if (error instanceof FillDeferred || error instanceof NothingSent) {
        throw error
      }
      // It may have left: the swap is not filled again, and a person finds out how it ended.
      throw new FillBlocked(Reason.unexpectedError(error instanceof Error ? error.message : String(error)))
    }
    return Fill.final(Reference.of(txid))
  }

  /** A payment made is final, so there is never one to take back. */
  async refund(): Promise<Transfer | null> {
    return null
  }

  async hasUnrecordedFill(swap: Swap): Promise<boolean> {
    const { fillPhase } = await this.offers.offer(swap.id)
    return fillPhase === FillPhase.Submitting && swap.to.fact(FactKind.Funding) === null
  }
}
