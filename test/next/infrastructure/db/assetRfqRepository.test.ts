import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { StaleSwap, SwapNotFound, RowUnreadable } from '@arkade-os/solver-next/domain/shared/error.js'
import { RowStateUnknown } from '@arkade-os/solver-next/domain/swap/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { Observation } from '@arkade-os/solver-next/domain/swap/leg.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import { AssetRfqOffers } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_offers.js'
import { AssetRfqRepository } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_repository.js'
import { ref, t } from '../../domain/support.js'
import { HISTORY_FAILED, withFailingHistory } from './historyFails.support.js'

const QUOTED_AT = 1_800_000_000
const ASSET = `${'aa'.repeat(32)}0100`
const ID = SwapId.of('swap-1')
const DEPOSITED = Observation.locked({ units: 10_000n, refundOpensAt: t(QUOTED_AT), reference: ref('dep:1') })
const TAKEN = Observation.claimed({ reference: ref('fill-tx') })

let now: number
let driver: SqlDriver
let store: AssetRfqSwapStore
let swaps: AssetRfqRepository
let offers: AssetRfqOffers

beforeEach(async () => {
  now = QUOTED_AT
  driver = betterSqliteDriver(':memory:')
  store = await AssetRfqSwapStore.open(driver, () => now)
  swaps = new AssetRfqRepository(driver, () => t(now))
  offers = new AssetRfqOffers(driver, () => t(now))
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
    validUntil: QUOTED_AT + 30,
  })
})

afterEach(() => store.close())

const loaded = (): Promise<Swap> => swaps.load(ID)
const row = () => store.get(ID)
const history = async () => (await store.history(ID)).map(({ from, to }) => `${from} -> ${to}`)
const set = (columns: string) => driver.exec(`UPDATE asset_rfq_swap SET ${columns}`)
const funded = async (): Promise<Swap> => swaps.save((await loaded()).record('from', DEPOSITED, t(now)))
const filling = async (): Promise<Swap> => swaps.save((await funded()).startFill(t(now)))

