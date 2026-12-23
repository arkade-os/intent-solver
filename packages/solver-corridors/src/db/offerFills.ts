/**
 * Durable state for an Arkade offer FILL — the atomic class, `arkade:X->arkade:Y`.
 *
 * Deliberately much smaller than its four siblings, and the reason is
 * structural rather than a shortcut. In every other corridor this service goes
 * first: it funds its own lockup, or holds an htlc, and most of those stores is
 * machinery for capital that is committed and not yet made whole — a refund
 * locktime, a deadline sweep, an EXPOSED set, a stuck-capital accounting.
 *
 * None of that exists here. `docs/rfq-protocol.md` § 7.2:
 *
 *   Neither program carries a timelock. An unfilled deposit keeps its place at
 *   the swap address instead of expiring: no deadline to miss and no `expired`
 *   state to unwind.
 *
 * The client funds an offer covenant; the covenant enforces that ANY spend of
 * it pays `wantAmount` to the client. So this service takes the deposit only by
 * delivering, in the same transaction. There is no window in which it has paid
 * and not been paid, which is why there is no refund column, no locktime, and
 * no EXPOSED set. Copying the nearest sibling would import all of it and then
 * need it explained away.
 *
 * Lifecycle, forward-only:
 *
 * - `fillable`  we decided to fill and recorded the intent; NOTHING submitted
 * - `filling`   an attempt holds the row; `fill_phase` says how far it got (@see
 *               FillPhase). Walked back only where nothing was sent: @see
 *               revertUnsubmitted above the submission, @see
 *               revertRejectedSubmit on one arkd refused
 * - `filled`    the spend confirmed and `classifySpend` read it as a fill
 * - `lost`      the offer output was spent by someone else, or cancelled by its
 *               funder — either way it is gone and this service committed
 *               nothing (see the note on why these are one state). @see
 *               loseRejectedSubmit for the same fact learned at submit
 * - `refused`   a client asked and this service declined
 * - `stuck`     `fulfill` failed, or the spend classified as `indeterminate`;
 *               needs a human
 */

