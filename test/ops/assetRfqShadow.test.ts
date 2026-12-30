import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OnPurpose, createAssetRfqShadow } from '@arkade-os/solver-app/ops/assetRfqShadow.js'
import { AssetRfqSwapService, type ObservedDeposit } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import type { AssetRfqDecided, AssetRfqReadsSeen } from '@arkade-os/solver-corridors/asset/assetRfqReadsSeen.js'
import { AssetRfqSwapStore, type AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'

const NOW = 1_800_000_000
const ASSET_A = `${'aa'.repeat(32)}0100`
const FROM_AMOUNT = 100_000n
const TO_AMOUNT = 250_000n
const FILL = 'fa'.repeat(32)
const movedToFilling: AssetRfqDecided = { to: 'filling', reason: null }
const NOTHING = { compared: 0, same: 0, different: 0, skipped: 0, failed: 0, onPurpose: 0 }

const deposit = (sats = FROM_AMOUNT, vout = 0): ObservedDeposit => ({ txid: 'ff'.repeat(32), vout, sats, assets: [] })

let lines: string[]
let clock: number
let balanceSeconds: number
let live: ObservedDeposit | null
let inventory: bigint
let approved: boolean
let driver: SqlDriver
let store: AssetRfqSwapStore
let service: AssetRfqSwapService
let shadow: ReturnType<typeof createAssetRfqShadow>
let told: [AssetRfqSwapRow, AssetRfqDecided, AssetRfqReadsSeen][]

beforeEach(async () => {
  lines = []
  clock = NOW
  balanceSeconds = 0
  live = null
  inventory = TO_AMOUNT
  approved = true
  told = []
  driver = betterSqliteDriver(':memory:')
  store = await AssetRfqSwapStore.open(driver, () => clock)
  shadow = createAssetRfqShadow({ nowWhereTheTickReadNoClock: () => clock, log: (line) => lines.push(line) })
  service = new AssetRfqSwapService({
    store,
    markets: [],
    solverPubkey: 'e'.repeat(64),
    quoteValiditySeconds: 30,
    carrierFundingWindowSeconds: 60,
    dustSats: 330n,
    now: () => clock,
    fetchPrice: async () => ({ mantissa: 1n, scale: 0 }),
    deriveOffer: () => ({ pkScript: '', address: '' }),
    depositAt: async () => live,
    balance: async () => {
      clock += balanceSeconds
      return new Map([[ASSET_A, inventory]])
    },
    settle: async () => FILL,
    approvalGate: async () => (approved ? { proceed: true } : { proceed: false, reason: 'held' }),
    onDriven: async (row, decided, seen) => {
      told.push([row, decided, seen])
      await shadow.compare(row, decided, seen)
    },
  })
})

afterEach(() => store.close())

const quoted = async (id = 'swap-1'): Promise<string> => {
  await store.insertQuote({
    id,
    rfqId: `rfq-${id}`,
    pair: 'arkade:BTC->arkade:A',
    fromAssetId: null,
    fromAmount: FROM_AMOUNT,
    toAssetId: ASSET_A,
    toAmount: TO_AMOUNT,
    makerPkScript: '5120cc',
    makerPublicKey: 'bb',
    offerPkScript: `5120${id}`,
    offerAddress: `ark1q${id}`,
    solverPubkey: 'ee',
    validUntil: NOW + 30,
  })
  return id
}

const funded = async (id?: string): Promise<string> => {
  const swap = await quoted(id)
  live = deposit()
  await service.tick(swap)
  return swap
}

const ticks = async (id: string, times: number): Promise<void> => {
  for (let n = 0; n < times; n += 1) await service.tick(id)
}

describe('the asset RFQ shadow', () => {
  it('agrees with the service from the quote to the fill', async () => {
    const id = await quoted()
    await service.tick(id)
    live = deposit()
    await ticks(id, 2)
    expect(told.map(([row, decided]) => [row.state, decided.to])).toEqual([
      ['quoted', null],
      ['quoted', 'funded'],
      ['funded', 'filling'],
    ])
    expect((await store.get(id)).state).toBe('filled')
    expect(lines).toEqual([])
    expect(shadow.counts()).toEqual({ ...NOTHING, compared: 3, same: 3 })
  })

  it('leaves a funded quote that already expired out of comparisons that require inventory', async () => {
    const id = await funded()
    clock = NOW + 31
    await service.tick(id)
    expect(told.at(-1)?.slice(1)).toEqual([{ to: 'refused', reason: 'not filled: quote_expired' }, { now: clock }])
    expect(shadow.counts()).toEqual({ ...NOTHING, compared: 1, same: 1, skipped: 1 })
  })

  it('agrees on every refusal, on a held fill and after a restart in either phase', async () => {
    clock = NOW + 31
    await service.tick(await quoted('lapsed-unfunded'))
    clock = NOW

    const lapsed = await funded('lapsed')
    balanceSeconds = 31
    await service.tick(lapsed)
    balanceSeconds = 0
    clock = NOW

    const gone = await funded('gone')
    live = null
    await service.tick(gone)

    const drained = await funded('drained')
    inventory = TO_AMOUNT - 1n
    await service.tick(drained)
    inventory = TO_AMOUNT

    approved = false
    await ticks(await funded('held'), 1)
    approved = true

    for (const phase of ['selecting', 'submitting'] as const) {
      const restarted = await funded(phase)
      await store.transition(restarted, 'funded', 'filling', { fill_phase: phase })
      await service.tick(restarted)
    }

    expect(told.filter(([row]) => row.state !== 'quoted' || row.id === 'lapsed-unfunded').map(([, to]) => to)).toEqual([
      { to: 'refused', reason: 'quote expired before the deposit was observed' },
      { to: 'refused', reason: 'not filled: quote_expired' },
      { to: 'refused', reason: 'not filled: deposit_short' },
      { to: 'refused', reason: 'not filled: insufficient_inventory' },
      { to: null, reason: null },
      { to: 'funded', reason: null },
      { to: 'stuck', reason: 'fill outcome unknown after restart; check the offer address' },
    ])
    expect(lines).toEqual([])
    expect(shadow.counts()).toEqual({ ...NOTHING, compared: told.length, same: told.length })
  })

  it('counts a short deposit refused at once under its name, and agrees a pass later', async () => {
    const id = await quoted()
    live = deposit(FROM_AMOUNT - 1n)
    await ticks(id, 2)
    expect(told.map(([, decided]) => decided.to)).toEqual(['funded', 'refused'])
    expect(lines).toEqual([])
    expect(shadow.counts()).toEqual({ ...NOTHING, onPurpose: 1, compared: 1, same: 1 })
    expect(shadow.onPurposeBy()).toEqual({ [OnPurpose.ShortDepositRefusedAtOnce]: 1 })
    expect(shadow.filledAfterShort()).toBe(0)
  })

  it('names a swap filled after all on a deposit that was short when first seen', async () => {
    const id = await quoted()
    live = deposit(FROM_AMOUNT - 1n)
    await service.tick(id)
    live = deposit()
    await service.tick(id)
    expect((await store.get(id)).state).toBe('filled')
    expect(lines).toEqual(['asset_rfq_shadow_filled_after_short {"swapId":"swap-1"}'])
    expect(shadow.filledAfterShort()).toBe(1)
    expect(shadow.counts()).toEqual({ ...NOTHING, onPurpose: 1, compared: 1, same: 1 })
  })

  it.each([
    ['the quote lapsed during the balance read', NOW + 31, FROM_AMOUNT],
    ['the deposit is short', NOW, FROM_AMOUNT - 1n],
  ])('counts a refusal named by the inventory under its name when %s too', async (_what, at, sats) => {
    const id = await funded()
    inventory = TO_AMOUNT - 1n
    balanceSeconds = at - NOW
    live = deposit(sats)
    await service.tick(id)
    expect(told.at(-1)?.[1].reason).toBe(at === NOW ? 'not filled: deposit_short' : 'not filled: quote_expired')
    expect(lines).toEqual([])
    expect(shadow.counts()).toEqual({ ...NOTHING, compared: 1, same: 1, onPurpose: 1 })
    expect(shadow.onPurposeBy()).toEqual({ [OnPurpose.NamedByInventory]: 1 })
  })

  it('counts a walked-back row that names a fill transaction under its name', async () => {
    const id = await funded()
    await store.transition(id, 'funded', 'filling', { fill_phase: 'selecting' })
    await driver.run('UPDATE asset_rfq_swap SET fill_txid = ? WHERE id = ?', [FILL, id])
    await service.tick(id)
    expect(told.at(-1)?.[1]).toEqual({ to: 'funded', reason: null })
    expect(lines).toEqual([])
    expect(shadow.onPurposeBy()).toEqual({ [OnPurpose.NamedFillParked]: 1 })
  })

  it('logs one line where the model differs and no listed difference fits', async () => {
    const id = await funded()
    const row = await store.get(id)
    const seen = { now: NOW, deposit: deposit(), available: new Map([[ASSET_A, TO_AMOUNT]]), approved: true }
    await shadow.compare(row, { to: null, reason: null }, seen)
    await shadow.compare(row, { to: null, reason: null }, seen)
    await shadow.compare(row, { to: 'filling', reason: null }, { ...seen, deposit: deposit(FROM_AMOUNT, 7) })
    await shadow.compare(row, { to: 'refused', reason: 'not filled: quote_expired' }, { ...seen, available: new Map() })
    expect(lines).toEqual([
      'asset_rfq_shadow_diff {"swapId":"swap-1","state":"funded","old":"nothing written","next":"filling"}',
      'asset_rfq_shadow_diff {"swapId":"swap-1","state":"funded","old":"refused","next":"refused",' +
        '"oldReason":"not filled: quote_expired","nextReason":"not filled: insufficient_inventory"}',
    ])
    expect(shadow.counts()).toEqual({ ...NOTHING, compared: 5, same: 2, different: 3 })
  })

  it('puts the deposit the service was handed through the filter of the model itself', async () => {
    const row = await store.get(await quoted())
    const seen = { now: NOW, deposit: deposit(FROM_AMOUNT, 7) }
    await shadow.compare({ ...row, state: 'funded', depositTxid: 'ee'.repeat(32), depositVout: 1 }, movedToFilling, {
      ...seen,
      available: new Map([[ASSET_A, TO_AMOUNT]]),
      approved: true,
    })
    expect(shadow.counts()).toMatchObject({ compared: 1, same: 1 })
    const twoAssets = { ...row, fromAssetId: ASSET_A, toAssetId: `${'ab'.repeat(32)}0100` }
    const exact = { ...deposit(330n, 7), assets: [{ assetId: ASSET_A, amount: FROM_AMOUNT }] }
    await shadow.compare(twoAssets, { to: 'funded', reason: null }, { now: NOW, deposit: exact })
    const beside = { ...exact, assets: [...exact.assets, { assetId: 'cc', amount: 1n }] }
    await shadow.compare(twoAssets, { to: 'funded', reason: null }, { now: NOW, deposit: beside })
    expect(shadow.counts()).toMatchObject({ compared: 3, same: 2, different: 1 })
    expect(lines[0]).toContain('"old":"funded","next":"nothing written"')
  })

  it('counts a fill the model reaches where the service refused, though the approval was never asked', async () => {
    const row = await store.get(await funded())
    const seen = { now: NOW, deposit: deposit(), available: new Map([[ASSET_A, TO_AMOUNT]]) }
    await shadow.compare(row, { to: 'refused', reason: 'not filled: deposit_short' }, seen)
    expect(lines).toEqual([
      'asset_rfq_shadow_diff {"swapId":"swap-1","state":"funded","old":"refused",' +
        '"next":"filling, unless the approval holds it","oldReason":"not filled: deposit_short"}',
    ])
    expect(shadow.counts()).toMatchObject({ compared: 2, same: 1, different: 1, skipped: 0 })
  })

  it('skips a decision made without a read the model needs', async () => {
    const row = await store.get(await quoted())
    await shadow.compare(row, { to: null, reason: null }, { now: NOW })
    await shadow.compare({ ...row, state: 'funded' }, { to: null, reason: null }, { now: NOW, deposit: deposit() })
    await shadow.compare(row, { to: 'funded', reason: null }, { now: NOW, deposit: null })
    expect(lines).toEqual([])
    expect(shadow.counts()).toEqual({ ...NOTHING, skipped: 3 })
  })

  it('counts a model that throws as failed, without throwing', async () => {
    const row = await store.get(await quoted())
    const broken = { ...row, validUntil: Number.NaN }
    await expect(shadow.compare(broken, { to: null, reason: null }, { now: NOW, deposit: null })).resolves.toBe(
      undefined,
    )
    expect(shadow.counts()).toEqual({ ...NOTHING, failed: 1 })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^asset_rfq_shadow_failed \{"swapId":"swap-1","state":"quoted","error":"/)
  })

  it('names only differences the register lists for asset RFQ', () => {
    const register = readFileSync(new URL('../../packages/solver-next/DIFFERENCES.md', import.meta.url), 'utf8')
    const assetRfq = register.slice(register.indexOf('## Asset RFQ'))
    for (const name of Object.values(OnPurpose)) expect(assetRfq).toContain(`| ${name} `)
  })
})
