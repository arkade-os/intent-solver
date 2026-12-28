/**
 * What the economics projection is willing to call a LOSS on the asset RFQ corridor, against rows
 * the store itself produced rather than hand-built ones.
 */
import { describe, expect, it } from 'vitest'
import { summarise } from '@arkade-os/solver-core/analytics/aggregate.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { assetRfqDescriptor, assetRfqReader } from '@arkade-os/solver-corridors/corridors/assetRfq.js'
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

const filling = async (store: AssetRfqSwapStore, id: string, script: string, depositTxid: string) => {
  await store.insertQuote(quote(id, script))
  await store.transition(id, 'quoted', 'funded', { deposit_txid: depositTxid, deposit_vout: 0 })
  await store.transition(id, 'funded', 'filling')
}

describe('asset RFQ economics', () => {
  it('counts a proven fill once while a later row holds its script', async ({ onTestFinished }) => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    onTestFinished(() => store.close())
    const reader = assetRfqReader(DESCRIPTOR, store)
    const ledger = () => reader.economics!({ since: 0, until: 2_000, limit: 10 })
    const script = `5120${'dd'.repeat(32)}`
    await filling(store, 'proven', script, DEPOSIT)
    await store.fail('proven', 'filling', 'lost reply')
    expect(await reader.statusFor('proven')).toMatchObject({ state: 'stuck' })
    expect((await reader.detail('proven'))?.swap).toMatchObject({ state: 'stuck', phase: 'failed' })
    expect((await ledger()).records[0]).toMatchObject({
      atRiskUnknown: true,
      realized: false,
      nativePnl: [],
    })

    await filling(store, 'later', script, 'ef'.repeat(32))
    expect(
      await store.recoverDirectFill(
        { id: 'proven', depositTxid: DEPOSIT, depositVout: 0, offerPkScript: script },
        FILL,
      ),
    ).toBe(true)
    expect(await reader.statusFor('proven')).toMatchObject({ state: 'settled', profile: { fill_txid: FILL } })
    expect(await reader.detail('proven')).toMatchObject({
      raw: { state: 'stuck', fillTxid: FILL },
      swap: { state: 'filled', phase: 'done' },
    })
    expect((await store.findLiveByOfferScript(script))?.id).toBe('later')
    const { records } = await ledger()
    expect(records.find((row) => row.id === 'proven')).toMatchObject({ phase: 'done', atRiskUnknown: false })
    expect(summarise(records, 0, 2_000).nativePnl).toMatchObject({
      recordCount: 1,
      assets: [
        { assetId: null, inputFlatFee: '10' },
        { assetId: ASSET, outputSpread: '2' },
      ],
    })
  })
})
