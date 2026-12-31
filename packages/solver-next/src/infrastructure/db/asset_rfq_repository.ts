import { isOneOf, stateAndReason, wordOrCareful, numberOrNull, textOrNull, type Column } from './column.js'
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
import { FillPhase } from '../../ports/arkade.js'
import type { SwapRepository } from '../../ports/swap_repository.js'
import { assetRfqReasonOf, assetRfqWords } from './asset_rfq_reasons.js'
import { AssetRfqRowState, swapFromAssetRfqRow, type AssetRfqSwapRecord } from './asset_rfq_row.js'
import type { SqlConnection } from './sql_connection.js'

/** Every column a save to `asset_rfq_swap` can change, as the table names them. */
interface Written {
  readonly state: string
  readonly updated_at: number
  readonly fill_phase: string | null
  readonly deposit_txid: string | null
  readonly deposit_vout: number | null
  readonly fill_txid: string | null
  readonly failure_reason: string | null
}

const WRITTEN = [
  'state',
  'updated_at',
  'fill_phase',
  'deposit_txid',
  'deposit_vout',
  'fill_txid',
  'failure_reason',
] as const satisfies readonly (keyof Written)[]

// The phase of a fill is moved by the leg while the swap is out of the store: it is no change to the swap. It is
// asked only where a fill is taken back.
const SWAP_COLUMNS = ['state', 'deposit_txid', 'deposit_vout', 'fill_txid', 'failure_reason'] as const

type Stored = Written & Readonly<Record<string, Column>>

const unitsOrNull = (value: Column | undefined): bigint | null =>
  value === null || value === undefined ? null : BigInt(String(value))

const STATE_OF_LEGS: Partial<Record<string, AssetRfqRowState>> = {
  [`${LegState.Pending}/${LegState.Pending}`]: AssetRfqRowState.Quoted,
  [`${LegState.Locked}/${LegState.Pending}`]: AssetRfqRowState.Funded,
  [`${LegState.Locked}/${LegState.Locking}`]: AssetRfqRowState.Filling,
  [`${LegState.Claimed}/${LegState.Claimed}`]: AssetRfqRowState.Filled,
}

const NO_FILL_BEGUN: readonly string[] = [AssetRfqRowState.Quoted, AssetRfqRowState.Funded, AssetRfqRowState.Refused]

const SELECT = 'SELECT * FROM asset_rfq_swap WHERE id = ?'
const assignments = WRITTEN.map((column) => `${column} = ?`).join(', ')
const stillHeld = WRITTEN.map((column) => `${column} IS ?`).join(' AND ')
const UPDATE = `UPDATE asset_rfq_swap SET ${assignments} WHERE id = ? AND ${stillHeld}`
const INSERT_EVENT =
  'INSERT INTO asset_rfq_swap_event (swap_id, at, from_state, to_state, detail) VALUES (?, ?, ?, ?, NULL)'

const valuesOf = (row: Written): Column[] => WRITTEN.map((column) => row[column])

/** The table has no revision column: the revision is a digest of every column that is the swap's own. */
const revisionOf = (row: Written): number => {
  const columns = JSON.stringify(SWAP_COLUMNS.map((column) => row[column]))
  return sha256(new TextEncoder().encode(columns))
    .subarray(0, 6)
    .reduce((revision, byte) => revision * 256 + byte, 0)
}

const restamped = (swap: Swap, row: Written): Swap => Swap.restore(swap.snapshot, revisionOf(row))

/** Swaps of the asset route, kept in the `asset_rfq_swap` table production already has. */
export class AssetRfqRepository implements SwapRepository {
  constructor(
    private readonly sql: SqlConnection,
    private readonly now: () => Timestamp,
  ) {}

  async load(id: SwapId): Promise<Swap> {
    const row = await this.sql.get<Stored>(SELECT, [id])
    if (row === undefined) {
      throw new SwapNotFound(SwapStore.AssetRfq, id)
    }
    try {
      return restamped(swapFromAssetRfqRow(this.recordOf(row)), row)
    } catch (error) {
      throw new RowUnreadable(SwapStore.AssetRfq, id, causeOf(error))
    }
  }

