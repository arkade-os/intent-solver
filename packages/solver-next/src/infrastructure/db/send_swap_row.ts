import type { ValueOf } from '../../domain/shared/brand.js'
import { Rail } from '../../domain/shared/endpoint.js'
import { Amount } from '../../domain/shared/amount.js'
import { Asset } from '../../domain/shared/asset.js'
import { RfqId, SwapId } from '../../domain/shared/ids.js'
import { UnixSeconds } from '../../domain/shared/time.js'
import { Binding } from '../../domain/swap/binding.js'
import { Hashlock, Preimage } from '../../domain/swap/hashlock.js'
import { ContractKind, ContractVersion, Leg, LegState, Reference, Side } from '../../domain/swap/leg.js'
import { Quote } from '../../domain/swap/quote.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'

const BTC = Asset.of('BTC')

/** The states of the legacy table, as its rows spell them. */
export const SendRowState = {
  Quoted: 'quoted',
  Funded: 'funded',
  Paying: 'paying',
  Paid: 'paid',
  Claiming: 'claiming',
  Claimed: 'claimed',
  Refused: 'refused',
  Stuck: 'stuck',
} as const

type Failed = typeof SendRowState.Refused | typeof SendRowState.Stuck
type Lived = Exclude<ValueOf<typeof SendRowState>, Failed>

/** The columns of `swap` a Lightning send is read from. The table has more; they describe the contract and the payment. */
export interface SendSwapRecord {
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
  readonly payAttemptedAt: number | null
  readonly paymentId: string | null
  readonly preimage: string | null
  readonly claimArkTxid: string | null
  readonly refundArkTxid: string | null
  readonly failureReason: string | null
  readonly rfqId: string | null
  /** Absent on rows written before contracts had versions. */
  readonly contractVersion?: string | null
}

const legsAt = (row: SendSwapRecord, state: Lived): readonly [from: LegState, to: LegState] => {
  switch (state) {
    case SendRowState.Quoted:
      return [LegState.Pending, LegState.Pending]
    case SendRowState.Funded:
      return [LegState.Locked, LegState.Pending]
    case SendRowState.Paying:
      return [LegState.Locked, LegState.Locking]
    case SendRowState.Paid:
      // The node says it paid. Until the preimage is read the domain has nothing to call the leg filled with.
      return [LegState.Locked, LegState.Locking]
    case SendRowState.Claiming:
      return [LegState.Claiming, LegState.Claimed]
    case SendRowState.Claimed:
      return [LegState.Claimed, LegState.Claimed]
  }
}

// A failed row forgets the state it failed from. This is the furthest one its columns still prove.
const lastProven = (row: SendSwapRecord): Lived => {
  if (row.paymentId !== null || row.payAttemptedAt !== null) return SendRowState.Paying
  return row.lockupTxid !== null ? SendRowState.Funded : SendRowState.Quoted
}

const isFailed = (state: Lived | Failed): state is Failed =>
  state === SendRowState.Refused || state === SendRowState.Stuck

const references = (...values: (string | null)[]): Reference[] =>
  values.filter((value): value is string => value !== null).map(Reference.of)

const time = (seconds: number | null): UnixSeconds | null => (seconds === null ? null : UnixSeconds.of(seconds))

// A row can hold any text: an operator may have typed it. One that is not this swap's preimage is treated as absent.
const preimageThatOpens = (hashlock: Hashlock, text: string | null): Preimage | null => {
  const hex = text?.toLowerCase() ?? ''
  if (!/^[0-9a-f]{64}$/.test(hex)) return null
  const preimage = Preimage.of(hex)
  return Preimage.opens(preimage, hashlock) ? preimage : null
}

const versionOf = (row: { contractVersion?: string | null }): ContractVersion | null =>
  row.contractVersion ? ContractVersion.of(row.contractVersion) : null

export const swapFromSendRow = (row: SendSwapRecord): Swap => {
  const failed = isFailed(row.state)
  const hashlock = Hashlock.of(row.paymentHash)
  const preimage = preimageThatOpens(hashlock, row.preimage)
  const [from, written] = legsAt(row, failed ? lastProven(row) : row.state)
  // A preimage that opens the hashlock means whoever the invoice pays has been paid, so the lockup is ours to
  // claim whatever the state says. Today's code follows the state instead, and can refund a lockup it could claim.
  const paidFor = preimage !== null && from === LegState.Locked
  const to = paidFor ? LegState.Claimed : written
  // The row keeps one timestamp for both legs; only the payment attempt has its own.
  const changed = UnixSeconds.of(row.updatedAt)
  const sentAt = to === LegState.Locking ? time(row.payAttemptedAt) : null
  const lockup =
    row.lockupTxid === null || row.lockupVout === null ? row.lockupTxid : `${row.lockupTxid}:${row.lockupVout}`
  return Swap.restore(
    {
      id: SwapId.of(row.id),
      rfqId: row.rfqId === null ? null : RfqId.of(row.rfqId),
      quote: Quote.of(UnixSeconds.of(row.invoiceExpiresAt), {
        fee: Amount.of(BTC, BigInt(Math.max(0, row.amountSats - row.invoiceSats))),
        spreadBps: 0,
      }),
      binding: Binding.hashlock(hashlock, to === LegState.Claimed ? preimage : null),
      from: Leg.restore(
        Side.From,
        {
          rail: Rail.Arkade,
          amount: Amount.of(BTC, BigInt(row.amountSats)),
          contract: ContractKind.Vhtlc,
          version: versionOf(row),
        },
        from,
        { funding: references(lockup), claim: references(row.claimArkTxid), refund: references(row.refundArkTxid) },
        changed,
        time(row.quotedRefundDeadline),
      ),
      to: Leg.restore(
        Side.To,
        {
          rail: Rail.Lightning,
          amount: Amount.of(BTC, BigInt(row.invoiceSats)),
          contract: ContractKind.Lightning,
          version: null,
        },
        to,
        { funding: references(row.paymentId), claim: [], refund: [] },
        sentAt ?? changed,
      ),
      outcome: failed ? (row.state === SendRowState.Refused ? SwapOutcome.Refused : SwapOutcome.Stuck) : null,
      outcomeReason: failed ? row.failureReason : null,
    },
    // The row has no revision column. Every write moves `updated_at` forward, so it serves as one.
    row.updatedAt,
  )
}
