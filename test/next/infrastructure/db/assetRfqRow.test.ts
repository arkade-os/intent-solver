import { describe, expect, it } from 'vitest'
import type { FillPhase as ProductionFillPhase } from '@arkade-os/solver-corridors/db/baseSwapStore.js'
import { AssetRfqMachine } from '@arkade-os/solver-corridors/machines/assetRfq.js'
import { Unhandled } from '@arkade-os/solver-next/domain/shared/error.js'
import { Reason, ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import {
  AssetRfqRowState,
  swapFromAssetRfqRow,
  type AssetRfqSwapRecord,
} from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import { FillPhase } from '@arkade-os/solver-next/ports/arkade.js'
import { ref, t } from '../../domain/support.js'

const ASSET = `${'aa'.repeat(32)}0100`
const NEVER_WRITTEN = 'words nobody wrote'
const UNMAPPED = Reason.legacyUnmapped(NEVER_WRITTEN)

const row = (override: Partial<AssetRfqSwapRecord> = {}): AssetRfqSwapRecord => ({
  id: 'swap-1',
  state: 'quoted',
  fillPhase: null,
  updatedAt: 1_000,
  rfqId: 'rfq-1',
  fromAssetId: null,
  fromAmount: 10_000n,
  fromFlatFee: 30n,
  toAssetId: ASSET,
  toAmount: 25_000n,
  validUntil: 1_030,
  depositTxid: null,
  depositVout: null,
  fillTxid: null,
  failureReason: null,
  contractVersion: null,
  ...override,
})

const DEPOSITED = { depositTxid: 'dep', depositVout: 1 }

const read = (override: Partial<AssetRfqSwapRecord>) => {
  const swap = swapFromAssetRfqRow(row(override))
  return [swap.state, swap.from.state, swap.to.state]
}

describe('an asset swap row read as a swap', () => {
  it('gives each state of the row its pair of legs', () => {
    expect(read({ state: 'quoted' })).toEqual(['quoted', 'pending', 'pending'])
    expect(read({ state: 'funded', ...DEPOSITED })).toEqual(['funded', 'locked', 'pending'])
    expect(read({ state: 'filling', ...DEPOSITED, fillPhase: 'selecting' })).toEqual(['filling', 'locked', 'locking'])
    expect(read({ state: 'filled', ...DEPOSITED, fillTxid: 'fill' })).toEqual(['settled', 'claimed', 'claimed'])
  })

  it('keeps a failed row failed, on the legs its columns still prove', () => {
    expect(read({ state: 'refused' })).toEqual(['refused', 'pending', 'pending'])
    expect(read({ state: 'refused', ...DEPOSITED })).toEqual(['refused', 'locked', 'pending'])
    expect(read({ state: 'stuck', ...DEPOSITED })).toEqual(['stuck', 'locked', 'locking'])
    const stuck = swapFromAssetRfqRow(row({ state: 'stuck', failureReason: 'unknown' }))
    expect(stuck.outcomeReason).toEqual(Reason.legacyUnmapped('unknown'))
    const refused = swapFromAssetRfqRow(row({ state: 'refused', failureReason: 'not filled: deposit_short' }))
    expect(refused.outcomeReason).toEqual(Reason.of(ReasonCode.DepositShort))
    expect(stuck.isExposed).toBe(false)
  })

  it('binds the legs atomically: an offer on one side, a plain payment on the other, and no hashlock', () => {
    const swap = swapFromAssetRfqRow(row())
    expect(swap.binding).toEqual({ kind: 'atomic' })
    expect(swap.preimage).toBeNull()
    expect([swap.from.contract, swap.to.contract]).toEqual(['asset_swap', 'asset_swap_payout'])
    expect([swap.from.rail, swap.to.rail]).toEqual(['arkade', 'arkade'])
  })

  it('counts each leg in its own asset, sats as BTC', () => {
    const { from, to, quote } = swapFromAssetRfqRow(row())
    expect([from.amount.asset, from.amount.units]).toEqual(['BTC', 10_000n])
    expect([to.amount.asset, to.amount.units]).toEqual([ASSET, 25_000n])
    expect([quote.pricing.fee.asset, quote.pricing.fee.units]).toEqual(['BTC', 30n])
    const back = swapFromAssetRfqRow(row({ fromAssetId: ASSET, toAssetId: null, fromFlatFee: null }))
    expect([back.from.amount.asset, back.to.amount.asset, back.quote.pricing.fee.units]).toEqual([ASSET, 'BTC', 0n])
  })

  it('lets the quote live through the last second today still fills in', () => {
    const { quote } = swapFromAssetRfqRow(row({ validUntil: 1_030 }))
    expect(quote.expiredAt(t(1_030))).toBe(false)
    expect(quote.expiredAt(t(1_031))).toBe(true)
  })

  it('puts the one fill transaction on both legs', () => {
    const swap = swapFromAssetRfqRow(row({ state: 'filled', ...DEPOSITED, fillTxid: 'fill' }))
    expect(swap.from.facts).toEqual({ funding: ['dep:1'], claim: ['fill'], refund: [] })
    expect(swap.to.facts).toEqual({ funding: ['fill'], claim: [], refund: [] })
  })

  it('dates a fill in flight by when it began, so that a later pass finds it overdue', () => {
    const filling = swapFromAssetRfqRow(row({ state: 'filling', ...DEPOSITED, updatedAt: 1_200 }))
    expect(filling.to.refundOpensAt).toEqual(t(1_200))
    expect(swapFromAssetRfqRow(row({ state: 'funded', ...DEPOSITED })).to.refundOpensAt).toBeNull()
  })

  it('can take a fill back only while the row names no transaction', () => {
    const filling = { state: 'filling', fillPhase: 'selecting', ...DEPOSITED } as const
    expect(swapFromAssetRfqRow(row(filling)).canAbortFill).toBe(true)
    expect(swapFromAssetRfqRow(row({ ...filling, fillTxid: 'fill' })).canAbortFill).toBe(false)
  })

  it('settles once the fill is seen on the payout and then on the deposit', () => {
    const filling = swapFromAssetRfqRow(row({ state: 'filling', fillPhase: 'submitting', ...DEPOSITED }))
    const paid = filling.record('to', { state: 'claimed', reference: ref('fill') }, t(1_001))
    expect(paid.state).toBe('filled')
    expect(paid.record('from', { state: 'claimed', reference: ref('fill') }, t(1_001)).state).toBe('settled')
  })
})

// A word production adds does not compile here until it is given its own.
const FILL_PHASES: Record<ProductionFillPhase, FillPhase> = {
  selecting: FillPhase.Selecting,
  submitting: FillPhase.Submitting,
}

describe('every asset_rfq_swap row production can write', () => {
  it('has a state and a fill phase the reader knows, and the reader knows no other', () => {
    expect(Object.values(AssetRfqRowState).sort()).toEqual([...AssetRfqMachine.states].sort())
    expect(Object.values(FillPhase).sort()).toEqual(Object.keys(FILL_PHASES).sort())
  })

  it.each(AssetRfqMachine.states)('loads in %s with nothing else on the row', (state) => {
    expect(swapFromAssetRfqRow(row({ state })).id).toBe('swap-1')
  })

  it.each(AssetRfqMachine.states)('loads in %s in either fill phase, with words no code wrote', (state) => {
    for (const fillPhase of Object.values(FILL_PHASES)) {
      const swap = swapFromAssetRfqRow(row({ state, fillPhase, failureReason: NEVER_WRITTEN }))
      expect(swap.outcomeReason ?? UNMAPPED).toEqual(UNMAPPED)
    }
  })

  it('throws on a state production never wrote', () => {
    expect(() => swapFromAssetRfqRow(row({ state: NEVER_WRITTEN as never }))).toThrow(Unhandled)
  })
})
