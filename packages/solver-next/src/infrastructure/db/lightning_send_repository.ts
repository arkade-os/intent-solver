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
import { Timestamp } from '../../domain/shared/time.js'
import { FactKind, LegState } from '../../domain/swap/leg.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import type { SwapRepository } from '../../ports/swap_repository.js'
import { AdoptedOutputs } from '../../domain/contract/adopted_outputs.js'
import { idempotencyKeyOf } from '../legs/to_lightning_payment.js'
import { RefundOutcome } from './refund_outcome.js'
import { LightningSendRowState, swapFromLightningSendRow, type LightningSendRecord } from './lightning_send_row.js'
import { lightningSendReasonOf, lightningSendWords } from './lightning_send_reasons.js'
import type { SqlConnection } from './sql_connection.js'

/** Every column a write to `send_swap` can change and a swap is read from, as the table names them. */
interface Written {
  readonly state: string
  readonly updated_at: number
  readonly lockup_txid: string | null
  readonly lockup_vout: number | null
  readonly lockup_value: number | null
  readonly lockup_outpoints: string | null
  readonly pay_attempted_at: number | null
  readonly idempotency_key: string | null
  readonly payment_id: string | null
  readonly payment_backend: string | null
  readonly payment_wallet: string | null
  readonly preimage: string | null
  readonly claim_ark_txid: string | null
  readonly refund_ark_txid: string | null
  readonly refund_outcome: string | null
  readonly failure_reason: string | null
}

const WRITTEN = [
  'state',
  'updated_at',
  'lockup_txid',
  'lockup_vout',
  'lockup_value',
  'lockup_outpoints',
  'pay_attempted_at',
  'idempotency_key',
  'payment_id',
  'payment_backend',
  'payment_wallet',
  'preimage',
  'claim_ark_txid',
  'refund_ark_txid',
  'refund_outcome',
  'failure_reason',
] as const satisfies readonly (keyof Written)[]

type Stored = Written & Readonly<Record<string, Column>>

/** The table has no revision column: the revision is a digest of every written column. */
const revisionOf = (row: Written): number => {
  const columns = JSON.stringify(WRITTEN.map((column) => row[column]))
  return sha256(new TextEncoder().encode(columns))
    .subarray(0, 6)
    .reduce((revision, byte) => revision * 256 + byte, 0)
}

const STATE_OF_LEGS: Partial<Record<string, string>> = {
  [`${LegState.Pending}/${LegState.Pending}`]: LightningSendRowState.Quoted,
  [`${LegState.Locked}/${LegState.Pending}`]: LightningSendRowState.Funded,
  [`${LegState.Locked}/${LegState.Locking}`]: LightningSendRowState.Paying,
  [`${LegState.Locked}/${LegState.Claimed}`]: LightningSendRowState.Claiming,
  [`${LegState.Claiming}/${LegState.Claimed}`]: LightningSendRowState.Claiming,
  [`${LegState.Claimed}/${LegState.Claimed}`]: LightningSendRowState.Claimed,
}

const stateOf = (swap: Swap, held: Written): string => {
  // The table has no state for a loss: it is left to a person, as every exposed failure is.
  if (swap.outcome !== null) {
    return swap.outcome === SwapOutcome.Refused ? LightningSendRowState.Refused : LightningSendRowState.Stuck
  }
  const state = STATE_OF_LEGS[`${swap.from.state}/${swap.to.state}`]
  if (state === undefined) {
    throw new NoRowState('send_swap', swap.id, swap.state)
  }
  if (state !== LightningSendRowState.Paying) {
    return state
  }
  // The table tells a payment the node took (`paid`) from one only started; a swap tells them apart by the id.
  const paymentId = swap.to.fact(FactKind.Funding)
  const isInFlight = held.state === LightningSendRowState.Paying || held.state === LightningSendRowState.Paid
  if (isInFlight && held.payment_id === paymentId) {
    return held.state
  }
  return paymentId === null ? LightningSendRowState.Paying : LightningSendRowState.Paid
}

/** Which node pays right now. Either part is null where it cannot be told. */
export interface PayingNodeNow {
  readonly backend: string | null
  readonly wallet: string | null
}

const startsPaying = (swap: Swap, held: Written): boolean =>
  swap.to.state === LegState.Locking && held.state === LightningSendRowState.Funded

const namesItsPayment = (swap: Swap, held: Written): boolean =>
  swap.to.state === LegState.Locking && (swap.to.fact(FactKind.Funding) ?? held.payment_id) !== held.payment_id

