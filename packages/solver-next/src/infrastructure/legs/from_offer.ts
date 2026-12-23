import type { Timestamp } from '../../domain/shared/time.js'
import { LegState, Reference, ObservedState, type Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { OfferDeposit, OfferDeposits, Offers } from '../../ports/arkade.js'
import type { LegReader } from '../../ports/leg.js'

export const DepositUnusable = { Short: 'deposit_short' } as const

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

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const noDepositOnRecord = swap.from.state === LegState.Pending
    if (!noDepositOnRecord && swap.from.state !== LegState.Locked) return { state: ObservedState.Unknown }
    const tooLateToTakeANewDeposit = noDepositOnRecord && swap.quote.expiredAt(now)
    if (tooLateToTakeANewDeposit) return { state: ObservedState.Pending }
    const offer = await this.offers.offer(swap.id)
    const { depositAssetId: assetId, depositAmount: amount, deposit: recorded } = offer
    const betweenAssets = assetId !== null && offer.payoutAssetId !== null
    const isTheOneOnRecord = (seen: OfferDeposit): boolean =>
      seen.txid === recorded?.txid && seen.vout === recorded.vout
    const accept = (seen: OfferDeposit): boolean =>
      !betweenAssets || ((noDepositOnRecord || isTheOneOnRecord(seen)) && holdsOnly(seen, assetId, amount))
    const deposit = await this.deposits.at(offer, accept)
    const held = deposit === null ? 0n : heldOf(deposit, assetId)
    if (deposit === null || held <= 0n) return { state: ObservedState.Pending }
    // Left to the swap, a short deposit would wait for more. Today it is refused, so it is refused here.
    if (noDepositOnRecord && held < amount)
      return { state: ObservedState.Unusable, reason: DepositUnusable.Short, units: held }
    const reference = Reference.of(`${deposit.txid}:${deposit.vout}`)
    const clientCanTakeItBackFrom = now
    return { state: ObservedState.Locked, units: held, refundOpensAt: clientCanTakeItBackFrom, reference }
  }
}
