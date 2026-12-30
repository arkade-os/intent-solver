import { isOneOf, stateAndReason, numberOrNull, textOrNull, type Column } from './column.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  causeOf,
  RowUnreadable,
  SwapChangedDuringSave,
  SwapChangedSinceLoad,
  SwapNotFound,
  SwapStore,
} from '../../domain/shared/error.js'
import { NoRowState, RowStateUnknown } from '../../domain/swap/error.js'
import type { SwapId } from '../../domain/shared/ids.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { FactKind, LegState } from '../../domain/swap/leg.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import type { SwapRepository } from '../../ports/swap_repository.js'
import { lightningReceiveReasonOf, lightningReceiveWords } from './lightning_receive_reasons.js'
import {
  LightningReceiveRowState,
  swapFromLightningReceiveRow,
  type LightningReceiveRecord,
} from './lightning_receive_row.js'
import type { SqlConnection } from './sql_connection.js'
import { oneOf } from '../../domain/shared/brand.js'

/** Every column a save to `receive_swap` can change, as the table names them. */
interface Written {
  readonly state: string
  readonly updated_at: number
  readonly htlc_expires_at: number | null
  readonly fund_started_at: number | null
  readonly arkade_lockup_txid: string | null
  readonly arkade_lockup_vout: number | null
  readonly arkade_lockup_value: number | null
  readonly settle_attempted_at: number | null
  readonly preimage: string | null
  readonly refund_ark_txid: string | null
  readonly failure_reason: string | null
}

const WRITTEN = [
  'state',
  'updated_at',
  'htlc_expires_at',
  'fund_started_at',
  'arkade_lockup_txid',
  'arkade_lockup_vout',
  'arkade_lockup_value',
  'settle_attempted_at',
  'preimage',
  'refund_ark_txid',
  'failure_reason',
] as const satisfies readonly (keyof Written)[]

type Stored = Written & Readonly<Record<string, Column>>

const recordOf = (row: Stored): LightningReceiveRecord => ({
  id: String(row.id),
  ...stateAndReason(LightningReceiveRowState, LightningReceiveRowState.Stuck, row),
  updatedAt: Number(row.updated_at),
  paymentHash: String(row.payment_hash),
  amountSats: Number(row.amount_sats),
  // A row quoted before there were fees has no payout of its own: it paid out the whole amount.
  payoutSats: numberOrNull(row.payout_sats) ?? Number(row.amount_sats),
  invoiceExpiresAt: Number(row.invoice_expires_at),
  htlcExpiresAt: numberOrNull(row.htlc_expires_at),
  fundStartedAt: numberOrNull(row.fund_started_at),
  arkadeLockupTxid: textOrNull(row.arkade_lockup_txid),
  arkadeLockupVout: numberOrNull(row.arkade_lockup_vout),
  settleAttemptedAt: numberOrNull(row.settle_attempted_at),
  preimage: textOrNull(row.preimage),
  refundArkTxid: textOrNull(row.refund_ark_txid),
  rfqId: textOrNull(row.rfq_id),
  contractVersion: textOrNull(row.contract_version),
})

/** The table has no revision column: the revision is a digest of every written column. */
const revisionOf = (row: Written): number => {
  const columns = JSON.stringify(WRITTEN.map((column) => row[column]))
  return sha256(new TextEncoder().encode(columns))
    .subarray(0, 6)
    .reduce((revision, byte) => revision * 256 + byte, 0)
}

const STATE_OF_LEGS: Partial<Record<string, string>> = {
  [`${LegState.Pending}/${LegState.Pending}`]: LightningReceiveRowState.Quoted,
  [`${LegState.Locked}/${LegState.Pending}`]: LightningReceiveRowState.Armed,
  [`${LegState.Locked}/${LegState.Locking}`]: LightningReceiveRowState.Armed,
  [`${LegState.Locked}/${LegState.Locked}`]: LightningReceiveRowState.Funded,
  [`${LegState.Locked}/${LegState.Claimed}`]: LightningReceiveRowState.Claimed,
  [`${LegState.Claiming}/${LegState.Claimed}`]: LightningReceiveRowState.Claimed,
  [`${LegState.Claimed}/${LegState.Claimed}`]: LightningReceiveRowState.Settled,
  [`${LegState.Locked}/${LegState.Refunding}`]: LightningReceiveRowState.Refunding,
  [`${LegState.Locked}/${LegState.Refunded}`]: LightningReceiveRowState.Refunded,
}

const stateOf = (swap: Swap): string => {
  // The table has no state for a loss: it is left to a person, as every exposed failure is.
  if (swap.outcome !== null) {
    return swap.outcome === SwapOutcome.Refused ? LightningReceiveRowState.Refused : LightningReceiveRowState.Stuck
  }
  const state = STATE_OF_LEGS[`${swap.from.state}/${swap.to.state}`]
  if (state === undefined) {
    throw new NoRowState('receive_swap', swap.id, swap.state)
  }
  return state
}

type Lockup = Pick<Written, 'arkade_lockup_txid' | 'arkade_lockup_vout' | 'arkade_lockup_value'>

// A funding whose output is not read yet is on record by its transaction alone.
const lockupOf = (swap: Swap, held: Written): Lockup | null => {
  const [txid, vout] = swap.to.fact(FactKind.Funding)?.split(':') ?? []
  if (txid === undefined) {
    return null
  }
  const value = held.arkade_lockup_value
  if (vout === undefined) {
    return { arkade_lockup_txid: txid, arkade_lockup_vout: null, arkade_lockup_value: value }
  }
  // An output is taken for ours by its transaction or by holding exactly the payout.
  const payoutSats = Number(swap.to.amount.units)
  return { arkade_lockup_txid: txid, arkade_lockup_vout: Number(vout), arkade_lockup_value: value ?? payoutSats }
}