  private recordOf(row: Stored): AssetRfqSwapRecord {
    return {
      id: String(row.id),
      ...stateAndReason(AssetRfqRowState, AssetRfqRowState.Stuck, row),
      fillPhase: wordOrCareful(FillPhase, FillPhase.Submitting, row.fill_phase),
      updatedAt: Number(row.updated_at),
      rfqId: String(row.rfq_id),
      fromAssetId: textOrNull(row.from_asset_id),
      fromAmount: BigInt(String(row.from_amount)),
      fromFlatFee: unitsOrNull(row.from_flat_fee),
      toAssetId: textOrNull(row.to_asset_id),
      toAmount: BigInt(String(row.to_amount)),
      validUntil: Number(row.valid_until),
      depositTxid: textOrNull(row.deposit_txid),
      depositVout: numberOrNull(row.deposit_vout),
      fillTxid: textOrNull(row.fill_txid),
      contractVersion: textOrNull(row.contract_version),
    }
  }

  async save(swap: Swap): Promise<Swap> {
    const held = await this.sql.get<Stored>(SELECT, [swap.id])
    if (held === undefined || revisionOf(held) !== swap.version) {
      throw new SwapChangedSinceLoad(SwapStore.AssetRfq, swap.id)
    }
    if (!isOneOf(AssetRfqRowState, held.state)) {
      throw new RowStateUnknown('asset_rfq_swap', swap.id, held.state)
    }
    const next = this.written(swap, held)
    if (next === held) {
      return swap
    }
    await this.sql.transaction(async () => {
      // The row read above is what the update is conditional on, so a write in between is still a lost race.
      const { changes } = await this.sql.run(UPDATE, [...valuesOf(next), swap.id, ...valuesOf(held)])
      if (changes !== 1) {
        throw new SwapChangedDuringSave(SwapStore.AssetRfq, swap.id)
      }
      if (next.state !== held.state) {
        await this.sql.run(INSERT_EVENT, [swap.id, next.updated_at, held.state, next.state])
      }
    })
    return restamped(swap, next)
  }

  /**
   * The row after the swap is saved over it. A column the swap has nothing to say about keeps what it holds:
   * a swap restored from a row forgets what its state does not vouch for, and saving must not erase that.
   */
  private written(swap: Swap, held: Written): Written {
    let state: string | undefined = STATE_OF_LEGS[`${swap.from.state}/${swap.to.state}`]
    // The table has no state for a loss: it is left to a person, as every exposed failure is.
    if (swap.outcome !== null) {
      state = swap.outcome === SwapOutcome.Refused ? AssetRfqRowState.Refused : AssetRfqRowState.Stuck
    }
    if (state === undefined) {
      throw new NoRowState('asset_rfq_swap', swap.id, swap.state)
    }

    // The phase is the fill's: it is set when a fill starts and cleared when one is taken back, and never else.
    let fillPhase = held.fill_phase
    const wasFilling = held.state === AssetRfqRowState.Filling
    if (state === AssetRfqRowState.Filling && !wasFilling) {
      fillPhase = FillPhase.Selecting
    } else if (wasFilling && NO_FILL_BEGUN.includes(state)) {
      const isUnsent = held.fill_phase === FillPhase.Selecting
      if (!isUnsent) {
        throw new SwapChangedSinceLoad(SwapStore.AssetRfq, swap.id)
      }
      fillPhase = null
    }

    const [depositTxid, depositVout] = swap.from.fact(FactKind.Funding)?.split(':') ?? []
    const deposit =
      depositTxid === undefined || depositVout === undefined
        ? {}
        : { deposit_txid: depositTxid, deposit_vout: Number(depositVout) }

    let failureReason = held.failure_reason
    const { outcomeReason } = swap
    if (swap.outcome !== null && outcomeReason !== null) {
      // A reason read from the row is worded again only when the swap moved since: saving must not rewrite history.
      const isFromRow = held.failure_reason !== null && outcomeReason.equals(assetRfqReasonOf(held.failure_reason))
      if (!isFromRow || state !== held.state) {
        failureReason = assetRfqWords(outcomeReason, { isDeposited: swap.from.state !== LegState.Pending })
      }
    }

    const next: Written = {
      ...held,
      state,
      fill_phase: fillPhase,
      ...deposit,
      fill_txid: swap.to.fact(FactKind.Funding) ?? held.fill_txid,
      failure_reason: failureReason,
    }
    const isUnchanged = WRITTEN.every((column) => next[column] === held[column])
    return isUnchanged ? held : { ...next, updated_at: this.now().toUnixSeconds() }
  }
}