import { betterSqliteDriver, type SqlDriver } from './driver.js'
import { addColumns, assertColumns, text, type FillPhase } from './baseSwapStore.js'
import * as sql from './offerFills.sql.js'
import { pageQuery, takePage, type PageOptions, type PageRawFields } from '@arkade-os/solver-core/core/page.js'
import { nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { announceTransition, type TransitionHook } from '@arkade-os/solver-core/core/businessEvent.js'
import {
  OFFER_CONTRACT_V1,
  OFFER_CONTRACT_V2,
  type OfferContractVersion,
} from '@arkade-os/solver-core/core/offerContract.js'

// List first, union derived: `LEGAL_EDGES` stops compiling if the two separate.
export const OFFER_FILL_STATES = ['fillable', 'filling', 'filled', 'lost', 'refused', 'stuck'] as const

export type OfferFillState = (typeof OFFER_FILL_STATES)[number]

export const NON_TERMINAL: readonly OfferFillState[] = ['fillable', 'filling']

/** `stuck` under this prefix is a PROVEN no-fill, not an unknown outcome: the conflict spent the inputs. */
export const CANCELLED_BY_CONFLICT = 'direct fill cancelled by confirmed conflict '

export const RETRIES_EXHAUSTED = ' retries exhausted'

const LEGAL_EDGES: Record<OfferFillState, readonly OfferFillState[]> = {
  // `lost` from `fillable` too: an offer can be filled by another solver or
  // cancelled by its funder between the decision and the submission.
  fillable: ['filling', 'refused', 'lost'],
  // Never `fillable`: a `filling` row may have spent, and an edge cannot see the one
  // phase that provably did not — `revertUnsubmitted`, off the graph for its own reason.
  filling: ['filled', 'lost', 'stuck'],
  filled: [],
  lost: [],
  refused: [],
  stuck: [],
}

/**
 * Columns a transition may set. The offer's own identity — its outpoint, script
 * and the amounts the covenant binds — is fixed at insert and never moves: the
 * covenant is derived from those values, so a row that could edit them could
 * describe a contract that was never funded.
 */
const TRANSITION_COLUMNS = new Set(['fill_txid', 'failure_reason', 'fill_phase'])

export interface OfferFillRow {
  id: string
  state: OfferFillState
  /** How far the attempt holding a `filling` row got. @see FillPhase */
  fillPhase: FillPhase | null
  createdAt: number
  updatedAt: number
  /** The funded offer output this row is about: `txid:vout`, the natural key. */
  offerTxid: string
  offerVout: number
  /** The offer covenant's script, hex. What a spend must come from. */
  offerPkScript: string
  /** Null only on rows written before contract versioning. */
  contractVersion: OfferContractVersion | null
  /** What the covenant obliges a filler to pay, and to whom. */
  wantAssetId: string | null
  wantAmount: bigint
  /** What the offer holds, and this service receives by filling it. */
  offerAssetId: string | null
  offerAmount: bigint
  /** Set once `fulfill` is submitted. */
  fillTxid: string | null
  failureReason: string | null
  /** Correlates with an `rfq_status_request`, when the fill came from one. */
  rfqId: string | null
}

/** What a caller must know to record the intent to fill. */
export interface OfferFillRecord {
  id: string
  offerTxid: string
  offerVout: number
  offerPkScript: string
  contractVersion: OfferContractVersion
  wantAssetId: string | null
  wantAmount: bigint
  offerAssetId: string | null
  offerAmount: bigint
  rfqId?: string | null
}

type Raw = Record<string, string | number | null>

/**
 * Identifiers are strings, but a database created by an intermediate build of
 * this branch can hold the old numeric discriminator. Read those forward so an
 * operator's local state survives the change; new rows are always written as
 * the string identifier.
 */
const contractVersionFrom = (raw: string | number | null | undefined): OfferContractVersion | null => {
  if (raw === null || raw === undefined) return null
  if (raw === 1) return OFFER_CONTRACT_V1
  if (raw === 2) return OFFER_CONTRACT_V2
  return String(raw)
}

// Amounts are TEXT, not INTEGER. An asset amount is a bigint in atomic units
// (`docs/rfq-protocol.md` § 2.1) and SQLite's INTEGER is a signed 64-bit, so a
// value the protocol admits can be one a column silently mangles. Stored as the
// canonical decimal string and parsed back, which is also what the wire does.
const toRow = (raw: Raw): OfferFillRow => ({
  id: String(raw.id),
  state: String(raw.state) as OfferFillState,
  fillPhase: text(raw.fill_phase) as FillPhase | null,
  createdAt: Number(raw.created_at),
  updatedAt: Number(raw.updated_at),
  offerTxid: String(raw.offer_txid),
  offerVout: Number(raw.offer_vout),
  offerPkScript: String(raw.offer_pk_script),
  contractVersion: contractVersionFrom(raw.contract_version),
  wantAssetId: raw.want_asset_id === null ? null : String(raw.want_asset_id),
  wantAmount: BigInt(String(raw.want_amount)),
  offerAssetId: raw.offer_asset_id === null ? null : String(raw.offer_asset_id),
  offerAmount: BigInt(String(raw.offer_amount)),
  fillTxid: raw.fill_txid === null ? null : String(raw.fill_txid),
  failureReason: raw.failure_reason === null ? null : String(raw.failure_reason),
  rfqId: raw.rfq_id === null ? null : String(raw.rfq_id),
})

export interface DirectFillParentProof {
  id: string
  depositTxid: string
  depositVout: number
  offerPkScript: string
}

/** What became of a latch the journal proved was never used. `blocked` keeps the proof: the
 * walk-back is still owed, so the attempt stays unacknowledged for a later pass. */
export type DirectFillRevert = 'reverted' | 'unneeded' | 'blocked'

export class OfferFillStore {
  private constructor(
    readonly driver: SqlDriver,
    private readonly now: () => number,
  ) {}

  static async open(driver: SqlDriver | string, now: () => number = nowSeconds): Promise<OfferFillStore> {
    const store = new OfferFillStore(typeof driver === 'string' ? betterSqliteDriver(driver) : driver, now)
    await store.driver.exec(sql.SCHEMA)
    await store.migrate()
    return store
  }

  /** @see AssetRfqSwapStore.tableExists — a read-only caller's licence, since {@link open} adds DDL. */
  static async tableExists(driver: SqlDriver): Promise<boolean> {
    return (await driver.all<{ name: string }>(sql.tableInfo)).length > 0
  }

  /** Additive: `CREATE TABLE IF NOT EXISTS` never alters an existing table. No backfill. */
  private async migrate(): Promise<void> {
    await addColumns(this.driver, 'offer_fill', sql.ADDED_COLUMNS)
  }

  /**
   * Record the intent to fill, BEFORE `fulfill` is submitted.
   *
   * Order is the point, and it is the same discipline the send orchestrator
   * states for its own refund push: intent before the irreversible side effect.
   * A crash between this insert and the submission leaves a `fillable` row a
   * later tick can resolve against the chain; the reverse order leaves a spend
   * nothing knows about.
   *
   * Throws on a duplicate live outpoint rather than returning — two workers
   * racing the same offer is exactly what the unique index is for, and the
   * loser must not proceed to submit.
   */
  async insertIntent(record: OfferFillRecord): Promise<OfferFillRow> {
    const at = this.now()
    await this.driver.run(sql.insertIntent, [
      record.id,
      at,
      at,
      record.offerTxid,
      record.offerVout,
      record.offerPkScript,
      record.contractVersion,
      record.wantAssetId,
      record.wantAmount.toString(),
      record.offerAssetId,
      record.offerAmount.toString(),
      record.rfqId ?? null,
    ])
    await this.recordEvent(record.id, null, 'fillable', null)
    const row = await this.findById(record.id)
    if (!row) throw new Error(`offer fill ${record.id} vanished immediately after insert`)
    return row
  }

  async close(): Promise<void> {
    await this.driver.close()
  }

  async findById(id: string): Promise<OfferFillRow | undefined> {
    const raw = await this.driver.get<Raw>(sql.byId, [id])
    return raw ? toRow(raw) : undefined
  }

  /** The live row for an outpoint, if this service is already acting on it. */
  async findLiveByOutpoint(txid: string, vout: number): Promise<OfferFillRow | undefined> {
    const raw = await this.driver.get<Raw>(sql.liveByOutpoint, [txid, vout])
    return raw ? toRow(raw) : undefined
  }

  /**
   * The most recent row for an RFQ id.
   *
   * `rfq_id` is NOT unique, and the ordering is what makes this correct rather
   * than a tidy-up. The partial index in the schema deliberately admits a re-attempt at
   * an outpoint whose earlier row went `lost`, and a re-attempt carries the same
   * RFQ id — so a dead row and a live one legitimately share it. Without an
   * order SQLite returns whichever it likes, and a caller asking "is this RFQ
   * still being worked?" gets the corpse and answers no.
   *
   * Same shape and same reason as `onchainSwaps.ts`'s `findByRfqId`, plus the
   * `rowid` tie-break that store omits. `created_at` is a second-resolution
   * clock, so two rows can share it and `ORDER BY created_at DESC` alone leaves
   * them an unordered pair — the same nondeterminism this ordering exists to
   * remove, in a narrower window. `page.ts` already draws that conclusion for
   * the cursor ("the tie-break on rowid is what makes the cursor total") and
   * orders by `created_at DESC, rowid DESC`; this is that, not a new idea.
   */
  async findByRfqId(rfqId: string): Promise<OfferFillRow | undefined> {
    const raw = await this.driver.get<Raw>(sql.byRfqId, [rfqId])
    return raw ? toRow(raw) : undefined
  }

  /** Rows a tick must still resolve. */
  async listNonTerminal(): Promise<OfferFillRow[]> {
    const placeholders = NON_TERMINAL.map(() => '?').join(', ')
    const raws = await this.driver.all<Raw>(sql.nonTerminal(placeholders), [...NON_TERMINAL])
    return raws.map(toRow)
  }

  async page(options: PageOptions = {}): Promise<{ rows: OfferFillRow[]; nextCursor: string | null }> {
    const paged = pageQuery('offer_fill', options)
    const raw = await this.driver.all<Raw & PageRawFields>(paged.sql, paged.params)
    const { page, nextCursor } = takePage(raw, paged.limit)
    return { rows: page.map(toRow), nextCursor }
  }

  /**
   * Compare-and-swap on `state`, so two ticks racing one row cannot both win.
   * Returns whether this caller was the one that moved it.
   */
  async transition(
    id: string,
    from: OfferFillState,
    to: OfferFillState,
    fields: Partial<Record<string, unknown>> = {},
  ): Promise<boolean> {
    if (!LEGAL_EDGES[from].includes(to)) {
      throw new Error(`illegal transition ${from} -> ${to}: not an edge of the offer fill lifecycle`)
    }
    const columns = Object.keys(fields)
    assertColumns(columns, TRANSITION_COLUMNS, 'transition()')
    const assignments = ['state = ?', 'updated_at = ?', ...columns.map((c) => `${c} = ?`)].join(', ')
    const result = await this.driver.run(sql.transition(assignments), [
      to,
      this.now(),
      ...columns.map((c) => fields[c]),
      id,
      from,
    ])
    if (result.changes === 1) {
      await this.recordEvent(id, from, to, null)
      announceTransition(this.onTransition, id, from, to)
    }
    return result.changes === 1
  }

  /**
   * The ONE edge back out of `filling`, and sound only for its one caller: a fill
   * refused with `OfferNotSubmittedError`, raised above the call that submits.
   * Compare-and-swap on the state AND the phase: the state alone would re-offer a fill
   * a crashed attempt had latched, and the phase is CLEARED so a claim written
   * without one cannot inherit it. Deliberately
   * absent from `LEGAL_EDGES`, so the generic `filling -> fillable` keeps throwing —
   * an edge cannot say "only when nothing was sent", so this is reached by name.
   */
  async revertUnsubmitted(id: string): Promise<boolean> {
    return this.revertFilling(id, 'selecting')
  }

  /** The SECOND off-graph edge out, for a fill arkd rejected over one of OUR
   * coins. Gated on `submitting`: the latch has flipped. @see OfferSubmitRejectedError */
  async revertRejectedSubmit(id: string): Promise<boolean> {
    return this.revertFilling(id, 'submitting')
  }

  private async revertFilling(id: string, phase: FillPhase): Promise<boolean> {
    if (!(await this.writeRevertFilling(id, phase))) return false
    announceTransition(this.onTransition, id, 'filling', 'fillable')
    return true
  }

  /** The write alone, for the caller that is already in a transaction and announces after it commits. */
  private async writeRevertFilling(id: string, phase: FillPhase): Promise<boolean> {
    const result = await this.driver.run(sql.revertFilling, [this.now(), id, phase])
    if (result.changes !== 1) return false
    await this.recordEvent(id, 'filling', 'fillable', null)
    return true
  }

  /** The deposit was spent elsewhere — exactly what `lost` already means here.
   * A legal edge, so only the phase guard is extra. @see OfferSubmitRejectedError */
  async loseRejectedSubmit(id: string, reason: string): Promise<boolean> {
    // EITHER phase: the proof is the named spender, not the phase, and both callers read it
    // before anything is sent — the liveness guard at `selecting`, arkd's refusal at `submitting`.
    const result = await this.driver.run(sql.loseRejectedSubmit, [reason, this.now(), id])
    if (result.changes === 1) {
      await this.recordEvent(id, 'filling', 'lost', null)
      announceTransition(this.onTransition, id, 'filling', 'lost')
    }
    return result.changes === 1
  }

  /**
   * THE LATCH, won immediately before the call that submits: from here on no
   * recovery may walk this row back, and one attempt per claim wins it. NOT a
   * transition — the row does not move, so no event row and nothing announced.
   */
  async markSubmitting(id: string): Promise<boolean> {
    const result = await this.driver.run(sql.markSubmitting, [this.now(), id])
    return result.changes === 1
  }

  /** The one exception to {@link markSubmitting}'s rule, on the journal's durable proof that the
   * latched attempt reached nothing remote. Scoped to its own outpoint and script. */
  async revertDirectFill(proof: DirectFillParentProof): Promise<DirectFillRevert> {
    let from: OfferFillState | undefined
    // One transaction, as the outcome resolver below: the successor lookup decides the repair, and
    // the move and its event go together. On D1, where `transaction` is a pass-through, best effort.
    const outcome = await this.driver.transaction(async (): Promise<DirectFillRevert> => {
      const row = await this.findById(proof.id)
      if (
        !row ||
        row.offerTxid !== proof.depositTxid ||
        row.offerVout !== proof.depositVout ||
        row.offerPkScript !== proof.offerPkScript
      )
        return 'unneeded'
      if (await this.writeRevertFilling(proof.id, 'submitting')) {
        from = 'filling'
        return 'reverted'
      }
      if (row.state === 'filling' && row.fillPhase === 'submitting') return 'blocked'
      if (row.state !== 'stuck' || row.fillTxid !== null) return 'unneeded'
      if (row.failureReason?.endsWith(RETRIES_EXHAUSTED)) return 'unneeded'
      // Parked for an outcome this proof says never existed; a successor holding the deposit keeps it.
      if (await this.findLiveByOutpoint(row.offerTxid, row.offerVout)) return 'unneeded'
      if (!(await this.repairStuckDirectFill(proof))) return 'blocked'
      from = 'stuck'
      return 'reverted'
    })
    if (from) announceTransition(this.onTransition, proof.id, from, 'fillable')
    return outcome
  }

  /** The scoped `stuck` edge out: the restart park undone, never a fill outcome. */
  private async repairStuckDirectFill(proof: DirectFillParentProof): Promise<boolean> {
    const result = await this.driver.run(sql.repairStuckDirectFill, [
      this.now(),
      proof.id,
      proof.depositTxid,
      proof.depositVout,
      proof.offerPkScript,
    ])
    if (result.changes !== 1) return false
    await this.recordEvent(proof.id, 'stuck', 'fillable', null)
    return true
  }

  async recoverDirectFill(proof: DirectFillParentProof, fillTxid: string): Promise<boolean> {
    return this.resolveDirectFill(proof, fillTxid, false)
  }

  async cancelDirectFill(proof: DirectFillParentProof, conflictTxid: string): Promise<boolean> {
    return this.resolveDirectFill(proof, conflictTxid, true)
  }

  private async resolveDirectFill(proof: DirectFillParentProof, txid: string, cancelled: boolean): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(txid)) return false
    const moved = await this.driver.transaction(async () => {
      const row = await this.findById(proof.id)
      if (
        !row ||
        row.offerTxid !== proof.depositTxid ||
        row.offerVout !== proof.depositVout ||
        row.offerPkScript !== proof.offerPkScript
      )
        return false
      const reason = `${CANCELLED_BY_CONFLICT}${txid}`
      const recovered = `direct fill recovered as ${txid}`
      if (cancelled && row.state === 'stuck' && row.fillTxid === null && row.failureReason === reason) return true
      if (!cancelled && row.fillTxid === txid && (row.state === 'filled' || row.failureReason?.startsWith(recovered)))
        return true
      if (row.state !== 'filling' && row.state !== 'stuck') return false
      if (row.failureReason?.startsWith(CANCELLED_BY_CONFLICT)) return false
      if (row.fillTxid !== null && (cancelled || row.fillTxid !== txid)) return false
      // A stuck row gave up its outpoint and a later row may hold it now: record the fill, never displace that row.
      const holder =
        cancelled || row.state !== 'stuck' ? undefined : await this.findLiveByOutpoint(row.offerTxid, row.offerVout)
      const next: OfferFillState = cancelled || holder ? 'stuck' : 'filled'
      const result = await this.driver.run(sql.resolveDirectFill, [
        next,
        this.now(),
        cancelled ? null : txid,
        cancelled ? reason : holder ? `${recovered} after ${holder.id} took its outpoint` : null,
        proof.id,
        row.state,
        proof.depositTxid,
        proof.depositVout,
        proof.offerPkScript,
        row.fillTxid,
        row.failureReason,
      ])
      if (result.changes !== 1) return false
      await this.recordEvent(proof.id, row.state, next, cancelled ? reason : txid)
      return { from: row.state, to: next, delivered: !cancelled }
    })
    if (typeof moved === 'boolean') return moved
    if (moved.from !== moved.to) announceTransition(this.onTransition, proof.id, moved.from, moved.to)
    // A delivery this row cannot show: a later row holds its outpoint, and only the reporter reads it.
    else if (moved.delivered) announceTransition(this.onTransition, proof.id, moved.from, 'filled')
    return true
  }

  /** @see BaseSwapStore.onTransition — this store carries its own `transition`. */
  onTransition?: TransitionHook

  /**
   * Terminal failure with a reason a human will read.
   *
   * `refused` when nothing was submitted and `stuck` when something was, which
   * is the distinction an operator acts on: a refused row spent nothing and
   * needs nobody.
   *
   * The guard is for the error message, not for safety — `LEGAL_EDGES` already
   * refuses every terminal `from`, but it says "illegal transition filled ->
   * stuck", which sends a reader looking at the lifecycle graph rather than at
   * the call that asked a finished row to fail.
   */
  async fail(id: string, from: OfferFillState, reason: string): Promise<boolean> {
    if (!NON_TERMINAL.includes(from)) {
      throw new Error(`fail() cannot act on ${from}: it is terminal, so there is nothing left to fail`)
    }
    const to: OfferFillState = from === 'fillable' ? 'refused' : 'stuck'
    return this.transition(id, from, to, { failure_reason: reason })
  }

  private async recordEvent(
    id: string,
    from: OfferFillState | null,
    to: OfferFillState,
    detail: string | null,
  ): Promise<void> {
    await this.driver.run(sql.recordEvent, [id, this.now(), from, to, detail])
  }
}