// The lease of the one pass that funds: taken when the fill starts, given back when it is certain nothing left.
const fundStartedAt = (swap: Swap, held: Written): number | null => {
  if (swap.to.state === LegState.Locking) {
    return held.fund_started_at ?? swap.to.since.toUnixSeconds()
  }
  const wasFilling = held.state === LightningReceiveRowState.Armed && held.fund_started_at !== null
  const isFillTakenBack = wasFilling && swap.to.state === LegState.Pending && swap.outcome === null
  return isFillTakenBack ? null : held.fund_started_at
}

const settleAttemptedAt = (swap: Swap, held: Written): number | null => {
  const isSettleStarted = swap.from.state === LegState.Claiming
  return held.settle_attempted_at ?? (isSettleStarted ? swap.from.since.toUnixSeconds() : null)
}

const failureReasonOf = (swap: Swap, held: Written, state: string): string | null => {
  const { outcomeReason } = swap
  if (swap.outcome === null || outcomeReason === null) {
    return held.failure_reason
  }
  // A reason read from the row is worded again only when the swap moved since: saving must not rewrite history.
  const isFromRow = held.failure_reason !== null && outcomeReason.equals(lightningReceiveReasonOf(held.failure_reason))
  if (isFromRow && state === held.state) {
    return held.failure_reason
  }
  return lightningReceiveWords(outcomeReason, { isArmed: swap.from.state !== LegState.Pending })
}

/**
 * The row after the swap is saved over it. A column the swap has nothing to say about keeps what it holds:
 * a swap restored from a row forgets what its state does not vouch for, and saving must not erase that.
 */
const written = (swap: Swap, held: Written, at: number): Written => {
  const state = stateOf(swap)
  // The expiry the hold was armed under is what a failing settle is later judged by, so it is written once.
  const isArmedNow = held.state === LightningReceiveRowState.Quoted && swap.from.state !== LegState.Pending
  const next: Written = {
    ...held,
    state,
    htlc_expires_at: isArmedNow ? (swap.from.refundOpensAt?.toUnixSeconds() ?? null) : held.htlc_expires_at,
    fund_started_at: fundStartedAt(swap, held),
    ...lockupOf(swap, held),
    settle_attempted_at: settleAttemptedAt(swap, held),
    preimage: swap.preimage ?? held.preimage,
    refund_ark_txid: swap.to.fact(FactKind.Refund) ?? held.refund_ark_txid,
    failure_reason: failureReasonOf(swap, held, state),
  }
  const isUnchanged = WRITTEN.every((column) => next[column] === held[column])
  return isUnchanged ? held : { ...next, updated_at: at }
}

const SELECT = 'SELECT * FROM receive_swap WHERE id = ?'
const assignments = WRITTEN.map((column) => `${column} = ?`).join(', ')
const stillHeld = WRITTEN.map((column) => `${column} IS ?`).join(' AND ')
const UPDATE = `UPDATE receive_swap SET ${assignments} WHERE id = ? AND ${stillHeld}`
const INSERT_EVENT =
  'INSERT INTO receive_swap_event (swap_id, at, from_state, to_state, detail) VALUES (?, ?, ?, ?, NULL)'

const valuesOf = (row: Written): Column[] => WRITTEN.map((column) => row[column])

const restamped = (swap: Swap, row: Written): Swap => Swap.restore(swap.snapshot, revisionOf(row))

/** Swaps of the Lightning receive route, kept in the `receive_swap` table production already has. */
export class LightningReceiveRepository implements SwapRepository {
  constructor(
    private readonly sql: SqlConnection,
    private readonly now: () => Timestamp,
  ) {}

  async load(id: SwapId): Promise<Swap> {
    const row = await this.sql.get<Stored>(SELECT, [id])
    if (row === undefined) {
      throw new SwapNotFound(SwapStore.LightningReceive, id)
    }
    try {
      return restamped(swapFromLightningReceiveRow(recordOf(row)), row)
    } catch (error) {
      throw new RowUnreadable(SwapStore.LightningReceive, id, causeOf(error))
    }
  }

  async save(swap: Swap): Promise<Swap> {
    const held = await this.sql.get<Stored>(SELECT, [swap.id])
    if (held === undefined || revisionOf(held) !== swap.version) {
      throw new SwapChangedSinceLoad(SwapStore.LightningReceive, swap.id)
    }
    if (!isOneOf(LightningReceiveRowState, held.state)) {
      throw new RowStateUnknown('receive_swap', swap.id, held.state)
    }
    const next = written(swap, held, this.now().toUnixSeconds())
    if (next === held) {
      return swap
    }
    await this.sql.transaction(async () => {
      // The row read above is what the update is conditional on, so a write in between is still a lost race.
      const { changes } = await this.sql.run(UPDATE, [...valuesOf(next), swap.id, ...valuesOf(held)])
      if (changes !== 1) {
        throw new SwapChangedDuringSave(SwapStore.LightningReceive, swap.id)
      }
      if (next.state !== held.state) {
        await this.sql.run(INSERT_EVENT, [swap.id, next.updated_at, held.state, next.state])
      }
    })
    return restamped(swap, next)
  }
}
