import { type Column } from './column.js'
import { SwapNotFound, SwapStore } from '../../domain/shared/error.js'
import type { SwapId } from '../../domain/shared/ids.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { FillPhase, type FillLatch, type SwapContract, type SwapContracts } from '../../ports/arkade.js'
import type { SqlConnection } from './sql_connection.js'
import { oneOf } from '../../domain/shared/brand.js'

const SELECT = 'SELECT * FROM asset_rfq_swap WHERE id = ?'
const SET_PHASE = `UPDATE asset_rfq_swap SET fill_phase = ?, updated_at = ?
  WHERE id = ? AND state = 'filling' AND fill_phase = ?`

/** The offers of the asset route and the latch of their fills, kept in the `asset_rfq_swap` table. */
export class AssetRfqOffers implements SwapContracts, FillLatch {
  constructor(
    private readonly sql: SqlConnection,
    private readonly now: () => Timestamp,
  ) {}

  async of(swapId: string): Promise<SwapContract> {
    const row = await this.sql.get<Readonly<Record<string, Column>>>(SELECT, [swapId])
    if (row === undefined) {
      throw new SwapNotFound(SwapStore.AssetRfq, swapId as SwapId)
    }
    const { deposit_txid: txid, deposit_vout: vout } = row
    return {
      id: String(row.id),
      pkScript: String(row.offer_pk_script),
      depositAssetId: row.from_asset_id === null ? null : String(row.from_asset_id),
      depositAmount: BigInt(String(row.from_amount)),
      payoutAssetId: row.to_asset_id === null ? null : String(row.to_asset_id),
      payoutAmount: BigInt(String(row.to_amount)),
      deposit: txid === null || vout === null ? null : { txid: String(txid), vout: Number(vout) },
      fillPhase:
        (row.fill_phase ?? null) === null ? null : oneOf(FillPhase, 'asset_rfq_swap.fill_phase', row.fill_phase),
    }
  }

  async close(swapId: string): Promise<boolean> {
    return this.move(swapId, FillPhase.Selecting, FillPhase.Submitting)
  }

  async reopen(swapId: string): Promise<void> {
    await this.move(swapId, FillPhase.Submitting, FillPhase.Selecting)
  }

  private async move(swapId: string, from: FillPhase, to: FillPhase): Promise<boolean> {
    const { changes } = await this.sql.run(SET_PHASE, [to, this.now().toUnixSeconds(), swapId, from])
    return changes === 1
  }
}
