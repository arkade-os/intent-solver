import { sha256 } from '@noble/hashes/sha2.js'
import { RuleViolated, StaleSwap, SwapNotFound } from '../../domain/shared/error.js'
import type { SwapId } from '../../domain/shared/ids.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { FactKind, LegState } from '../../domain/swap/leg.js'
import { FillRefusal, HaltReason } from '../../domain/swap/next_step.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import type { SwapRepository } from '../../ports/swap_repository.js'
import { AdoptedOutputs } from '../../domain/contract/adopted_outputs.js'
import { PaymentUnusable, idempotencyKeyOf } from '../legs/to_lightning.js'
import { RefundOutcome } from './refund_outcome.js'
import { SendRowState, swapFromSendRow, type SendSwapRecord } from './send_swap_row.js'
import { REFUSED_TO_PAY } from './send_swap_step.js'
import type { SqlConnection } from './sql_connection.js'

type Column = string | number | null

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

/** The words clients and logs already see. A reason already in them comes back as it is. */
const SendFailure = {
  LockupTaken: 'lockup already assigned to another swap',
  ClaimingNoPreimage: 'claiming state with no preimage',
  ClaimFailing: 'claim failing past the refund deadline',
  NotSubmitted: 'refused before Lightning submission',
  ClientRefunded: `${PaymentUnusable.Failed}; client refunded`,
  RefundDidNotLand: 'the refund did not land',
} as const

const failureReasonOf = (reason: string): string => {
  if (reason === FillRefusal.DepositTakenElsewhere) {
    return SendFailure.LockupTaken
  }
  if (reason === FillRefusal.NotSent) {
    return SendFailure.NotSubmitted
  }
  if (reason === HaltReason.ClaimedWithoutPreimage) {
    return SendFailure.ClaimingNoPreimage
  }
  if (reason === PaymentUnusable.Failed) {
    return SendFailure.ClientRefunded
  }
  if (reason.endsWith(HaltReason.DepositNotReturned)) {
    return `${reason.slice(0, -HaltReason.DepositNotReturned.length)}${SendFailure.RefundDidNotLand}`
  }
  if (reason.startsWith(HaltReason.SettleFailedRefundOpen)) {
    return `${SendFailure.ClaimFailing}${reason.slice(HaltReason.SettleFailedRefundOpen.length)}`
  }
  const refusal = REFUSED_TO_PAY[reason as FillRefusal]
  return refusal === undefined ? reason : `refused to pay: ${refusal}`
}

const numberOrNull = (value: Column | undefined): number | null =>
  value === null || value === undefined ? null : Number(value)
const textOrNull = (value: Column | undefined): string | null =>
  value === null || value === undefined ? null : String(value)

/** The table has no revision column: the revision is a digest of every written column. */
const revisionOf = (row: Written): number => {
  const columns = JSON.stringify(WRITTEN.map((column) => row[column]))
  return sha256(new TextEncoder().encode(columns))
    .subarray(0, 6)
    .reduce((revision, byte) => revision * 256 + byte, 0)
}

const STATE_OF_LEGS: Partial<Record<string, string>> = {
  [`${LegState.Pending}/${LegState.Pending}`]: SendRowState.Quoted,
  [`${LegState.Locked}/${LegState.Pending}`]: SendRowState.Funded,
  [`${LegState.Locked}/${LegState.Locking}`]: SendRowState.Paying,
  [`${LegState.Locked}/${LegState.Claimed}`]: SendRowState.Claiming,
  [`${LegState.Claiming}/${LegState.Claimed}`]: SendRowState.Claiming,
  [`${LegState.Claimed}/${LegState.Claimed}`]: SendRowState.Claimed,
}

