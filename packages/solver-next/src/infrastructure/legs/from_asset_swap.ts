import { OfferDepositNotRefunded, OfferDepositNotSettled } from '../../domain/shared/error.js'
import type { Timestamp } from '../../domain/shared/time.js'
import type { Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { OfferDeposits, Offers } from '../../ports/arkade.js'
import type { FromLeg, Transfer } from '../../ports/leg.js'
import { FromAssetSwapReader } from './from_asset_swap_reader.js'

/**
 * `FromAssetSwapReader` as the leg of a swap that is advanced. It has nothing to send of its own: the fill takes the
 * deposit in the transaction that pays, and only the client can take a deposit back from an offer.
 */
export class FromAssetSwap implements FromLeg {
  private readonly reader: FromAssetSwapReader

  constructor(offers: Offers, deposits: OfferDeposits) {
    this.reader = new FromAssetSwapReader(offers, deposits)
  }

  observe(swap: Swap, now: Timestamp): Promise<Observation> {
    return this.reader.observe(swap, now)
  }

  async settle(swap: Swap): Promise<Transfer> {
    throw new OfferDepositNotSettled(swap.id)
  }

  async refund(swap: Swap): Promise<Transfer> {
    throw new OfferDepositNotRefunded(swap.id)
  }

  /** An offer's address cannot be closed: a deposit that comes late is the client's to take back. */
  async closeDeposit(): Promise<void> {}
}
