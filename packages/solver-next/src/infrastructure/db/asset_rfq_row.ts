import type { ValueOf } from '../../domain/shared/brand.js'
import { Rail } from '../../domain/shared/endpoint.js'
import { Amount } from '../../domain/shared/amount.js'
import { Asset } from '../../domain/shared/asset.js'
import { RfqId, SwapId } from '../../domain/shared/ids.js'
import { Timestamp } from '../../domain/shared/time.js'
import { Binding } from '../../domain/swap/binding.js'
import { ContractKind, ContractVersion, Leg, LegState, Reference, Side } from '../../domain/swap/leg.js'
import { Quote } from '../../domain/swap/quote.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import type { FillPhase } from '../../ports/arkade.js'
import { assetRfqReasonOf } from './asset_rfq_reasons.js'
import { assertUnreachable } from '../../domain/shared/unreachable.js'

const BTC = Asset.of('BTC')

export const AssetRfqRowState = {
  Quoted: 'quoted',
  Funded: 'funded',
  Filling: 'filling',
  Filled: 'filled',
  Refused: 'refused',
  Stuck: 'stuck',
} as const

export type AssetRfqRowState = ValueOf<typeof AssetRfqRowState>

/** The columns of `asset_rfq_swap` an asset swap is read from. The table has more; they describe the offer and the price. */
export interface AssetRfqSwapRecord {
  readonly id: string
  readonly state: AssetRfqRowState
  readonly fillPhase: FillPhase | null
  readonly updatedAt: number
  readonly rfqId: string
  /** Null where the leg is sats. */
  readonly fromAssetId: string | null
  readonly fromAmount: bigint
  readonly fromFlatFee: bigint | null
  readonly toAssetId: string | null
  readonly toAmount: bigint
  /** The last second the quote can still be filled in. */
  readonly validUntil: number
  readonly depositTxid: string | null
  readonly depositVout: number | null
  readonly fillTxid: string | null
  readonly failureReason: string | null
  readonly contractVersion: string | null
}

const legsAt = (row: AssetRfqSwapRecord): readonly [from: LegState, to: LegState] => {
  switch (row.state) {
    case AssetRfqRowState.Quoted:
      return [LegState.Pending, LegState.Pending]
    case AssetRfqRowState.Funded:
      return [LegState.Locked, LegState.Pending]
    case AssetRfqRowState.Filling:
    // Only a fill whose outcome nobody knows is parked.
    case AssetRfqRowState.Stuck:
      return [LegState.Locked, LegState.Locking]
    case AssetRfqRowState.Filled:
      return [LegState.Claimed, LegState.Claimed]
    case AssetRfqRowState.Refused:
      return [row.depositTxid === null ? LegState.Pending : LegState.Locked, LegState.Pending]
    default:
      return assertUnreachable(row.state)
  }
}

const OUTCOMES: Partial<Record<AssetRfqRowState, SwapOutcome>> = {
  [AssetRfqRowState.Refused]: SwapOutcome.Refused,
  [AssetRfqRowState.Stuck]: SwapOutcome.Stuck,
}

const references = (...values: (string | null)[]): Reference[] =>
  values.filter((value): value is string => value !== null).map(Reference.of)

const amount = (assetId: string | null, units: bigint): Amount =>
  Amount.of(assetId === null ? BTC : Asset.of(assetId), units)

/** Today's quote is still filled at `validUntil` itself; the model's no longer is. */
const quoteExpiry = (validUntil: number): number => validUntil + 1

/** The row has no revision column. Every write moves `updated_at` forward. */
const revisionOf = (row: { readonly updatedAt: number }): number => row.updatedAt

export const swapFromAssetRfqRow = (row: AssetRfqSwapRecord): Swap => {
  const [from, to] = legsAt(row)
  const outcome = OUTCOMES[row.state] ?? null
  const updatedAt = Timestamp.ofUnixSeconds(row.updatedAt)
  const version = row.contractVersion ? ContractVersion.of(row.contractVersion) : null
  const deposit =
    row.depositTxid === null || row.depositVout === null ? row.depositTxid : `${row.depositTxid}:${row.depositVout}`
  return Swap.restore(
    {
      id: SwapId.of(row.id),
      rfqId: RfqId.of(row.rfqId),
      quote: Quote.of(Timestamp.ofUnixSeconds(quoteExpiry(row.validUntil)), {
        fee: amount(row.fromAssetId, row.fromFlatFee ?? 0n),
        spreadBps: 0,
      }),
      binding: Binding.atomic(),
      from: Leg.restore(
        Side.From,
        {
          rail: Rail.Arkade,
          amount: amount(row.fromAssetId, row.fromAmount),
          contract: ContractKind.AssetSwap,
          version,
        },
        from,
        // The fill is one transaction: it is the claim of the deposit and the payment at once.
        { funding: references(deposit), claim: references(row.fillTxid), refund: [] },
        updatedAt,
      ),
      to: Leg.restore(
        Side.To,
        {
          rail: Rail.Arkade,
          amount: amount(row.toAssetId, row.toAmount),
          contract: ContractKind.AssetSwapPayout,
          version: null,
        },
        to,
        { funding: references(row.fillTxid), claim: [], refund: [] },
        updatedAt,
        // A one-transaction fill is final once sent. If a later pass still does not see it, it was never sent.
        to === LegState.Locking ? updatedAt : null,
      ),
      outcome,
      outcomeReason: outcome === null || row.failureReason === null ? null : assetRfqReasonOf(row.failureReason),
    },
    revisionOf(row),
  )
}
