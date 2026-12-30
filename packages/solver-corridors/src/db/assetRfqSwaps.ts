/**
 * Durable state for an `arkade:<X>->arkade:<Y>` NEGOTIATION — the atomic class
 * reached over RFQ (`docs/rfq-protocol.md` § 7.2).
 *
 * Distinct from `db/offerFills.ts`, which is the same settlement reached the
 * other way, and the difference is exactly one of ORDER. That store's natural
 * key is the funded outpoint, because on the packet path an offer is only ever
 * discovered after it exists on chain. Here the negotiation comes FIRST: a row
 * is written when terms are quoted, before anything is funded and possibly
 * before anything ever is. A store keyed on an outpoint cannot hold that row.
 *
 * WHAT THE ROW IS FOR, and it is not bookkeeping. The quote commits this solver
 * to a price for `valid_until`, and the client accepts by funding an offer
 * covenant that BOTH SIDES DERIVE from those terms. So the row is the only
 * record of which address this solver promised to watch and at what price — and
 * `offer_pk_script` is what a deposit is later recognised by. Lose the row and
 * a client's funded offer is one this solver has no reason to fill.
 *
 * Lifecycle, forward-only:
 *
 * - `quoted`   terms issued; awaiting the client's deposit until `valid_until`
 * - `funded`   a deposit matching the quoted terms is at the offer's script;
 *              NOTHING submitted, and no solver capital is committed yet
 * - `filling`  an attempt holds the row — the one EXPOSED state — and
 *              `fill_phase` says how far it got (@see FillPhase). Walked back
 *              only where nothing was sent: @see revertUnsubmitted above the
 *              submission, @see revertRejectedSubmit on a refused one
 * - `filled`   the fill landed; the client is paid and the deposit is ours
 * - `refused`  declined, the quote lapsed unfunded, the deposit was spent
 *              elsewhere before a fill arkd then refused, a direct fill was beaten
 *              by its own conflict, or a carrier fill was proven never submitted
 *              or cancelled; no exposure either way
 * - `stuck`    `fulfill` failed or its outcome is unknown; needs a human
 *
 * THERE IS NO `refunded` STATE, and its absence is the point. § 7.2's refund is
 * `cancel`, "a 2-of-2 of the funder and the Arkade Service" — no solver
 * signature is involved, so reclaiming an unfilled deposit is something the
 * CLIENT does and this solver cannot do on its behalf. A lapsed quote therefore
 * ends `refused` here while the deposit, if any, remains the client's to
 * withdraw. Recording it as `refunded` would claim an action this solver never
 * took and cannot take.
 */

