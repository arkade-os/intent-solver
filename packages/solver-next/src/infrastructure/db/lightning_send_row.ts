import { feeSats } from './column.js'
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
import { lightningSendReasonOf } from './lightning_send_reasons.js'
import { assertUnreachable } from '../../domain/shared/unreachable.js'

/** The states of the legacy table, as its rows spell them. */
export const LightningSendRowState = {
  Quoted: 'quoted',
  Funded: 'funded',
  Paying: 'paying',
  Paid: 'paid',
  Claiming: 'claiming',
  Claimed: 'claimed',
  Refused: 'refused',
  Stuck: 'stuck',
} as const

type Failed = typeof LightningSendRowState.Refused | typeof LightningSendRowState.Stuck
type Lived = Exclude<ValueOf<typeof LightningSendRowState>, Failed>

/** The columns of `swap` a Lightning send is read from. The table has more; they describe the contract and the payment. */
export interface LightningSendRecord {
  readonly id: string
  readonly state: Lived | Failed
  readonly updatedAt: number
  readonly paymentHash: string
  /** What the client locks: the invoice and our fee. */
  readonly amountSats: number
  /** The invoice alone. It is not a column: the caller reads it from the invoice. */
  readonly invoiceSats: number
  readonly invoiceExpiresAt: number
  readonly quotedRefundDeadline: number | null
  readonly lockupTxid: string | null
  readonly lockupVout: number | null
  /** What the lockup held when it was adopted, or when it was refused. */
  readonly lockupValue: number | null
  readonly payAttemptedAt: number | null
  readonly paymentId: string | null
  readonly preimage: string | null
  readonly claimArkTxid: string | null
  readonly refundArkTxid: string | null
  /** Set once the lockup is known to be back with the client. */
  readonly refundOutcome: string | null
  readonly failureReason: string | null
  readonly rfqId: string | null
  /** Absent on rows written before contracts had versions. */
  readonly contractVersion?: string | null
}

const legsAt = (row: LightningSendRecord, state: Lived): readonly [from: LegState, to: LegState] => {
  switch (state) {
    case LightningSendRowState.Quoted:
      return [LegState.Pending, LegState.Pending]
    case LightningSendRowState.Funded:
      return [LegState.Locked, LegState.Pending]
    case LightningSendRowState.Paying:
      return [LegState.Locked, LegState.Locking]
    case LightningSendRowState.Paid:
      // The node reports the payment as paid, but without the preimage the leg cannot be recorded as claimed.
      return [LegState.Locked, LegState.Locking]
    case LightningSendRowState.Claiming:
      return [LegState.Claiming, LegState.Claimed]
    case LightningSendRowState.Claimed:
      return [LegState.Claimed, LegState.Claimed]
    default:
      return assertUnreachable(state)
  }
}

// A failed row does not keep the state it failed from.
const lastProvenState = (row: LightningSendRecord): Lived => {
  if (row.paymentId !== null || row.payAttemptedAt !== null) {
    return LightningSendRowState.Paying
  }
  return row.lockupTxid !== null ? LightningSendRowState.Funded : LightningSendRowState.Quoted
}

const heldByRefused = (row: LightningSendRecord): LegState =>
  (row.lockupValue ?? 0) > 0 ? LegState.Locked : LegState.Pending

const isFailed = (state: Lived | Failed): state is Failed =>
  state === LightningSendRowState.Refused || state === LightningSendRowState.Stuck

const references = (...values: (string | null)[]): Reference[] =>
  values.filter((value): value is string => value !== null).map(Reference.of)

// A row can hold any text: an admin may have typed it.
const validPreimage = (hashlock: Hashlock, text: string | null): Preimage | null => {
  const hex = text?.toLowerCase() ?? ''
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    return null
  }
  const preimage = Preimage.of(hex)
  return Preimage.opens(preimage, hashlock) ? preimage : null
}

const versionOf = (row: { contractVersion?: string | null }): ContractVersion | null =>
  row.contractVersion ? ContractVersion.of(row.contractVersion) : null

/** The row has no revision column. Every write moves `updated_at` forward. */
const revisionOf = (row: { readonly updatedAt: number }): number => row.updatedAt

export const swapFromLightningSendRow = (row: LightningSendRecord): Swap => {
  const hasFailed = isFailed(row.state)
  const hashlock = Hashlock.of(row.paymentHash)
  const preimage = validPreimage(hashlock, row.preimage)
  const isRefused = row.state === LightningSendRowState.Refused
  const [lived, sent] = legsAt(row, hasFailed ? lastProvenState(row) : row.state)
  // As the refund sweep reads it: a refused row holds what it wrote down, adopted or not.
  const held = isRefused ? heldByRefused(row) : lived
  const isReturned = isRefused && held === LegState.Locked && row.refundOutcome !== null
  const from = isReturned ? LegState.Refunded : held
  // A refused row vouches that no payment of ours is out, whatever attempt it still names.
  const written = isRefused && sent === LegState.Locking ? LegState.Pending : sent
  // A preimage that opens the hashlock means whoever the invoice pays has been paid, so the lockup is ours to
  // claim whatever the state says.
  const isPaid = preimage !== null && from === LegState.Locked
  const to = isPaid ? LegState.Claimed : written
  // The row keeps one timestamp for both legs; only the payment attempt has its own.
  const updatedAt = Timestamp.ofUnixSeconds(row.updatedAt)
  const sentAt = to === LegState.Locking ? Timestamp.ofUnixSecondsOrNull(row.payAttemptedAt) : null
  // The row has no time of its own for a send made again. Until a payment is named, only a send writes the row.
  const lastTriedAt = to === LegState.Locking && row.paymentId === null ? updatedAt : (sentAt ?? updatedAt)
  const lockup =
    row.lockupTxid === null || row.lockupVout === null ? row.lockupTxid : `${row.lockupTxid}:${row.lockupVout}`
  return Swap.restore(
    {
      id: SwapId.of(row.id),
      rfqId: row.rfqId === null ? null : RfqId.of(row.rfqId),
      quote: Quote.of(Timestamp.ofUnixSeconds(row.invoiceExpiresAt), {
        fee: Amount.of(Asset.BTC, BigInt(feeSats(row.amountSats, row.invoiceSats))),
        spreadBps: 0,
      }),
      binding: Binding.hashlock(hashlock, to === LegState.Claimed ? preimage : null),
      from: Leg.restore(
        Side.From,
        {
          rail: Rail.Arkade,
          amount: Amount.of(Asset.BTC, BigInt(row.amountSats)),
          contract: ContractKind.Vhtlc,
          version: versionOf(row),
        },
        from,
        { funding: references(lockup), claim: references(row.claimArkTxid), refund: references(row.refundArkTxid) },
        updatedAt,
        Timestamp.ofUnixSecondsOrNull(row.quotedRefundDeadline),
      ),
      to: Leg.restore(
        Side.To,
        {
          rail: Rail.Lightning,
          amount: Amount.of(Asset.BTC, BigInt(row.invoiceSats)),
          contract: ContractKind.Lightning,
          version: null,
        },
        to,
        { funding: references(row.paymentId), claim: [], refund: [] },
        sentAt ?? updatedAt,
        null,
        lastTriedAt,
      ),
      outcome: hasFailed ? (isRefused ? SwapOutcome.Refused : SwapOutcome.Stuck) : null,
      outcomeReason: hasFailed && row.failureReason !== null ? lightningSendReasonOf(row.failureReason) : null,
    },
    revisionOf(row),
  )
}
