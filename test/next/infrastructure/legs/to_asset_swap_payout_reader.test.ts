import { describe, expect, it } from 'vitest'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { ToAssetSwapPayoutReader } from '@arkade-os/solver-next/infrastructure/legs/to_asset_swap_payout_reader.js'
import { swapFromAssetRfqRow } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import type { FillPhase, SwapContract } from '@arkade-os/solver-next/ports/arkade.js'
import { t } from '../../domain/support.js'

const NOW = 1_800_000_000
const ASSET = `${'aa'.repeat(32)}0100`
const PAYOUT = 25_000n

const OFFER: SwapContract = {
  id: 'swap-1',
  pkScript: '5120dd',
  depositAssetId: null,
  depositAmount: 10_000n,
  payoutAssetId: ASSET,
  payoutAmount: PAYOUT,
  deposit: { txid: 'dep', vout: 1 },
  fillPhase: null,
}

const see = async (
  state: 'funded' | 'filling' | 'filled',
  held: ReadonlyMap<string | null, bigint>,
  fillPhase: FillPhase | null = null,
  offer = OFFER,
) => {
  let asked = 0
  const leg = new ToAssetSwapPayoutReader(
    { of: async () => ({ ...offer, fillPhase }) },
    {
      available: async () => {
        asked += 1
        return held
      },
    },
  )
  const swap = swapFromAssetRfqRow({
    id: offer.id,
    state,
    fillPhase,
    updatedAt: NOW - 10,
    rfqId: 'rfq-1',
    fromAssetId: offer.depositAssetId,
    fromAmount: offer.depositAmount,
    fromFlatFee: null,
    toAssetId: offer.payoutAssetId,
    toAmount: offer.payoutAmount,
    validUntil: NOW + 30,
    depositTxid: 'dep',
    depositVout: 1,
    fillTxid: null,
    failureReason: null,
    contractVersion: null,
  })
  return { seen: await leg.observe(swap, t(NOW)), asked }
}

describe('a payment not yet made', () => {
  it('is pending while we hold the payout, and needs the deposit no later than now', async () => {
    expect((await see('funded', new Map([[ASSET, PAYOUT]]))).seen).toEqual({
      state: 'pending',
      refundOpensAt: t(NOW),
      wasNotSent: false,
      canResend: false,
    })
  })

  it('is unusable while we hold less, of that asset and no other', async () => {
    const short = { state: 'unusable', reason: Reason.insufficientInventory(24_999n, 25_000n), wasNotSent: false }
    expect((await see('funded', new Map([[ASSET, PAYOUT - 1n]]))).seen).toEqual(short)
    const none = { ...short, reason: Reason.insufficientInventory(0n, 25_000n) }
    expect((await see('funded', new Map([[null, PAYOUT]]))).seen).toEqual(none)
  })

  it('counts a payout in sats under no asset id', async () => {
    const forSats = { ...OFFER, depositAssetId: ASSET, payoutAssetId: null }
    expect((await see('funded', new Map([[null, PAYOUT]]), null, forSats)).seen.state).toBe('pending')
    expect((await see('funded', new Map([[ASSET, PAYOUT]]), null, forSats)).seen.state).toBe('unusable')
  })
})

describe('a payment begun and not on record as made', () => {
  const HELD = new Map([[ASSET, PAYOUT]])

  it('is certain never to have left while its inputs were still being chosen', async () => {
    expect(await see('filling', HELD, 'selecting')).toEqual({
      seen: { state: 'pending', wasNotSent: true, canResend: false },
      asked: 0,
    })
  })

  it.each(['submitting', null] as const)('cannot be told once it may have been sent (phase %s)', async (phase) => {
    expect(await see('filling', HELD, phase)).toEqual({ seen: { state: 'unknown' }, asked: 0 })
  })

  it('is not read once it is made', async () => {
    expect(await see('filled', HELD)).toEqual({ seen: { state: 'unknown' }, asked: 0 })
  })
})
