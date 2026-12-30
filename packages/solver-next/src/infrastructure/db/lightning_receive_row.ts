import type { ValueOf } from '../../domain/shared/brand.js'
import { Rail } from '../../domain/shared/endpoint.js'
import { Amount } from '../../domain/shared/amount.js'
import { Asset } from '../../domain/shared/asset.js'
import { RfqId, SwapId } from '../../domain/shared/ids.js'
import { Timestamp } from '../../domain/shared/time.js'
import { Binding } from '../../domain/swap/binding.js'
import { Hashlock, Preimage } from '../../domain/swap/hashlock.js'
import { ContractKind, ContractVersion, Leg, LegState, Reference, Side } from '../../domain/swap/leg.js'
import { Quote } from '../../domain/swap/quote.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import { lightningReceiveReasonOf } from './lightning_receive_reasons.js'
import { assertUnreachable } from '../../domain/shared/unreachable.js'

const BTC = Asset.of('BTC')

/** The states of the legacy table, as its rows spell them. */
export const LightningReceiveRowState = {
  Quoted: 'quoted',
  Armed: 'armed',
  Funded: 'funded',
  Claimed: 'claimed',
  Refunding: 'refunding',
  Settled: 'settled',
  Refunded: 'refunded',
  Refused: 'refused',
  Stuck: 'stuck',
} as const

type Failed = typeof LightningReceiveRowState.Refused | typeof LightningReceiveRowState.Stuck
type Lived = Exclude<ValueOf<typeof LightningReceiveRowState>, Failed>

/** The columns of `receive_swap` a swap is read from. The table has more; they describe the contract. */
export interface LightningReceiveRecord {
  readonly id: string
  readonly state: Lived | Failed
  readonly updatedAt: number
  readonly paymentHash: string
  readonly amountSats: number
  readonly payoutSats: number
  readonly invoiceExpiresAt: number
  readonly htlcExpiresAt: number | null
  readonly fundStartedAt: number | null
  readonly arkadeLockupTxid: string | null
  readonly arkadeLockupVout: number | null
  readonly settleAttemptedAt: number | null
  readonly preimage: string | null
  readonly refundArkTxid: string | null
  readonly failureReason: string | null
  readonly rfqId: string | null
  /** Absent on rows written before contracts had versions. */
  readonly contractVersion?: string | null
}

const legsAt = (row: LightningReceiveRecord, state: Lived): readonly [from: LegState, to: LegState] => {
  switch (state) {
    case LightningReceiveRowState.Quoted:
      return [LegState.Pending, LegState.Pending]
    case LightningReceiveRowState.Armed: {
      const isFillInFlight = row.fundStartedAt !== null
      return [LegState.Locked, isFillInFlight ? LegState.Locking : LegState.Pending]
    }
    case LightningReceiveRowState.Funded:
      return [LegState.Locked, LegState.Locked]
    case LightningReceiveRowState.Claimed:
      return [row.settleAttemptedAt === null ? LegState.Locked : LegState.Claiming, LegState.Claimed]
    case LightningReceiveRowState.Refunding:
      return [LegState.Locked, LegState.Refunding]
    case LightningReceiveRowState.Settled:
      return [LegState.Claimed, LegState.Claimed]
    case LightningReceiveRowState.Refunded:
      // The hold is left to expire and that is never recorded, so the row only proves it was armed.
      return [LegState.Locked, LegState.Refunded]
    default:
      return assertUnreachable(state)
  }
}

// A failed row does not keep the state it failed from.
const lastProvenState = (row: LightningReceiveRecord): Lived => {
  if (row.preimage) {
    return LightningReceiveRowState.Claimed
  }
  if (row.arkadeLockupTxid !== null) {
    return LightningReceiveRowState.Funded
  }
  return row.htlcExpiresAt !== null || row.fundStartedAt !== null
    ? LightningReceiveRowState.Armed
    : LightningReceiveRowState.Quoted
}

const isFailed = (state: Lived | Failed): state is Failed =>
  state === LightningReceiveRowState.Refused || state === LightningReceiveRowState.Stuck

// A lockup recorded without its output index stays a bare txid: nothing here guesses which output is ours.
const lockupOf = (row: LightningReceiveRecord): Reference[] => {
  if (row.arkadeLockupTxid === null) {
    return []
  }
  const vout = row.arkadeLockupVout
  return [Reference.of(vout === null ? row.arkadeLockupTxid : `${row.arkadeLockupTxid}:${vout}`)]
}

const time = (seconds: number | null): Timestamp | null => (seconds === null ? null : Timestamp.ofUnixSeconds(seconds))

/** The row has no revision column. Every write moves `updated_at` forward. */
const revisionOf = (row: { readonly updatedAt: number }): number => row.updatedAt

export const swapFromLightningReceiveRow = (row: LightningReceiveRecord): Swap => {
  const hasFailed = isFailed(row.state)
  const [from, to] = legsAt(row, isFailed(row.state) ? lastProvenState(row) : row.state)
  // The row keeps one timestamp for both legs; only the fund lease has its own.
  const updatedAt = Timestamp.ofUnixSeconds(row.updatedAt)
  const fillStarted = to === LegState.Locking ? time(row.fundStartedAt) : null
  const amount = Amount.of(BTC, BigInt(row.amountSats))
  const payout = Amount.of(BTC, BigInt(row.payoutSats))
  const fee = Amount.of(BTC, BigInt(Math.max(0, row.amountSats - row.payoutSats)))
  const refund = row.refundArkTxid === null ? [] : [Reference.of(row.refundArkTxid)]
  const version = row.contractVersion ? ContractVersion.of(row.contractVersion) : null
  return Swap.restore(
    {
      id: SwapId.of(row.id),
      rfqId: row.rfqId === null ? null : RfqId.of(row.rfqId),
      quote: Quote.of(Timestamp.ofUnixSeconds(row.invoiceExpiresAt), { fee, spreadBps: 0 }),
      // An empty preimage is how a row without one has been seen to say so. A row edited by hand can hold one
      // in a state that never had it; today's planner goes by the state, and so does the swap.
      binding: Binding.hashlock(
        Hashlock.of(row.paymentHash),
        to === LegState.Claimed && row.preimage ? Preimage.of(row.preimage) : null,
      ),
      from: Leg.restore(
        Side.From,
        { rail: Rail.Lightning, amount, contract: ContractKind.Lightning, version: null },
        from,
        { funding: [], claim: [], refund: [] },
        updatedAt,
        // A hold nobody paid into has no expiry, whatever an earlier life of the row left in the column.
        from === LegState.Pending ? null : time(row.htlcExpiresAt),
      ),
      to: Leg.restore(
        Side.To,
        { rail: Rail.Arkade, amount: payout, contract: ContractKind.Vhtlc, version },
        to,
        { funding: lockupOf(row), claim: [], refund },
        fillStarted ?? updatedAt,
      ),
      outcome: hasFailed
        ? row.state === LightningReceiveRowState.Refused
          ? SwapOutcome.Refused
          : SwapOutcome.Stuck
        : null,
      outcomeReason: hasFailed && row.failureReason !== null ? lightningReceiveReasonOf(row.failureReason) : null,
    },
    revisionOf(row),
  )
}
