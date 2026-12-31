import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import { StaleSwap, SwapContractFillNotSent } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { ASSET_RFQ } from '@arkade-os/solver-next/domain/swap/routes.js'
import { AssetRfqOffers } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_offers.js'
import { AssetRfqRepository } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_repository.js'
import { FromAssetSwap } from '@arkade-os/solver-next/infrastructure/legs/from_asset_swap.js'
import { ToAssetSwapPayout } from '@arkade-os/solver-next/infrastructure/legs/to_asset_swap_payout.js'
import type { SwapContracts } from '@arkade-os/solver-next/ports/arkade.js'
import { t } from '../domain/support.js'
import { HeldCall } from './heldCall.support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'

const NOW = 1_800_000_000
const ASSET = `${'aa'.repeat(32)}0100`
const ID = SwapId.of('swap-1')

let store: AssetRfqSwapStore
let service: SwapService
let sent: string[]
/** Each fill waits here while its coins are chosen, and here again once it is sent. */
let choosing: HeldCall[]
let answering: HeldCall[]
let afterRead: () => Promise<void>

beforeEach(async () => {
  sent = []
  choosing = []
  answering = []
  afterRead = async () => {}
  const driver = betterSqliteDriver(':memory:')
  const time = () => t(NOW)
  store = await AssetRfqSwapStore.open(driver, () => NOW)
  await store.insertQuote({
    id: ID,
    rfqId: 'a'.repeat(64),
    pair: `arkade:BTC->arkade:${ASSET}`,
    fromAssetId: null,
    fromAmount: 10_000n,
    fromFlatFee: 30n,
    toAssetId: ASSET,
    toAmount: 25_000n,
    makerPkScript: `5120${'c'.repeat(64)}`,
    makerPublicKey: 'b'.repeat(64),
    offerPkScript: `5120${'d'.repeat(64)}`,
    offerAddress: 'tark1offer',
    solverPubkey: 'e'.repeat(64),
    validUntil: NOW + 30,
  })
  const offers = new AssetRfqOffers(driver, time)
  const contracts: SwapContracts = {
    of: async (id) => {
      const contract = await offers.of(id)
      await afterRead()
      return contract
    },
  }
  const fills = {
    fill: async (_contract: unknown, beforeSending: () => Promise<boolean>) => {
      await choosing.shift()?.wait()
      if (!(await beforeSending())) {
        throw new SwapContractFillNotSent('stopped before sending')
      }
      sent.push('fill-tx')
      await answering.shift()?.wait()
      return Txid.of('fill-tx')
    },
  }
  const deposits = { at: async () => ({ txid: Txid.of('dep'), vout: 1, sats: 10_000n, assets: [] }) }
  const inventory = { available: async () => new Map([[ASSET, 25_000n]]) }
  const legs = {
    from: new FromAssetSwap(offers, deposits),
    to: new ToAssetSwapPayout(contracts, inventory, fills, offers, time),
  }
  service = new SwapService([new RouteLegs(ASSET_RFQ, legs, NO_GATES)], new AssetRfqRepository(driver, time))
  await advance()
})

afterEach(() => store.close())

const advance = () => service.advance(ID, t(NOW))
const row = () => store.get(ID)
const held = (calls: HeldCall[]): HeldCall => {
  const call = new HeldCall()
  calls.push(call)
  return call
}
const FILLED = { state: 'filled', fillTxid: 'fill-tx' }

describe('a fill one pass is sending while another looks at the swap', () => {
  it('is not taken back by a pass that read the swap before the fill was on its way', async () => {
    const coins = held(choosing)
    const answer = held(answering)
    const first = advance()
    await coins.reached
    const read = new HeldCall()
    afterRead = () => read.wait()
    const second = advance()
    await read.reached
    afterRead = async () => {}

    coins.release()
    await answer.reached
    read.release()
    const [lost] = await Promise.allSettled([second])
    answer.release()
    await Promise.allSettled([first])

    expect(await row()).toMatchObject(FILLED)
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
  })

  it('is not taken back by a pass that meant to send its own', async () => {
    const coins = held(choosing)
    const answer = held(answering)
    const first = advance()
    await coins.reached
    await advance()
    const otherCoins = held(choosing)
    const second = advance()
    await otherCoins.reached

    coins.release()
    await answer.reached
    otherCoins.release()
    const [lost] = await Promise.allSettled([second])
    answer.release()
    await Promise.allSettled([first])

    expect(await row()).toMatchObject(FILLED)
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
    expect(sent).toEqual(['fill-tx'])
  })

  it('ends filled, though a pass that could not tell how it went left it to a person', async () => {
    const answer = held(answering)
    const first = advance()
    await answer.reached
    await advance()
    expect((await row()).state).toBe('stuck')

    answer.release()
    const [lost] = await Promise.allSettled([first])

    expect(await row()).toMatchObject(FILLED)
    expect(lost).toMatchObject({ status: 'rejected', reason: expect.any(StaleSwap) })
  })
})