const stateOf = (swap: Swap, held: Written): string => {
  // The table has no state for a loss: it is left to a person, as every exposed failure is.
  if (swap.outcome !== null) {
    return swap.outcome === SwapOutcome.Refused ? SendRowState.Refused : SendRowState.Stuck
  }
  const state = STATE_OF_LEGS[`${swap.from.state}/${swap.to.state}`]
  if (state === undefined) {
    throw new RuleViolated(`send_swap has no state for swap ${swap.id}: ${swap.state}`)
  }
  if (state !== SendRowState.Paying) {
    return state
  }
  // The table tells a payment the node took (`paid`) from one only started; a swap tells them apart by the id.
  const paymentId = swap.to.fact(FactKind.Funding)
  const isInFlight = held.state === SendRowState.Paying || held.state === SendRowState.Paid
  if (isInFlight && held.payment_id === paymentId) {
    return held.state
  }
  return paymentId === null ? SendRowState.Paying : SendRowState.Paid
}

/** Which node pays right now. Either part is null where it cannot be told. */
export interface PayingNodeNow {
  readonly backend: string | null
  readonly wallet: string | null
}

const startsPaying = (swap: Swap, held: Written): boolean =>
  swap.to.state === LegState.Locking && held.state === SendRowState.Funded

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
  // As today: a lockup refused before it was adopted leaves only what it holds, for the refund sweep.
  if (swap.outcome === SwapOutcome.Refused && held.state === SendRowState.Quoted) {
    return { lockup_value: adopted.totalSats }
  }
  return {
    lockup_txid: first.txid,
    lockup_vout: first.vout,
    lockup_value: adopted.totalSats,
    // As today: this table keeps no batch expiry.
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
  // A reason read from the row is worded again only when the swap moved since: saving must not rewrite history.
  const isReasonFromRow = swap.outcomeReason === held.failure_reason
  const hasMoved = state !== held.state || refundOutcome !== held.refund_outcome
  const isReasonKept = swap.outcome === null || (isReasonFromRow && !hasMoved)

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
    failure_reason: isReasonKept ? held.failure_reason : failureReasonOf(swap.outcomeReason ?? ''),
  }
  const isUnchanged = WRITTEN.every((column) => next[column] === held[column])
  return isUnchanged ? held : { ...next, updated_at: at }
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
export class SendSwapRepository implements SwapRepository {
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
      throw new SwapNotFound(`no send swap ${id}`)
    }
    return restamped(swapFromSendRow(this.recordOf(row)), row)
  }

  async save(swap: Swap): Promise<Swap> {
    const held = await this.sql.get<Stored>(SELECT, [swap.id])
    if (held === undefined || revisionOf(held) !== swap.version) {
      throw new StaleSwap(`send swap ${swap.id} was changed since it was loaded`)
    }
    // A payment is tied to its node in the write that starts it and in the one that names it: a pass that finds
    // another node answering must be able to tell, or it would ask the wrong one whether the payment left.
    const isTiedToItsNode = startsPaying(swap, held) || namesItsPayment(swap, held)
    const at = this.now().toUnixSeconds()
    const next = written(swap, held, at, isTiedToItsNode ? await this.payingNode() : null)
    if (next === held) {
      return swap
    }
    // The row read above is what the update is conditional on, so a write in between is still a lost race.
    const { changes } = await this.sql.run(UPDATE, [...valuesOf(next), swap.id, ...valuesOf(held)])
    if (changes !== 1) {
      throw new StaleSwap(`send swap ${swap.id} was changed while it was saved`)
    }
    if (next.lockup_outpoints !== held.lockup_outpoints) {
      await this.noteFundings(swap, held.state, at)
    }
    if (next.state !== held.state) {
      await this.sql.run(INSERT_EVENT, [swap.id, at, held.state, next.state, null])
    }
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

  private recordOf(row: Stored): SendSwapRecord {
    return {
      id: String(row.id),
      state: row.state as SendSwapRecord['state'],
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
      failureReason: textOrNull(row.failure_reason),
      rfqId: textOrNull(row.rfq_id),
      contractVersion: textOrNull(row.contract_version),
    }
  }
}
