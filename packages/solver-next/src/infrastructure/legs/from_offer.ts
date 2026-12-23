import type { UnixSeconds } from '../../domain/shared/time.js'
import { LegState, Reference, Shown, type Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { OfferDeposit, OfferDeposits, Offers } from '../../ports/arkade.js'
import type { LegReader } from '../../ports/leg.js'

export const DEPOSIT_SHORT = 'deposit_short'

const heldOf = (deposit: OfferDeposit, assetId: string | null): bigint =>
  assetId === null
    ? deposit.sats
    : deposit.assets.reduce((sum, held) => (held.assetId === assetId ? sum + held.amount : sum), 0n)

const holdsOnly = (deposit: OfferDeposit, assetId: string | null, amount: bigint): boolean =>
  heldOf(deposit, assetId) === amount && deposit.assets.every((held) => held.assetId === assetId || held.amount === 0n)

/** The `from` leg of an asset swap: the client deposits at the offer's script, and our fill takes it from there. */
export class FromOffer implements LegReader {
  constructor(
    private readonly offers: Offers,
    private readonly deposits: OfferDeposits,
  ) {}

  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const first = swap.from.state === LegState.Pending
    if (!first && swap.from.state !== LegState.Locked) return { state: Shown.Unknown }
    // A deposit first seen after the quote lapsed is never taken, so it is not looked for.
    if (first && swap.quote.expiredAt(now)) return { state: Shown.Pending }
    const offer = await this.offers.offer(swap.id)
    const { depositAssetId: assetId, depositAmount: amount, deposit: recorded } = offer
    const betweenAssets = assetId !== null && offer.payoutAssetId !== null
    // Between two assets only the exact amount with nothing beside it counts, and once recorded only that output.
    const accept = (seen: OfferDeposit): boolean =>
      !betweenAssets ||
      ((first || (seen.txid === recorded?.txid && seen.vout === recorded.vout)) && holdsOnly(seen, assetId, amount))
    const deposit = await this.deposits.at(offer, accept)
    const held = deposit === null ? 0n : heldOf(deposit, assetId)
    if (deposit === null || held <= 0n) return { state: Shown.Pending }
    // Left to the swap, a short deposit would wait for more. Today it is refused, so it is refused here.
    if (first && held < amount) return { state: Shown.Unusable, reason: DEPOSIT_SHORT, units: held }
    const reference = Reference.of(`${deposit.txid}:${deposit.vout}`)
    // The client can take it back at any moment, with the server alone.
    return { state: Shown.Locked, units: held, expiresAt: now, reference }
  }
}
