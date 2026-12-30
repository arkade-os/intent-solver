import { feeSats } from './column.js'
import { OnchainHtlc } from '../../domain/contract/onchain_htlc.js'
import type { ValueOf } from '../../domain/shared/brand.js'
import { Rail } from '../../domain/shared/endpoint.js'
import { Amount } from '../../domain/shared/amount.js'
import { Asset } from '../../domain/shared/asset.js'
import { RfqId, SwapId } from '../../domain/shared/ids.js'
import { Duration, Timestamp } from '../../domain/shared/time.js'
import { Binding } from '../../domain/swap/binding.js'
import { Hashlock, Preimage } from '../../domain/swap/hashlock.js'
import { ContractKind, ContractVersion, Leg, LegState, Reference, Side } from '../../domain/swap/leg.js'
import { Quote } from '../../domain/swap/quote.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import { onchainSendReasonOf } from './onchain_send_reasons.js'
import { assertUnreachable } from '../../domain/shared/unreachable.js'

const BTC = Asset.of('BTC')

/** The states of the legacy table, as its rows spell them. */
export const OnchainSendRowState = {
  Quoted: 'quoted',
  Funded: 'funded',
  FundingOnchain: 'funding_onchain',
  AwaitingClaim: 'awaiting_claim',
  Claiming: 'claiming',
  Claimed: 'claimed',
  RefundingOnchain: 'refunding_onchain',
  Refunded: 'refunded',
  Refused: 'refused',
  Stuck: 'stuck',
} as const

type Failed = typeof OnchainSendRowState.Refused | typeof OnchainSendRowState.Stuck
type Lived = Exclude<ValueOf<typeof OnchainSendRowState>, Failed>

/** The columns of `send_onchain_swap` an onchain send is read from. The table has more; they describe the two contracts. */
export interface OnchainSendSwapRecord {
  readonly id: string
  readonly state: Lived | Failed
  readonly updatedAt: number
  readonly paymentHash: string
  /** What the client locks: the payout and our fee. */
  readonly amountSats: number
  readonly payoutSats: number
  /** When the client can take the lockup back. */
  readonly refundLocktime: number
  readonly htlcLocktime: number
  /** Seconds our refund also waits after the funding confirms. Absent or null on an HTLC without that delay. */
  readonly htlcRefundDelay?: number | null
  readonly fundingConfirmedAt?: number | null
  readonly onchainLockupTxid: string | null
  readonly onchainLockupVout: number | null
  readonly fundingTxid: string | null
  readonly fundingVout: number | null
  /** The signed funding, written before it is broadcast. */
  readonly fundingTx: string | null
  readonly fundStartedAt: number | null
  readonly preimage: string | null
  readonly claimArkTxid: string | null
  readonly onchainRefundTxid: string | null
  /** The refunds `onchainRefundTxid` replaced, newest first. */
  readonly onchainRefundPriorTxids: readonly string[]
  readonly refundArkTxid: string | null
  /** Set once the lockup is back with the client, and never taken back. */
  readonly refundOutcome: string | null
  readonly failureReason: string | null
  readonly rfqId: string | null
  /** Absent on rows written before contracts had versions. */
  readonly contractVersion?: string | null
}

const legsAt = (row: OnchainSendSwapRecord, state: Lived): readonly [from: LegState, to: LegState] => {
  switch (state) {
    case OnchainSendRowState.Quoted:
      return [LegState.Pending, LegState.Pending]
    case OnchainSendRowState.Funded:
      return [LegState.Locked, LegState.Pending]
    case OnchainSendRowState.FundingOnchain:
      return [LegState.Locked, LegState.Locking]
    case OnchainSendRowState.AwaitingClaim:
      return [LegState.Locked, LegState.Locked]
    case OnchainSendRowState.Claiming:
      return [LegState.Claiming, LegState.Claimed]
    case OnchainSendRowState.Claimed:
      return [LegState.Claimed, LegState.Claimed]
    case OnchainSendRowState.RefundingOnchain:
      return [LegState.Locked, LegState.Refunding]
    case OnchainSendRowState.Refunded: {
      // As the refund sweep reads it: a lockup handed back in part is still owed back.
      const isLockupRefunded = row.refundOutcome !== null
      return [isLockupRefunded ? LegState.Refunded : LegState.Locked, LegState.Refunded]
    }
    default:
      return assertUnreachable(state)
  }
}

// A failed row does not keep the state it failed from.
const lastProvenState = (row: OnchainSendSwapRecord): Lived => {
  if (row.onchainRefundTxid !== null || row.onchainRefundPriorTxids.length > 0) {
    return OnchainSendRowState.RefundingOnchain
  }
  if (row.fundingTxid !== null) {
    return OnchainSendRowState.AwaitingClaim
  }
  if (row.fundingTx !== null || row.fundStartedAt !== null) {
    return OnchainSendRowState.FundingOnchain
  }
  return row.onchainLockupTxid !== null ? OnchainSendRowState.Funded : OnchainSendRowState.Quoted
}

const isFailed = (state: Lived | Failed): state is Failed =>
  state === OnchainSendRowState.Refused || state === OnchainSendRowState.Stuck

