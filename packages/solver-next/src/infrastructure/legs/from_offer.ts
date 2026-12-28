import { RuleViolated } from '../../domain/shared/error.js'
import type { Timestamp } from '../../domain/shared/time.js'
import type { Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { OfferDeposits, Offers } from '../../ports/arkade.js'
import type { FromLeg, Transfer } from '../../ports/leg.js'
import { FromOfferReader } from './from_offer_reader.js'

/**
 * `FromOfferReader` as the leg of a swap that is advanced. It has nothing to send of its own: the fill takes the
 * deposit in the transaction that pays, and only the client can take a deposit back from an offer.
 */
export class FromOffer implements FromLeg {
  private readonly reader: FromOfferReader

  constructor(offers: Offers, deposits: OfferDeposits) {
    this.reader = new FromOfferReader(offers, deposits)
  }

  observe(swap: Swap, now: Timestamp): Promise<Observation> {
    return this.reader.observe(swap, now)
  }

  async settle(swap: Swap): Promise<Transfer> {
    throw new RuleViolated(`swap ${swap.id}: a deposit at an offer is taken by the fill, never settled apart`)
  }

  async refund(swap: Swap): Promise<Transfer> {
    throw new RuleViolated(`swap ${swap.id}: a deposit at an offer is the client's alone to take back`)
  }

  /** An offer's address cannot be closed: a deposit that comes late is the client's to take back. */
  async closeDeposit(): Promise<void> {}
}
