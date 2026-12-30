import { describe, expect, it } from 'vitest'
import { RuleViolated } from '@arkade-os/solver-next/domain/shared/error.js'
import { Leg, LegState } from '@arkade-os/solver-next/domain/swap/leg.js'
import { swapFromAssetRfqRow } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import { FromAssetSwap } from '@arkade-os/solver-next/infrastructure/legs/from_asset_swap.js'
import type { Offer, OfferDeposit } from '@arkade-os/solver-next/ports/arkade.js'
import { t } from '../../domain/support.js'

const NOW = 1_800_000_000

const OFFER: Offer = {
  id: 'swap-1',
  pkScript: '5120dd',
  depositAssetId: null,
  depositAmount: 10_000n,
  payoutAssetId: `${'aa'.repeat(32)}0100`,
  payoutAmount: 25_000n,
  deposit: null,
  fillPhase: null,
}
const DEPOSIT: OfferDeposit = { txid: 'dep', vout: 1, sats: 10_000n, assets: [] }

const quoted = swapFromAssetRfqRow({
  id: OFFER.id,
  state: 'quoted',
  fillPhase: null,
  updatedAt: NOW - 10,
  rfqId: 'rfq-1',
  fromAssetId: null,
  fromAmount: OFFER.depositAmount,
  fromFlatFee: null,
  toAssetId: OFFER.payoutAssetId,
  toAmount: OFFER.payoutAmount,
  validUntil: NOW + 30,
  depositTxid: null,
  depositVout: null,
  fillTxid: null,
  failureReason: null,
  contractVersion: null,
})

const leg = new FromAssetSwap({ offer: async () => OFFER }, { at: async () => DEPOSIT })

describe('the deposit at an offer, as a leg that acts', () => {
  it('reads the deposit as its reader does', async () => {
    expect(await leg.observe(quoted, t(NOW))).toMatchObject({ state: 'locked', units: 10_000n, reference: 'dep:1' })
  })

  it('sends nothing of its own: the fill takes the deposit, and only the client can take it back', async () => {
    await expect(leg.settle(quoted)).rejects.toBeInstanceOf(RuleViolated)
    await expect(leg.refund(quoted)).rejects.toBeInstanceOf(RuleViolated)
    await expect(leg.closeDeposit()).resolves.toBeUndefined()
  })

  it('is never asked to hand a deposit back: the leg cannot enter refunding', () => {
    const offer = { side: 'from', contract: 'asset_swap' } as const
    expect(Leg.canTransition(offer, LegState.Locked, LegState.Refunding)).toBe(false)
  })
})