type Adoption = Pick<Written, 'lockup_txid' | 'lockup_vout' | 'lockup_value' | 'lockup_outpoints'>

// Only the pass that adopts the lockup holds every output: a swap read back from the row names the first alone.
const adoptionOf = (swap: Swap, held: Written): Partial<Adoption> | null => {
  const adopted = AdoptedOutputs.parse(swap.from.fact(FactKind.Funding))
  const first = adopted?.outputs[0]
  if (adopted === null || first === undefined) {
    return null
  }
  // A lockup refused before it was adopted leaves only what it holds, for the refund sweep.
  if (swap.outcome === SwapOutcome.Refused && held.state === LightningSendRowState.Quoted) {
    return { lockup_value: adopted.totalSats }
  }
  return {
    lockup_txid: first.txid,
    lockup_vout: first.vout,
    lockup_value: adopted.totalSats,
    lockup_outpoints: JSON.stringify(adopted.outputs.map(({ txid, vout, value }) => ({ txid, vout, value }))),
  }
}

// One-way in the table: once set it is never taken back.
const refundOutcomeOf = (swap: Swap, held: Written): string | null => {
  if (held.refund_outcome !== null || swap.from.state !== LegState.Refunded) {
    return held.refund_outcome
  }
  return swap.from.fact(FactKind.Refund) === null ? RefundOutcome.External : RefundOutcome.Pushed
}

const payAttemptedAt = (swap: Swap, held: Written, at: number): number | null => {
  const isSentJustNow = (swap.to.fact(FactKind.Funding) ?? held.payment_id) !== held.payment_id
  if (isSentJustNow) {
    return at
  }
  return startsPaying(swap, held) ? swap.to.since.toUnixSeconds() : held.pay_attempted_at
}

/**
 * The row after the swap is saved over it. A column the swap has nothing to say about keeps what it holds:
 * a swap restored from a row forgets what its state does not vouch for, and saving must not erase that.
 */
const written = (swap: Swap, held: Written, at: number, node: PayingNodeNow | null): Written => {
  const state = stateOf(swap, held)
  const refundOutcome = refundOutcomeOf(swap, held)
  const { outcomeReason } = swap
  // A reason read from the row is worded again only when the swap moved since: saving must not rewrite history.
  const isReasonFromRow =
    outcomeReason === null
      ? held.failure_reason === null
      : held.failure_reason !== null && outcomeReason.equals(lightningSendReasonOf(held.failure_reason))
  const hasMoved = state !== held.state || refundOutcome !== held.refund_outcome
  const isReasonKept = swap.outcome === null || (isReasonFromRow && !hasMoved)
  const reworded = outcomeReason === null ? '' : lightningSendWords(outcomeReason)

  const next: Written = {
    ...held,
    state,
    ...adoptionOf(swap, held),
    pay_attempted_at: payAttemptedAt(swap, held, at),
    idempotency_key: startsPaying(swap, held) ? idempotencyKeyOf(swap) : held.idempotency_key,
    payment_id: swap.to.fact(FactKind.Funding) ?? held.payment_id,
    payment_backend: node?.backend ?? held.payment_backend,
    payment_wallet: node?.wallet ?? held.payment_wallet,
    preimage: swap.preimage ?? held.preimage,
    claim_ark_txid: swap.from.fact(FactKind.Claim) ?? held.claim_ark_txid,
    refund_ark_txid: swap.from.fact(FactKind.Refund) ?? held.refund_ark_txid,
    refund_outcome: refundOutcome,
    failure_reason: isReasonKept ? held.failure_reason : reworded,
  }
  const isUnchanged = WRITTEN.every((column) => next[column] === held[column])
  const isSentAgain =
    swap.to.state === LegState.Locking && swap.to.lastTriedAt.isAfter(Timestamp.ofUnixSeconds(held.updated_at))
  return isUnchanged && !isSentAgain ? held : { ...next, updated_at: at }
}

const SELECT = 'SELECT * FROM send_swap WHERE id = ?'
const assignments = WRITTEN.map((column) => `${column} = ?`).join(', ')
const stillHeld = WRITTEN.map((column) => `${column} IS ?`).join(' AND ')
const UPDATE = `UPDATE send_swap SET ${assignments} WHERE id = ? AND ${stillHeld}`
const INSERT_EVENT = 'INSERT INTO send_swap_event (swap_id, at, from_state, to_state, detail) VALUES (?, ?, ?, ?, ?)'
const FUNDING_NOTED = 'SELECT 1 AS noted FROM send_swap_event WHERE swap_id = ? AND detail = ?'

