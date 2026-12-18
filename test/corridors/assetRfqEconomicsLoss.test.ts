/**
 * What the economics projection is willing to call a LOSS on the asset RFQ corridor, against rows
 * the store itself produced rather than hand-built ones.
 */
import { describe, expect, it } from 'vitest'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { assetRfqDescriptor } from '@arkade-os/solver-corridors/corridors/assetRfq.js'
import { assetRfqEconomics } from '@arkade-os/solver-corridors/corridors/economics.js'
import { RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 } from '@arkade-os/solver-core/core/rfqContract.js'

const ASSET = `${'aa'.repeat(32)}0000`
const DEPOSIT = 'bb'.repeat(32)
const FILL = 'cc'.repeat(32)
const DESCRIPTOR = assetRfqDescriptor({ base: null, quote: ASSET, symbol: 'TEST' }, 'sell_base')

const quote = (id: string, offerPkScript: string) => ({
  id,
  rfqId: id,
  pair: `arkade:BTC->arkade:${ASSET}`,
  fromAssetId: null,
  fromAmount: 20_000n,
  fromFlatFee: 10n,
  toAssetId: ASSET,
  toAmount: 100n,
  toSpread: 2n,
  makerPkScript: `5120${'a1'.repeat(32)}`,
  makerPublicKey: 'bb'.repeat(32),
  offerPkScript,
  offerAddress: `ark1q${id}`,
  solverPubkey: 'ee'.repeat(32),
  validUntil: 2_000,
  contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
})

const filling = async (store: AssetRfqSwapStore, id: string, script: string) => {
  await store.insertQuote(quote(id, script))
  await store.transition(id, 'quoted', 'funded', { deposit_txid: DEPOSIT, deposit_vout: 0 })
  await store.transition(id, 'funded', 'filling')
}

describe('asset RFQ economics', () => {
  it('does not report a stuck row whose fill is proven as a loss', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    const script = `5120${'dd'.repeat(32)}`
    await filling(store, 'proven', script)
    await store.fail('proven', 'filling', 'lost reply')
    expect(assetRfqEconomics(await store.get('proven'), DESCRIPTOR).atRiskUnknown).toBe(true)

    await filling(store, 'later', script)
    expect(
      await store.recoverDirectFill(
        { id: 'proven', depositTxid: DEPOSIT, depositVout: 0, offerPkScript: script },
        FILL,
      ),
    ).toBe(true)
    const recovered = await store.get('proven')
    expect(recovered).toMatchObject({ state: 'stuck', fillTxid: FILL })
    expect(assetRfqEconomics(recovered, DESCRIPTOR).atRiskUnknown).toBe(false)
    await store.close()
  })
})