import type { DirectFillParentProof, DirectFillRevert } from './offerFills.js'
import {
  carrierTermsFromJson,
  carrierTermsToJson,
  TaxiAttemptPhaseError,
  decodeTaxiAttempt,
  decodeTaxiAttemptOrNull,
  detachTaxiJsonObject,
  encodeTaxiAttempt,
  type TaxiAttempt,
  type TaxiCarrierTerms,
  type TaxiJsonObject,
} from '@arkade-taxi/client/fills/storage'
import { betterSqliteDriver, type SqlDriver } from './driver.js'
import {
  BaseSwapStore,
  addColumns,
  numberOrNull,
  text,
  type FillPhase,
  type RawRow,
  type StoreShape,
} from './baseSwapStore.js'
import * as sql from './assetRfqSwaps.sql.js'
import { pageQuery, takePage, type PageOptions, type PageRawFields } from '@arkade-os/solver-core/core/page.js'
import { RFQ_ASSET_SWAP_DIRECTED } from '@arkade-os/solver-core/core/rfqContract.js'
import { nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { announceTransition } from '@arkade-os/solver-core/core/businessEvent.js'
import { AssetRfqMachine, type AssetRfqSwapState } from '../machines/assetRfq.js'
import { clampLedgerLimit, type LedgerWindow } from '@arkade-os/solver-core/analytics/economics.js'

export type { AssetRfqSwapState }
export { carrierTermsFromJson, carrierTermsToJson, type TaxiCarrierTerms as AssetRfqCarrierTerms }

export const NON_TERMINAL: readonly AssetRfqSwapState[] = AssetRfqMachine.live
export const EXPOSED: readonly AssetRfqSwapState[] = AssetRfqMachine.exposed

/** `stuck` under this prefix is a DECISION, not an unknown outcome. @see AssetRfqSwapStore.failByOperator */
export const OPERATOR_PARK = 'operator park: '

export const parkedCarrier = (row: AssetRfqSwapRow): boolean =>
  row.state === 'stuck' &&
  row.fillTxid === null &&
  row.carrierTerms?.mode === 'recycle_receiver' &&
  row.failureReason?.startsWith(OPERATOR_PARK) === true

const withoutOperatorPark = (reason: string): string => {
  let bare = reason
  while (bare.startsWith(OPERATOR_PARK)) bare = bare.slice(OPERATOR_PARK.length)
  return bare
}

const LEGACY_DIRECTED_QUOTE = sql.legacyDirectedQuote(RFQ_ASSET_SWAP_DIRECTED)

/**
 * Columns a transition may set.
 *
 * The negotiated terms are fixed at insert and can never move: the offer
 * covenant is DERIVED from `to_amount`, `maker_pk_script` and `maker_public_key`,
 * so a row that could edit any of them could describe a contract that was never
 * funded — and `offer_pk_script` is what a deposit is recognised by.
 */
const TRANSITION_COLUMNS = new Set(['deposit_txid', 'deposit_vout', 'fill_txid', 'failure_reason', 'fill_phase'])

export interface AssetRfqSwapRow {
  id: string
  state: AssetRfqSwapState
  fillPhase: FillPhase | null
  createdAt: number
  updatedAt: number
  /** The client-chosen correlation key for the whole negotiation (§ 4.5). */
  rfqId: string
  pair: string
  /** What the client deposits. `null` is BTC, matching the offer packet. */
  fromAssetId: string | null
  fromAmount: bigint
  fromDecimals: number | null
  fromFlatFee: bigint | null
  /** What the covenant obliges any spend to deliver. */
  toAssetId: string | null
  toAmount: bigint
  toDecimals: number | null
  toSpread: bigint | null
  /** The client's own two covenant parameters, from its request. */
  makerPkScript: string
  makerPublicKey: string
  /** This solver's derivation of the offer covenant — what a deposit is recognised by. */
  offerPkScript: string
  offerAddress: string
  solverPubkey: string
  validUntil: number
  /** The funding outpoint, once one is observed at `offer_pk_script`. */
  depositTxid: string | null
  depositVout: number | null
  fillTxid: string | null
  failureReason: string | null
  /**
   * THIS QUOTE'S OWN PRICE at the moment it was issued — quote-asset per
   * base-asset, `mantissa / 10 ** scale`, never a float. TEXT because it is a
   * bigint, for the reason the amount columns beside it are TEXT.
   *
   * Deliberately NOT the feed price it was derived from. Storing that and
   * comparing the two is a tautology: `resolveAssetQuote` computes the payout
   * from the feed, so the difference is always the configured spread.
   */
  quoteImpliedMantissa: bigint | null
  quoteImpliedScale: number | null
  /**
   * Whether the CLIENT gave the base asset. The one bit that makes the mark
   * directional: paying less quote per base is good when the solver buys base
   * and bad when it sells, so without it one subtraction means opposite things
   * on the two legs of one market.
   */
  quoteGivesBase: boolean | null
  /**
   * WHAT THE MARKET SAID WHEN THE FILL LANDED — the other half of the mark.
   *
   * Null on every row quoted before this shipped, on a fill whose feed read
   * failed, and on every row that never filled. Unmeasured, never zero.
   */
  fillPriceMantissa: bigint | null
  fillPriceScale: number | null
  carrierTerms: TaxiCarrierTerms | null
  /** The contract version negotiated for this quote; null is the baseline, asset-swap-v2. */
  contractVersion: string | null
  /** The offer's co-signer key, x-only. Null on rows quoted before it was stored: the deployment's own. */
  emulatorPubkey: string | null
}

export interface AssetRfqQuoteRecord {
  id: string
  rfqId: string
  pair: string
  fromAssetId: string | null
  fromAmount: bigint
  fromDecimals?: number
  fromFlatFee?: bigint
  toAssetId: string | null
  toAmount: bigint
  toDecimals?: number
  toSpread?: bigint
  makerPkScript: string
  makerPublicKey: string
  offerPkScript: string
  offerAddress: string
  solverPubkey: string
  validUntil: number
  /**
   * The quote's own price and direction, recorded with the terms that fixed it.
   *
   * Omitted together or not at all: a price with no direction beside it cannot
   * be signed, and an unsigned mark means opposite things on the two legs of one
   * market.
   * @see AssetRfqSwapRow.quoteImpliedMantissa
   */
  quotePrice?: { impliedMantissa: bigint; scale: number; givesBase: boolean }
  carrierTerms?: TaxiCarrierTerms
  /** Omitted when the request named no `contract_versions`. */
  contractVersion?: string
  emulatorPubkey?: string | null
}

export interface CarrierAttemptRecord {
  row: AssetRfqSwapRow
  attempt: TaxiAttempt
}

/** An attempt whose phase this build cannot read. Its pins are restorable; nothing else about it is. */
export interface QuarantinedCarrierAttempt {
  id: string
  snapshot: TaxiJsonObject
  reason: string
}

export interface UnresolvedCarrierAttempts {
  records: CarrierAttemptRecord[]
  quarantined: QuarantinedCarrierAttempt[]
}

type Raw = Record<string, string | number | null>

// Amounts are TEXT, not INTEGER, for the reason `offerFills.ts` gives: an asset
// amount is a bigint in atomic units (§ 2.1) and SQLite's INTEGER is a signed
// 64-bit, so a value the protocol admits is one the column would silently
// mangle. Stored as the canonical decimal string, which is also what the wire
// carries.
const toRow = (raw: Raw): AssetRfqSwapRow => ({
  id: String(raw.id),
  state: String(raw.state) as AssetRfqSwapState,
  fillPhase: text(raw.fill_phase) as FillPhase | null,
  createdAt: Number(raw.created_at),
  updatedAt: Number(raw.updated_at),
  rfqId: String(raw.rfq_id),
  pair: String(raw.pair),
  fromAssetId: raw.from_asset_id === null ? null : String(raw.from_asset_id),
  fromAmount: BigInt(String(raw.from_amount)),
  fromDecimals: numberOrNull(raw.from_decimals),
  fromFlatFee: bigIntOrNull(raw.from_flat_fee),
  toAssetId: raw.to_asset_id === null ? null : String(raw.to_asset_id),
  toAmount: BigInt(String(raw.to_amount)),
  toDecimals: numberOrNull(raw.to_decimals),
  toSpread: bigIntOrNull(raw.to_spread),
  makerPkScript: String(raw.maker_pk_script),
  makerPublicKey: String(raw.maker_public_key),
  offerPkScript: String(raw.offer_pk_script),
  offerAddress: String(raw.offer_address),
  solverPubkey: String(raw.solver_pubkey),
  validUntil: Number(raw.valid_until),
  depositTxid: raw.deposit_txid === null ? null : String(raw.deposit_txid),
  depositVout: raw.deposit_vout === null ? null : Number(raw.deposit_vout),
  fillTxid: raw.fill_txid === null ? null : String(raw.fill_txid),
  failureReason: raw.failure_reason === null ? null : String(raw.failure_reason),
  // `?? null` on every one: a row read from a database that has not been
  // migrated yet answers `undefined`, not null, and the analytics layer reads
  // null as "unmeasured" and undefined as a missing field.
  quoteImpliedMantissa: bigIntOrNull(raw.quote_implied_mantissa),
  quoteImpliedScale: numberOrNull(raw.quote_implied_scale),
  quoteGivesBase:
    raw.quote_gives_base === null || raw.quote_gives_base === undefined ? null : Number(raw.quote_gives_base) === 1,
  fillPriceMantissa: bigIntOrNull(raw.fill_price_mantissa),
  fillPriceScale: numberOrNull(raw.fill_price_scale),
  carrierTerms: carrierTermsOrNull(raw.carrier_terms),
  contractVersion: text(raw.contract_version),
  emulatorPubkey: text(raw.emulator_pubkey),
})

const carrierTermsOrNull = (value: unknown): TaxiCarrierTerms | null => {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new Error('carrier terms column is not text')
  return carrierTermsFromJson(JSON.parse(value))
}

const bigIntOrNull = (value: string | number | null | undefined): bigint | null =>
  value === null || value === undefined ? null : BigInt(String(value))

const SHAPE: StoreShape<AssetRfqSwapRow, AssetRfqSwapState> = {
  table: 'asset_rfq_swap',
  eventTable: 'asset_rfq_swap_event',
  noun: 'asset rfq swap',
  lifecycleLabel: 'asset rfq lifecycle',
  searchColumns: [],
  legalEdges: AssetRfqMachine.edges,
  transitionColumns: TRANSITION_COLUMNS,
  patchColumns: new Set(),
  live: NON_TERMINAL,
  exposed: EXPOSED,
  toRow: (raw: RawRow) => toRow(raw as Raw),
}

export class AssetRfqSwapStore extends BaseSwapStore<AssetRfqSwapRow, AssetRfqSwapState> {
  protected readonly shape = SHAPE

  static async open(driver: SqlDriver | string, now: () => number = nowSeconds): Promise<AssetRfqSwapStore> {
    const store = new AssetRfqSwapStore(typeof driver === 'string' ? betterSqliteDriver(driver) : driver, now)
    await store.driver.exec(sql.schema(AssetRfqMachine.sqlList(AssetRfqMachine.where('holdsOfferScript'))))
    await store.migrate()
    return store
  }

  /** A READ-ONLY caller's licence to open, since {@link open} CREATES the table
   * and a report must add no DDL to a deployment that never served this
   * corridor. `PRAGMA table_info` answers empty for a missing table rather than
   * throwing, which `migrate` already relies on. */
  static async tableExists(driver: SqlDriver): Promise<boolean> {
    return (await driver.all<{ name: string }>(sql.tableInfo)).length > 0
  }

  /**
   * Additive migration, for the reason the other stores state: `CREATE TABLE IF
   * NOT EXISTS` never alters an existing table, so a column added to the schema must be
   * added to `ADDED_COLUMNS` too.
   *
   * This store's FIRST, and its failure mode is why it is tested rather than
   * assumed: `insertQuote` names its columns explicitly, so a missing ALTER
   * throws inside the orchestrator's try — whose catch maps everything to
   * `duplicate_swap`. Every quote on every market would be refused, and the
   * operator told it was a duplicate-id problem.
   */
  private async migrate(): Promise<void> {
    await addColumns(this.driver, 'asset_rfq_swap', sql.ADDED_COLUMNS)
    await this.driver.exec(sql.createLegacyDirectedOfferIndex(LEGACY_DIRECTED_QUOTE))
  }

  /**
   * The market price observed just AFTER a fill landed.
   *
   * A named writer rather than a general `patch`: these two columns are pure
   * observation with no bearing on the state machine, and a general column
   * setter on a money table is a larger surface than this needs. Never touches
   * `state`, so it cannot race a transition — the worst case is landing on a row
   * another worker has already moved on, and the value is still true. Write-once:
   * a replayed recovery can read the feed twice, and the first mark stands.
   */
  async recordFillMark(id: string, mark: { mantissa: bigint; scale: number }): Promise<void> {
    // `updated_at` is deliberately NOT touched. On this corridor it is
    // settlement time — `assetRfqEconomics` reads it as `settledAt`, so it sets
    // `durationSeconds`, the x-axis of the very chart this mark is plotted on.
    // Bumping it would stretch every marked fill's duration by the feed's
    // latency, and ONLY the marked ones, biasing exactly the rows being
    // compared. It also windows `ledgerRows` (a fill could fall out of the
    // window it settled in) and is published to the client in `rfq_status`.
    await this.driver.run(sql.recordFillMark, [mark.mantissa.toString(), mark.scale, id])
  }

  /**
   * Record the terms BEFORE they are sent to the client.
   *
   * Order matters for the same reason it does everywhere else in this repo:
   * intent before the irreversible side effect. A quote is a signed commitment,
   * and one this solver has no row for is one it will not recognise a deposit
   * against — the client would fund an address nothing is watching.
   */
  async insertQuote(record: AssetRfqQuoteRecord): Promise<AssetRfqSwapRow> {
    return this.driver.transaction(() => this.insertQuoteRows(record))
  }

  private async insertQuoteRows(record: AssetRfqQuoteRecord): Promise<AssetRfqSwapRow> {
    // Checked here because the read is: a row it refuses would poison every later listNonTerminal.
    const carrierTerms = record.carrierTerms === undefined ? null : carrierTermsToJson(record.carrierTerms)
    if (carrierTerms !== null) carrierTermsFromJson(carrierTerms)
    const at = this.now()
    await this.driver.run(sql.insertQuote, [
      record.id,
      at,
      at,
      record.rfqId,
      record.pair,
      record.fromAssetId,
      record.fromAmount.toString(),
      record.fromDecimals ?? null,
      record.fromFlatFee?.toString() ?? null,
      record.toAssetId,
      record.toAmount.toString(),
      record.toDecimals ?? null,
      record.toSpread?.toString() ?? null,
      record.makerPkScript,
      record.makerPublicKey,
      record.offerPkScript,
      record.offerAddress,
      record.solverPubkey,
      record.validUntil,
      // All three or none — the spread at the call site is all-or-nothing, so
      // a half-recorded mark cannot reach the column.
      record.quotePrice?.impliedMantissa.toString() ?? null,
      record.quotePrice?.scale ?? null,
      record.quotePrice === undefined ? null : record.quotePrice.givesBase ? 1 : 0,
      carrierTerms === null ? null : JSON.stringify(carrierTerms),
      record.contractVersion ?? null,
      record.emulatorPubkey ?? null,
    ])
    await this.recordEvent(record.id, null, 'quoted', null)
    const row = await this.findById(record.id)
    if (!row) throw new Error(`asset rfq swap ${record.id} vanished immediately after insert`)
    return row
  }

  async findById(id: string): Promise<AssetRfqSwapRow | undefined> {
    const raw = await this.driver.get<Raw>(sql.byId, [id])
    return raw ? toRow(raw) : undefined
  }

  /** Throws on an unknown id, matching the shape `parkVia` and `detail` expect. */
  override async get(id: string): Promise<AssetRfqSwapRow> {
    const row = await this.findById(id)
    if (!row) throw new Error(`no asset rfq swap ${id}`)
    return row
  }

  /** The live negotiation watching an offer script, if this solver has one. */
  async findLiveByOfferScript(offerPkScript: string): Promise<AssetRfqSwapRow | undefined> {
    const raw = await this.driver.get<Raw>(
      sql.liveByOfferScript(AssetRfqMachine.sqlList(AssetRfqMachine.where('holdsOfferScript'))),
      [offerPkScript],
    )
    return raw ? toRow(raw) : undefined
  }

  /** Narrower than `findLiveByOfferScript`, which counts `filled` — and a later
   * offer at the same address (identical terms derive an identical covenant) is
   * legitimate once our row is done. @see AssetOfferDeps.rfqHolds */
  async heldByLiveNegotiation(offerPkScript: string): Promise<boolean> {
    const raw = await this.driver.get<Raw>(sql.heldByLiveNegotiation(AssetRfqMachine.sqlList(AssetRfqMachine.live)), [
      offerPkScript,
    ])
    return raw !== undefined && raw !== null
  }

  async hasLegacyDirectedQuote(offerPkScript: string): Promise<boolean> {
    const raw = await this.driver.get(sql.hasLegacyDirectedQuote(LEGACY_DIRECTED_QUOTE), [offerPkScript])
    return raw !== undefined && raw !== null
  }

  async listNonTerminal(): Promise<AssetRfqSwapRow[]> {
    return this.findRecoverable()
  }

  async listForSweep(): Promise<AssetRfqSwapRow[]> {
    const rows = await this.driver.all<Raw>(sql.forSweep(AssetRfqMachine.sqlList(NON_TERMINAL)), [
      OPERATOR_PARK.length,
      OPERATOR_PARK,
    ])
    return rows.map(toRow)
  }

  /**
   * Solver capital committed and not yet recovered, in sats.
   *
   * Zero unless a row is `filling` AND the payout leg is BTC. A payout in an
   * ASSET commits no sats, and reporting its atomic units here would add an
   * asset amount to a sats total — two different units summed into one number,
   * which is worse than reporting nothing. Asset exposure is visible on the row
   * itself; this figure is the one the float dashboard reads, and it is a sats
   * figure by contract.
   *
   * One table backs every market, so a corridor asks for its own `pair` and a
   * caller summing whole STORES omits it. Both callers exist.
   */
  override async committedSats(pair?: string): Promise<number> {
    const raws = await this.driver.all<Raw>(
      sql.committedSats(AssetRfqMachine.sqlList(AssetRfqMachine.where('outgoing')), pair !== undefined),
      pair === undefined ? [] : [pair],
    )
    return raws.reduce((total, raw) => total + Number(String(raw.to_amount)), 0)
  }

  /**
   * Rows whose last movement falls in a window. @see BaseSwapStore.ledgerRows
   *
   * `pair` NARROWS IN SQL, AND MUST. One table backs every asset market, so a
   * caller that took the whole window and filtered afterwards would be applying
   * `LIMIT` across every market and then discarding — a busy market's rows push
   * a quiet one's out of the result entirely, and the quiet corridor reports no
   * profit for a window in which it settled fills. Silent, and the screen looks
   * healthy. The same reason `committedSats` above takes a pair.
   */
  override async ledgerRows(
    window: LedgerWindow,
    pair?: string,
  ): Promise<{ rows: AssetRfqSwapRow[]; truncated: boolean }> {
    const limit = clampLedgerLimit(window.limit)
    const raw = await this.driver.all<Raw>(
      sql.ledgerRows(pair !== undefined),
      pair === undefined ? [window.since, window.until, limit + 1] : [window.since, window.until, pair, limit + 1],
    )
    return { rows: raw.slice(0, limit).map(toRow), truncated: raw.length > limit }
  }

  // Not the base's, which would turn `searchTerm` into a search this store never ran.
  override async page(options: PageOptions = {}): Promise<{ rows: AssetRfqSwapRow[]; nextCursor: string | null }> {
    const paged = pageQuery('asset_rfq_swap', options)
    const raw = await this.driver.all<Raw & PageRawFields>(paged.sql, paged.params)
    const { page, nextCursor } = takePage(raw, paged.limit)
    return { rows: page.map(toRow), nextCursor }
  }

  /**
   * The ONE edge back out of `filling`, and sound only for its one caller: a fill
   * refused with `OfferNotSubmittedError`, raised above the call that submits.
   * Compare-and-swap on the state AND the phase, for the reason `OfferFillStore` gives. Deliberately
   * absent from `AssetRfqMachine.edges`, so the generic `filling -> funded` keeps throwing —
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
    const result = await this.driver.run(sql.revertFilling, [this.now(), id, phase])
    if (result.changes === 1) {
      await this.recordEvent(id, 'filling', 'funded', null)
      announceTransition(this.onTransition, id, 'filling', 'funded')
    }
    return result.changes === 1
  }

  /** The deposit was spent elsewhere, so nothing was submitted and no exposure
   * exists to unwind — the difference from `fail`. ON the graph: `refused` is
   * where a negotiation that committed nothing belongs. */
  async refuseRejectedSubmit(id: string, reason: string): Promise<boolean> {
    return this.transitionWhere(
      id,
      'filling',
      'refused',
      { failure_reason: reason, fill_phase: null },
      sql.phaseIsSubmitting,
    )
  }

  /** THE LATCH. @see OfferFillStore.markSubmitting */
  async markSubmitting(id: string): Promise<boolean> {
    const result = await this.driver.run(sql.markSubmitting, [this.now(), id])
    return result.changes === 1
  }

  /** @see OfferFillStore.revertDirectFill */
  async revertDirectFill(proof: DirectFillParentProof): Promise<DirectFillRevert> {
    let from: AssetRfqSwapState | undefined
    // One transaction, as `resolveDirectFill` below: the carrier and successor lookups decide the
    // repair, and the move and its event go together. On D1 `transaction` is a pass-through.
    const outcome = await this.driver.transaction(async (): Promise<DirectFillRevert> => {
      const row = await this.findById(proof.id)
      if (
        !row ||
        row.depositTxid !== proof.depositTxid ||
        row.depositVout !== proof.depositVout ||
        row.offerPkScript !== proof.offerPkScript
      )
        return 'unneeded'
      // Inline rather than through `revertFilling`, whose announcement would precede this commit.
      const reverted = await this.driver.run(sql.revertSubmittingDirectFill, [
        this.now(),
        proof.id,
        proof.depositTxid,
        proof.depositVout,
        proof.offerPkScript,
      ])
      if (reverted.changes === 1) {
        await this.recordEvent(proof.id, 'filling', 'funded', null)
        from = 'filling'
        return 'reverted'
      }
      if (row.state === 'filling' && row.fillPhase === 'submitting') return 'blocked'
      if (row.state !== 'stuck' || row.fillTxid !== null) return 'unneeded'
      // A decision, not an outcome this proof disproves. `unneeded` so the attempt is still acknowledged.
      if (row.failureReason?.startsWith(OPERATOR_PARK)) return 'unneeded'
      // A carrier fill answers through its own adapter, and a successor holding the script keeps it.
      const carrier = await this.driver.get<Raw>(sql.carrierAttemptById, [proof.id])
      if (carrier?.carrier_attempt != null || (await this.findLiveByOfferScript(row.offerPkScript))) return 'unneeded'
      if (!(await this.repairStuckDirectFill(proof))) return 'blocked'
      from = 'stuck'
      return 'reverted'
    })
    if (from) announceTransition(this.onTransition, proof.id, from, 'funded')
    return outcome
  }

  /** @see OfferFillStore.repairStuckDirectFill */
  private async repairStuckDirectFill(proof: DirectFillParentProof): Promise<boolean> {
    const result = await this.driver.run(sql.repairStuckDirectFill, [
      this.now(),
      proof.id,
      proof.depositTxid,
      proof.depositVout,
      proof.offerPkScript,
      OPERATOR_PARK.length,
      OPERATOR_PARK,
    ])
    if (result.changes !== 1) return false
    await this.recordEvent(proof.id, 'stuck', 'funded', null)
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
        row.depositTxid !== proof.depositTxid ||
        row.depositVout !== proof.depositVout ||
        row.offerPkScript !== proof.offerPkScript
      )
        return false
      // A carrier fill settles through its own adapter, never this resolver.
      const carrier = await this.driver.get<Raw>(sql.carrierAttemptById, [proof.id])
      if (row.carrierTerms?.mode === 'recycle_receiver' || carrier?.carrier_attempt != null) return false
      const reason = `direct fill cancelled by confirmed conflict ${txid}`
      const recovered = `direct fill recovered as ${txid}`
      if (cancelled && row.state === 'refused' && row.fillTxid === null && row.failureReason === reason) return true
      if (!cancelled && row.fillTxid === txid && (row.state === 'filled' || row.failureReason?.startsWith(recovered)))
        return true
      if (row.state !== 'filling' && row.state !== 'stuck') return false
      if (row.failureReason?.startsWith('direct fill cancelled by confirmed conflict ')) return false
      if (row.fillTxid !== null && (cancelled || row.fillTxid !== txid)) return false
      // A stuck row gave up its script and a later negotiation may hold it now, with a deposit of its own:
      // record the fill, never displace that negotiation.
      const holder =
        cancelled || row.state !== 'stuck' ? undefined : await this.findLiveByOfferScript(row.offerPkScript)
      const next: AssetRfqSwapState = cancelled ? 'refused' : holder ? 'stuck' : 'filled'
      const result = await this.driver.run(sql.resolveDirectFill, [
        next,
        this.now(),
        cancelled ? null : txid,
        cancelled ? reason : holder ? `${recovered} after ${holder.id} took its offer script` : null,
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
    // As the offer store announces it: stuck because a later row holds its script, not undelivered.
    else if (moved.delivered) announceTransition(this.onTransition, proof.id, moved.from, 'filled')
    return true
  }

  override async fail(id: string, from: AssetRfqSwapState, reason: string): Promise<boolean> {
    return this.failWith(id, from, withoutOperatorPark(reason))
  }

  /** Marked so the direct-fill journal cannot walk it back. Automatic failures strip this prefix. */
  async failByOperator(id: string, from: AssetRfqSwapState, reason: string): Promise<boolean> {
    return this.failWith(id, from, `${OPERATOR_PARK}${withoutOperatorPark(reason)}`)
  }

  async parkStuckDirectFill(row: AssetRfqSwapRow, reason: string): Promise<boolean> {
    if (row.carrierTerms?.mode === 'recycle_receiver') return false
    const marker = `${OPERATOR_PARK}${withoutOperatorPark(reason)}`
    return this.driver.transaction(async () => {
      const result = await this.driver.run(sql.parkStuckDirectFill, [
        marker,
        this.now(),
        row.id,
        row.depositTxid,
        row.depositVout,
        row.offerPkScript,
        OPERATOR_PARK.length,
        OPERATOR_PARK,
      ])
      if (result.changes !== 1) return false
      await this.recordEvent(row.id, 'stuck', 'stuck', marker)
      return true
    })
  }

  private async failWith(id: string, from: AssetRfqSwapState, reason: string): Promise<boolean> {
    if (!NON_TERMINAL.includes(from)) {
      throw new Error(`fail() cannot act on ${from}: it is terminal, so there is nothing left to fail`)
    }
    // The SDK can commit settlement before the sweep publishes the fill. Keep that row recoverable.
    if (from === 'filling')
      return this.transitionWhere(id, from, 'stuck', { failure_reason: reason }, sql.carrierNotSettled)
    return super.fail(id, from, reason)
  }

  /** Its own read: {@link AssetRfqSwapRow} is projected to the client. */
  async readCarrierAttempt(id: string): Promise<TaxiAttempt | null> {
    const raw = await this.driver.get<Raw>(sql.carrierAttemptById, [id])
    if (!raw) throw new Error(`no asset rfq swap ${id}`)
    return decodeTaxiAttemptOrNull(raw.carrier_attempt)
  }

  private startIfActive<T>(active: () => Promise<boolean>, start: () => Promise<T>) {
    return this.driver.transaction(async () => {
      if (!(await active())) return null
      // SQLite serializes request start with park-swap. Never wait for the network under its write lock.
      const reply = start()
      void reply.catch(() => {}) // The transaction may fail to commit after dispatch.
      return { reply }
    })
  }

  async directFillGuard(proof: DirectFillParentProof) {
    const active = async () => {
      const row = await this.get(proof.id)
      if (
        row.depositTxid !== proof.depositTxid ||
        row.depositVout !== proof.depositVout ||
        row.offerPkScript !== proof.offerPkScript ||
        row.carrierTerms?.mode === 'recycle_receiver'
      )
        throw new Error(`direct fill ${proof.id} does not match the RFQ`)
      return (
        row.fillTxid === null &&
        (row.state === 'filling' || (row.state === 'stuck' && !row.failureReason?.startsWith(OPERATOR_PARK)))
      )
    }
    if (!(await active())) return null
    return <T>(start: () => Promise<T>) => this.startIfActive(active, start)
  }

  async startCarrierWrite<T>(id: string, expected: TaxiAttempt, start: () => Promise<T>): Promise<T> {
    const sent = await this.startIfActive(
      async () =>
        (expected.phase === 'submitting' || expected.phase === 'cancelling') &&
        !!(await this.driver.get(sql.activeCarrierAttempt, [id, encodeTaxiAttempt(expected)])),
      start,
    )
    if (!sent) throw new Error(`inactive carrier attempt ${id}`)
    return sent.reply
  }

  /** Pinned before the first carrier quote is asked for: once, and only while this row's own fill is in flight. */
  async prepareCarrierAttempt(id: string, snapshot: unknown): Promise<boolean> {
    const attempt: TaxiAttempt = { phase: 'prepared', snapshot: detachTaxiJsonObject(snapshot, 'snapshot') }
    const terms = (await this.get(id)).carrierTerms
    if (terms?.mode !== 'recycle_receiver') {
      throw new Error(`asset rfq swap ${id} was not quoted as a recycle, so it has no carrier attempt to make`)
    }
    const result = await this.driver.run(sql.prepareCarrierAttempt, [encodeTaxiAttempt(attempt), id])
    return result.changes === 1
  }

  async bindCarrierAttempt(id: string, expected: TaxiAttempt, binding: unknown): Promise<boolean> {
    const bound = detachTaxiJsonObject(binding, 'binding')
    if (expected.phase !== 'prepared') {
      throw new Error(`carrier attempt ${id} is '${expected.phase}', not prepared: its binding is already fixed`)
    }
    return this.casCarrierAttempt(id, expected, { phase: 'quoted', snapshot: expected.snapshot, binding: bound })
  }

  async markCarrierAttemptSubmitting(id: string, expected: TaxiAttempt): Promise<boolean> {
    if (expected.phase !== 'quoted') {
      throw new Error(`carrier attempt ${id} is '${expected.phase}', not quoted: there is no verified quote to submit`)
    }
    return this.casCarrierAttempt(id, expected, { ...expected, phase: 'submitting' })
  }

  /** Records which transaction the caller proved. A cancelling attempt settles too: the fill can beat its conflict. */
  async settleCarrierAttempt(id: string, expected: TaxiAttempt, fillTxid: string): Promise<boolean> {
    if (expected.phase !== 'submitting' && expected.phase !== 'cancelling') {
      throw new Error(`carrier attempt ${id} is '${expected.phase}', not submitting: nothing was sent to settle`)
    }
    const settled: TaxiAttempt = { ...expected, phase: 'settled', fillTxid }
    if (await this.casCarrierAttempt(id, expected, settled)) return true
    const recorded = await this.driver.transaction(async () => {
      const row = await this.findById(id)
      if (!row || !parkedCarrier(row)) return false
      const holder = await this.findLiveByOfferScript(row.offerPkScript)
      const next = holder ? 'stuck' : 'filled'
      const result = await this.driver.run(sql.resolveParkedCarrier, [
        next,
        this.now(),
        fillTxid,
        holder ? `Taxi fill recovered as ${fillTxid} after ${holder.id} took its offer script` : null,
        encodeTaxiAttempt(settled),
        id,
        row.failureReason,
        encodeTaxiAttempt(expected),
      ])
      if (result.changes !== 1) return false
      await this.recordEvent(id, 'stuck', next, fillTxid)
      return true
    })
    if (recorded) announceTransition(this.onTransition, id, 'stuck', 'filled')
    return recorded
  }

  /** Records the conflict's bytes before they are sent, only extending the binding: the fill graph must survive. */
  async cancelCarrierAttempt(id: string, expected: TaxiAttempt, next: TaxiAttempt): Promise<boolean> {
    if (expected.phase !== 'submitting' || next.phase !== 'cancelling') {
      throw new Error(
        `carrier attempt ${id} cannot go '${expected.phase}' -> '${next.phase}': only a submit is cancelled`,
      )
    }
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
    const before = detachTaxiJsonObject(expected.binding ?? {}, 'binding')
    const after = detachTaxiJsonObject(next.binding ?? {}, 'binding')
    if (!same(detachTaxiJsonObject(next.snapshot, 'snapshot'), detachTaxiJsonObject(expected.snapshot, 'snapshot'))) {
      throw new Error(`carrier attempt ${id} cannot replace its snapshot while cancelling`)
    }
    if (Object.keys(before).some((key) => !Object.hasOwn(after, key) || !same(after[key], before[key]))) {
      throw new Error(`carrier attempt ${id} cannot rewrite its binding while cancelling, only extend it`)
    }
    return this.casCarrierAttempt(id, expected, next)
  }

  /** No attempt is durable proof nothing was sent: its write precedes every request naming a coin. */
  async refuseUnattemptedCarrierFill(id: string, reason: string): Promise<boolean> {
    const terms = (await this.get(id)).carrierTerms
    if (terms?.mode !== 'recycle_receiver') return false
    const refused = await this.driver.transaction(async () => {
      const result = await this.driver.run(sql.refuseUnattemptedCarrierFill, [reason, this.now(), id])
      if (result.changes !== 1) return false
      await this.recordEvent(id, 'filling', 'refused', null)
      return true
    })
    if (!refused) return false
    announceTransition(this.onTransition, id, 'filling', 'refused')
    return true
  }

  async refuseNeverSubmittedCarrierAttempt(id: string, expected: TaxiAttempt, reason: string): Promise<boolean> {
    if (expected.phase !== 'prepared' && expected.phase !== 'quoted') {
      throw new Error(`carrier attempt ${id} is '${expected.phase}', which is not proven never-submitted`)
    }
    return this.refuseCarrierAttempt(id, expected, { ...expected, phase: 'not_submitted' }, reason)
  }

  /** For a caller that proves the request expired before any POST; the CAS matches these exact `submitting` bytes. */
  async refuseExpiredCarrierAttempt(id: string, expected: TaxiAttempt, reason: string): Promise<boolean> {
    if (expected.phase !== 'submitting') {
      throw new Error(`carrier attempt ${id} is '${expected.phase}', not submitting: it holds no latch to give back`)
    }
    return this.refuseCarrierAttempt(id, expected, { ...expected, phase: 'not_submitted' }, reason)
  }

  /** Only for a caller the chain has shown the conflict spend to. */
  async refuseCancelledCarrierAttempt(id: string, expected: TaxiAttempt, reason: string): Promise<boolean> {
    if (expected.phase !== 'cancelling') {
      throw new Error(`carrier attempt ${id} is '${expected.phase}', not cancelling: no conflict spend was recorded`)
    }
    return this.refuseCarrierAttempt(id, expected, { ...expected, phase: 'cancelled' }, reason)
  }

  /** Not NON_TERMINAL: a stuck parent, or a settled attempt whose parent is not yet filled, is still ambiguous. */
  async listUnresolvedCarrierAttempts(): Promise<UnresolvedCarrierAttempts> {
    const records: CarrierAttemptRecord[] = []
    const quarantined: QuarantinedCarrierAttempt[] = []
    for (const raw of await this.driver.all<Raw>(sql.unresolvedCarrierAttempts)) {
      const id = String(raw.id)
      let attempt: TaxiAttempt
      try {
        attempt = decodeTaxiAttempt(raw.carrier_attempt)
      } catch (cause) {
        // Only an unreadable phase leaves the pinned inputs knowable; anything else fails closed.
        if (!(cause instanceof TaxiAttemptPhaseError)) {
          throw new Error(`asset_rfq_swap row ${id} has an unreadable carrier attempt`, { cause })
        }
        quarantined.push({ id, snapshot: cause.snapshot, reason: cause.message })
        continue
      }
      const row = toRow(raw)
      if (attempt.phase === 'not_submitted' || attempt.phase === 'cancelled') {
        if (row.state === 'refused') continue
        throw new Error(`asset_rfq_swap row ${id} is '${row.state}' under a '${attempt.phase}' carrier attempt`)
      }
      if (
        attempt.phase === 'settled' &&
        (row.state === 'filled' || (row.state === 'stuck' && row.fillTxid === attempt.fillTxid))
      )
        continue
      records.push({ row, attempt })
    }
    return { records, quarantined }
  }

  private async casCarrierAttempt(id: string, expected: TaxiAttempt, next: TaxiAttempt): Promise<boolean> {
    const result = await this.driver.run(sql.casCarrierAttempt, [
      encodeTaxiAttempt(next),
      id,
      encodeTaxiAttempt(expected),
    ])
    return result.changes === 1
  }

  /** One statement for the move itself, since SqlDriver.transaction is best effort on D1: the
   * checkpoint and the parent go together there even when the event insert does not. */
  private async refuseCarrierAttempt(
    id: string,
    expected: TaxiAttempt,
    next: TaxiAttempt,
    reason: string,
  ): Promise<boolean> {
    const from = await this.driver.transaction(async () => {
      const before = encodeTaxiAttempt(expected)
      const after = encodeTaxiAttempt(next)
      const row = next.phase === 'cancelled' ? await this.findById(id) : undefined
      const parked = row && parkedCarrier(row)
      const result = parked
        ? await this.driver.run(sql.resolveParkedCarrier, [
            'refused',
            this.now(),
            null,
            reason,
            after,
            id,
            row.failureReason,
            before,
          ])
        : await this.driver.run(sql.refuseCarrierAttempt, [after, reason, this.now(), id, before])
      if (result.changes !== 1) return
      const state = parked ? 'stuck' : 'filling'
      await this.recordEvent(id, state, 'refused', parked ? reason : null)
      return state
    })
    if (!from) return false
    announceTransition(this.onTransition, id, from, 'refused')
    return true
  }
}