describe('swaps kept in the asset_rfq_swap table', () => {
  it('leaves the row as it was when its history cannot be written', async () => {
    const before = await row()
    const broken = new AssetRfqRepository(withFailingHistory(driver), () => t(now))
    const moved = (await broken.load(ID)).record('from', DEPOSITED, t(now))
    await expect(broken.save(moved)).rejects.toThrow(HISTORY_FAILED)
    expect(await row()).toEqual(before)
  })

  it('names the row when a value in it makes no swap, so a walk over the table can go on', async () => {
    await driver.exec(`UPDATE asset_rfq_swap SET from_amount = 'not-a-value'`)
    await expect(swaps.load(ID)).rejects.toBeInstanceOf(RowUnreadable)
  })

  it('throws SwapNotFound for an id the table does not hold', async () => {
    await expect(swaps.load(SwapId.of('nobody'))).rejects.toBeInstanceOf(SwapNotFound)
  })

  it('loads a row in a state no code wrote as left to a person, and never writes over it', async () => {
    await set(`state = 'archived'`)
    const swap = await loaded()
    expect([swap.state, swap.outcomeReason]).toEqual(['stuck', Reason.legacyUnmapped('unknown row state: archived')])
    await expect(swaps.save(swap.halt(Reason.unexpectedError('touched')))).rejects.toBeInstanceOf(RowStateUnknown)
  })

  it('reads a fill phase no code wrote as the one where a send may be out', async () => {
    await set(`state = 'filling', fill_phase = 'sending'`)
    expect((await offers.of(ID)).fillPhase).toBe('submitting')
  })

  it('loads a failed row whose reason no code wrote, and saves it back as it was', async () => {
    await set(`state = 'stuck', deposit_txid = 'dep', deposit_vout = 1, failure_reason = 'typed in by a person'`)
    const before = await row()
    const swap = await loaded()
    expect(swap.outcomeReason).toEqual(Reason.legacyUnmapped('typed in by a person'))
    await swaps.save(swap)
    expect(await row()).toEqual(before)
  })

  it('writes each step of a fill into the columns production reads it from', async () => {
    const deposited = await funded()
    expect(await row()).toMatchObject({ state: 'funded', depositTxid: 'dep', depositVout: 1, fillPhase: null })

    now += 5
    const started = await swaps.save(deposited.startFill(t(now)))
    expect(await row()).toMatchObject({ state: 'filling', fillPhase: 'selecting', fillTxid: null, updatedAt: now })

    expect(await offers.startSubmitting(ID)).toBe(true)
    const sent = started.recordFact('to', 'funding', ref('fill-tx'))
    await swaps.save(sent.record('to', TAKEN, t(now)).record('from', TAKEN, t(now)))
    expect(await row()).toMatchObject({ state: 'filled', fillTxid: 'fill-tx', fillPhase: 'submitting' })
    expect(await history()).toEqual(['null -> quoted', 'quoted -> funded', 'funded -> filling', 'filling -> filled'])
  })

  it('reads back the swap it saved, at every step', async () => {
    for (const reach of [funded, filling]) {
      await set(`state = 'quoted', deposit_txid = NULL, deposit_vout = NULL, fill_phase = NULL`)
      const saved = await reach()
      const again = await loaded()
      expect([again.state, again.from.state, again.to.state, again.version]).toEqual([
        saved.state,
        saved.from.state,
        saved.to.state,
        saved.version,
      ])
    }
  })

  it('takes a fill back only while it is selecting, and clears the phase', async () => {
    const started = await filling()
    await offers.startSubmitting(ID)
    await expect(swaps.save(started.abortFill(t(now)))).rejects.toBeInstanceOf(StaleSwap)
    expect(await row()).toMatchObject({ state: 'filling', fillPhase: 'submitting' })

    await offers.backToSelecting(ID)
    await swaps.save(started.abortFill(t(now)))
    expect(await row()).toMatchObject({ state: 'funded', fillPhase: null })
    expect((await history()).at(-1)).toBe('filling -> funded')
  })

  it('keeps the phase as it stood on a fill left to a person', async () => {
    const started = await filling()
    await offers.startSubmitting(ID)
    await swaps.save(started.halt(Reason.unexpectedError('arkd timed out')))
    expect(await row()).toMatchObject({ state: 'stuck', fillPhase: 'submitting', failureReason: 'arkd timed out' })
  })

  it('records a later deposit over the one on the row', async () => {
    const deposited = await funded()
    const moved = Observation.locked({ units: 10_000n, refundOpensAt: t(now), reference: ref('other:0') })
    await swaps.save(deposited.record('from', moved, t(now)))
    expect(await row()).toMatchObject({ depositTxid: 'other', depositVout: 0 })
  })

  it('throws StaleSwap when the row changed since the swap was loaded', async () => {
    const mine = await loaded()
    await funded()
    await expect(swaps.save(mine.record('from', DEPOSITED, t(now)))).rejects.toBeInstanceOf(StaleSwap)
  })

  it('does not take the phase of its own fill for a change to the swap', async () => {
    const started = await filling()
    now += 3
    await offers.startSubmitting(ID)
    await expect(swaps.save(started.halt(Reason.of(ReasonCode.FillNeverSeen)))).resolves.toBeDefined()
  })

  it('writes nothing, and keeps updated_at, when the swap says what the row already holds', async () => {
    const deposited = await funded()
    now += 60
    const same = await swaps.save(deposited)
    expect([same.version, (await row()).updatedAt]).toEqual([deposited.version, QUOTED_AT])
  })

  it('words a quote that ran out by whether a deposit was ever seen', async () => {
    const expired = Reason.of(ReasonCode.QuoteExpired)
    await swaps.save((await loaded()).refuse(expired))
    expect((await row()).failureReason).toBe('quote expired before the deposit was observed')

    await set(`state = 'quoted', failure_reason = NULL`)
    await swaps.save((await funded()).refuse(expired))
    expect((await row()).failureReason).toBe('not filled: quote_expired')
  })

  it.each([
    [Reason.of(ReasonCode.DepositShort), 'not filled: deposit_short'],
    [Reason.depositNotLocked(0n, 10_000n), 'not filled: deposit_short'],
    [Reason.insufficientInventory(1n, 25_000n), 'not filled: insufficient_inventory'],
    [Reason.of(ReasonCode.FillNotSent), 'the deposit was already spent by another transaction; this fill sent nothing'],
  ])('refuses with %o in the words production uses', async (reason, words) => {
    await swaps.save((await funded()).refuse(reason))
    expect(await row()).toMatchObject({ state: 'refused', failureReason: words })
  })

  it.each([
    'quote expired before the deposit was observed',
    'not filled: quote_expired',
    'not filled: deposit_short',
    'not filled: insufficient_inventory',
    'the deposit was already spent by another transaction; this fill sent nothing',
    'fill outcome unknown after restart; check the offer address',
    'a sentence written by hand ',
  ])('keeps "%s" byte for byte through a load and a save', async (text) => {
    await driver.run(`UPDATE asset_rfq_swap SET state = 'stuck', failure_reason = ?`, [text])
    const swap = await loaded()
    if (!text.includes('by hand')) {
      expect(swap.outcomeReason?.code).not.toBe(ReasonCode.LegacyUnmapped)
    }
    await swaps.save(swap)
    expect((await row()).failureReason).toBe(text)
  })
})

describe('the offers of the asset route', () => {
  it('reads an offer with the deposit and the phase on record', async () => {
    await filling()
    expect(await offers.of(ID)).toEqual({
      id: ID,
      outputScript: `5120${'d'.repeat(64)}`,
      depositAssetId: null,
      depositAmount: 10_000n,
      payoutAssetId: ASSET,
      payoutAmount: 25_000n,
      deposit: { txid: 'dep', vout: 1 },
      fillPhase: 'selecting',
    })
    await expect(offers.of(SwapId.of('nobody'))).rejects.toBeInstanceOf(SwapNotFound)
  })

  it('moves a fill to submitting once, and only while the fill is started', async () => {
    expect(await offers.startSubmitting(ID)).toBe(false)
    await filling()
    expect([await offers.startSubmitting(ID), await offers.startSubmitting(ID)]).toEqual([true, false])

    await offers.backToSelecting(ID)
    expect((await row()).fillPhase).toBe('selecting')
  })
})