const STATES_WITH_NOTHING_OUT: readonly string[] = [
  OnchainSendRowState.Quoted,
  OnchainSendRowState.Funded,
  OnchainSendRowState.Refused,
]

// A funding on the row is out, or may be, whatever state the row was since put in. Refused, it would be over
// with our HTLC neither claimed nor refunded: it is read as still running instead.
const isFundedBehindState = (row: OnchainSendSwapRecord): boolean =>
  STATES_WITH_NOTHING_OUT.includes(row.state) && (row.fundingTxid !== null || row.fundingTx !== null)

const legsOf = (row: OnchainSendSwapRecord): readonly [from: LegState, to: LegState] => {
  if (isFundedBehindState(row)) {
    return legsAt(row, lastProvenState(row))
  }
  if (!isFailed(row.state)) {
    return legsAt(row, row.state)
  }
  const [held, sent] = legsAt(row, lastProvenState(row))
  if (row.state !== OnchainSendRowState.Refused) {
    return [held, sent]
  }
  // As the refund sweep reads it: whatever stands at the lockup of a refused row is owed back, adopted or not.
  const from = row.refundOutcome === null ? LegState.Locked : LegState.Refunded
  // A row is refused over a started funding only while none is signed, so the start alone names nothing sent.
  return [from, sent === LegState.Locking ? LegState.Pending : sent]
}

const references = (...values: (string | null)[]): Reference[] =>
  values.filter((value): value is string => value !== null).map(Reference.of)

const outpoint = (txid: string | null, vout: number | null): string | null =>
  txid === null || vout === null ? txid : `${txid}:${vout}`

/** The row has no revision column. Every write moves `updated_at` forward. */
const revisionOf = (row: { readonly updatedAt: number }): number => row.updatedAt

// A row can hold any text: an admin may have typed it.
const validPreimage = (hashlock: Hashlock, text: string | null): Preimage | null => {
  const hex = text?.toLowerCase() ?? ''
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    return null
  }
  const preimage = Preimage.of(hex)
  return Preimage.opens(preimage, hashlock) ? preimage : null
}

export const swapFromOnchainSendRow = (row: OnchainSendSwapRecord): Swap => {
  const hasFailed = isFailed(row.state) && !isFundedBehindState(row)
  const hashlock = Hashlock.of(row.paymentHash)
  const preimage = validPreimage(hashlock, row.preimage)
  // The preimage is the client's own secret, so on the row it proves nothing was paid: only a funded HTLC that a
  // failed row still names makes it a claim.
  const wasClaimed = hasFailed && preimage !== null && row.fundingTxid !== null
  const [from, to] = wasClaimed ? ([LegState.Locked, LegState.Claimed] as const) : legsOf(row)
  const updatedAt = Timestamp.ofUnixSeconds(row.updatedAt)
  const startedAt = to === LegState.Locking ? Timestamp.ofUnixSecondsOrNull(row.fundStartedAt) : null
  const isFunded = to === LegState.Locked || to === LegState.Refunding
  const refundOpens = isFunded
    ? OnchainHtlc.of(
        Timestamp.ofUnixSeconds(row.htlcLocktime),
        row.htlcRefundDelay ? Duration.seconds(row.htlcRefundDelay) : null,
      ).refundOpensAt(row.fundingConfirmedAt == null ? null : Timestamp.ofUnixSeconds(row.fundingConfirmedAt))
    : null
  return Swap.restore(
    {
      id: SwapId.of(row.id),
      rfqId: row.rfqId === null ? null : RfqId.of(row.rfqId),
      // No quote expiry: the deposit leg limits how long the lockup may take to arrive.
      quote: Quote.of(null, {
        fee: Amount.of(BTC, BigInt(feeSats(row.amountSats, row.payoutSats))),
        spreadBps: 0,
      }),
      binding: Binding.hashlock(hashlock, to === LegState.Claimed ? preimage : null),
      from: Leg.restore(
        Side.From,
        {
          rail: Rail.Arkade,
          amount: Amount.of(BTC, BigInt(row.amountSats)),
          contract: ContractKind.Vhtlc,
          version: row.contractVersion ? ContractVersion.of(row.contractVersion) : null,
        },
        from,
        {
          funding: references(outpoint(row.onchainLockupTxid, row.onchainLockupVout)),
          claim: references(row.claimArkTxid),
          refund: references(row.refundArkTxid),
        },
        updatedAt,
        Timestamp.ofUnixSeconds(row.refundLocktime),
      ),
      to: Leg.restore(
        Side.To,
        {
          rail: Rail.Onchain,
          amount: Amount.of(BTC, BigInt(row.payoutSats)),
          contract: ContractKind.OnchainHtlc,
          version: null,
        },
        to,
        {
          funding: references(outpoint(row.fundingTxid, row.fundingVout)),
          claim: [],
          refund: references(...[...row.onchainRefundPriorTxids].reverse(), row.onchainRefundTxid),
        },
        startedAt ?? updatedAt,
        refundOpens,
      ),
      outcome: hasFailed ? (row.state === OnchainSendRowState.Refused ? SwapOutcome.Refused : SwapOutcome.Stuck) : null,
      outcomeReason: hasFailed && row.failureReason !== null ? onchainSendReasonOf(row.failureReason) : null,
    },
    revisionOf(row),
  )
}