const valuesOf = (row: Written): Column[] => WRITTEN.map((column) => row[column])

const restamped = (swap: Swap, row: Written): Swap => Swap.restore(swap.snapshot, revisionOf(row))

/** Swaps of the Lightning send route, kept in the `send_swap` table production already has. */
export class LightningSendRepository implements SwapRepository {
  constructor(
    private readonly sql: SqlConnection,
    private readonly now: () => Timestamp,
    /** The amount an invoice asks for. The table keeps the invoice, not its amount. */
    private readonly invoiceSats: (invoice: string) => number,
    private readonly payingNode: () => Promise<PayingNodeNow>,
  ) {}

  async load(id: SwapId): Promise<Swap> {
    const row = await this.sql.get<Stored>(SELECT, [id])
    if (row === undefined) {
      throw new SwapNotFound(SwapStore.LightningSend, id)
    }
    try {
      return restamped(swapFromLightningSendRow(this.recordOf(row)), row)
    } catch (error) {
      throw new RowUnreadable(SwapStore.LightningSend, id, causeOf(error))
    }
  }

  async save(swap: Swap): Promise<Swap> {
    const held = await this.sql.get<Stored>(SELECT, [swap.id])
    if (held === undefined || revisionOf(held) !== swap.version) {
      throw new SwapChangedSinceLoad(SwapStore.LightningSend, swap.id)
    }
    if (!isOneOf(LightningSendRowState, held.state)) {
      throw new RowStateUnknown('send_swap', swap.id, held.state)
    }
    // A payment is tied to its node in the write that starts it and in the one that names it: a pass that finds
    // another node answering must be able to tell, or it would ask the wrong one whether the payment left.
    const isTiedToItsNode = startsPaying(swap, held) || namesItsPayment(swap, held)
    const at = this.now().toUnixSeconds()
    const next = written(swap, held, at, isTiedToItsNode ? await this.payingNode() : null)
    if (next === held) {
      return swap
    }
    await this.sql.transaction(async () => {
      // The row read above is what the update is conditional on, so a write in between is still a lost race.
      const { changes } = await this.sql.run(UPDATE, [...valuesOf(next), swap.id, ...valuesOf(held)])
      if (changes !== 1) {
        throw new SwapChangedDuringSave(SwapStore.LightningSend, swap.id)
      }
      if (next.lockup_outpoints !== held.lockup_outpoints) {
        await this.noteFundings(swap, held.state, at)
      }
      if (next.state !== held.state) {
        await this.sql.run(INSERT_EVENT, [swap.id, at, held.state, next.state, null])
      }
    })
    return restamped(swap, next)
  }

  // Every funding output gets its own line in the history, once: the state change cannot name an outpoint.
  private async noteFundings(swap: Swap, state: string, at: number): Promise<void> {
    for (const { txid, vout, value } of AdoptedOutputs.parse(swap.from.fact(FactKind.Funding))?.outputs ?? []) {
      const detail = `funding ${txid}:${vout} — ${value.toLocaleString('en-US')} sats`
      const noted = await this.sql.get(FUNDING_NOTED, [swap.id, detail])
      if (noted === undefined) {
        await this.sql.run(INSERT_EVENT, [swap.id, at, state, state, detail])
      }
    }
  }

  private recordOf(row: Stored): LightningSendRecord {
    return {
      id: String(row.id),
      ...stateAndReason(LightningSendRowState, LightningSendRowState.Stuck, row),
      updatedAt: Number(row.updated_at),
      paymentHash: String(row.payment_hash),
      amountSats: Number(row.amount_sats),
      invoiceSats: this.invoiceSats(String(row.invoice)),
      invoiceExpiresAt: Number(row.invoice_expires_at),
      quotedRefundDeadline: numberOrNull(row.quoted_refund_deadline),
      lockupTxid: textOrNull(row.lockup_txid),
      lockupVout: numberOrNull(row.lockup_vout),
      lockupValue: numberOrNull(row.lockup_value),
      payAttemptedAt: numberOrNull(row.pay_attempted_at),
      paymentId: textOrNull(row.payment_id),
      preimage: textOrNull(row.preimage),
      claimArkTxid: textOrNull(row.claim_ark_txid),
      refundArkTxid: textOrNull(row.refund_ark_txid),
      refundOutcome: textOrNull(row.refund_outcome),
      rfqId: textOrNull(row.rfq_id),
      contractVersion: textOrNull(row.contract_version),
    }
  }
}
