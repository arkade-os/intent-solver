import { describe, expect, it } from 'vitest'
import {
  FillBlocked,
  FillDeferred,
  SwapContractDepositGone,
  SwapContractFillNotSent,
} from '@arkade-os/solver-next/domain/shared/error.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { swapFromAssetRfqRow } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import { ToAssetSwapPayout } from '@arkade-os/solver-next/infrastructure/legs/to_asset_swap_payout.js'
import type { FillPhase, SwapContract } from '@arkade-os/solver-next/ports/arkade.js'
import { Fill } from '@arkade-os/solver-next/ports/leg.js'
import { ref, t } from '../../domain/support.js'

const NOW = 1_800_000_000
const VALID_UNTIL = NOW + 30
const ASSET = `${'aa'.repeat(32)}0100`

const OFFER: SwapContract = {
  id: 'swap-1',
  pkScript: '5120dd',
  depositAssetId: null,
  depositAmount: 10_000n,
  payoutAssetId: ASSET,
  payoutAmount: 25_000n,
  deposit: { txid: 'dep', vout: 1 },
  fillPhase: 'selecting',
}

const filling = (fillPhase: FillPhase | null = 'selecting', fillTxid: string | null = null) =>
  swapFromAssetRfqRow({
    id: OFFER.id,
    state: 'filling',
    fillPhase,
    updatedAt: NOW - 10,
    rfqId: 'rfq-1',
    fromAssetId: null,
    fromAmount: OFFER.depositAmount,
    fromFlatFee: null,
    toAssetId: ASSET,
    toAmount: OFFER.payoutAmount,
    validUntil: VALID_UNTIL,
    depositTxid: 'dep',
    depositVout: 1,
    fillTxid,
    failureReason: null,
    contractVersion: null,
  })

interface World {
  /** The clock at each reading, in order; the last one stays. */
  readonly clock?: readonly number[]
  readonly isLatchHeld?: boolean
  readonly fail?: Error
  readonly fillPhase?: FillPhase | null
}

const legIn = (world: World = {}) => {
  const said: string[] = []
  const times = [...(world.clock ?? [NOW])]
  const leg = new ToAssetSwapPayout(
    { of: async () => ({ ...OFFER, fillPhase: world.fillPhase ?? OFFER.fillPhase }) },
    { available: async () => new Map() },
    {
      fill: async (offer, beforeSending) => {
        if (world.fail) {
          throw world.fail
        }
        if (!(await beforeSending())) {
          throw new SwapContractFillNotSent('stopped before sending')
        }
        said.push(`sent for ${offer.id}`)
        return 'fill-tx'
      },
    },
    {
      close: async () => (said.push('latch closed'), !world.isLatchHeld),
      reopen: async () => void said.push('latch reopened'),
    },
    () => t(times.length > 1 ? times.shift()! : times[0]!),
  )
  return { leg, said }
}

describe('paying the client inside the transaction that takes their deposit', () => {
  it('closes the latch before it sends, and calls the fill final', async () => {
    const { leg, said } = legIn()
    expect(await leg.fill(filling())).toEqual(Fill.final(ref('fill-tx')))
    expect(said).toEqual(['latch closed', 'sent for swap-1'])
  })

  it('sends nothing once the quote has run out, and does not touch the latch', async () => {
    const { leg, said } = legIn({ clock: [VALID_UNTIL + 1] })
    await expect(leg.fill(filling())).rejects.toBeInstanceOf(FillDeferred)
    expect(said).toEqual([])
  })

  it('still sends in the last second of the quote', async () => {
    const { leg, said } = legIn({ clock: [VALID_UNTIL] })
    await leg.fill(filling())
    expect(said.at(-1)).toBe('sent for swap-1')
  })

  it('reopens the latch and sends nothing when the quote ran out while the latch was being closed', async () => {
    const { leg, said } = legIn({ clock: [VALID_UNTIL, VALID_UNTIL + 1] })
    await expect(leg.fill(filling())).rejects.toBeInstanceOf(FillDeferred)
    expect(said).toEqual(['latch closed', 'latch reopened'])
  })

  it('sends nothing while another pass holds the latch', async () => {
    const { leg, said } = legIn({ isLatchHeld: true })
    await expect(leg.fill(filling())).rejects.toBeInstanceOf(FillDeferred)
    expect(said).toEqual(['latch closed'])
  })

  it('passes on that nothing was sent, as the rail said it', async () => {
    const gone = new SwapContractDepositGone('the deposit is spent')
    await expect(legIn({ fail: gone }).leg.fill(filling())).rejects.toBe(gone)
  })

  it('blocks the fill on any other failure: it may have left', async () => {
    const blocked = await legIn({ fail: new Error('arkd timed out') })
      .leg.fill(filling())
      .catch((error: unknown) => error)
    expect(blocked).toBeInstanceOf(FillBlocked)
    expect((blocked as FillBlocked).reason).toEqual(Reason.unexpectedError('arkd timed out'))
  })
})

describe('a payment once made', () => {
  it('is never taken back', async () => {
    expect(await legIn().leg.refund()).toBeNull()
  })

  it.each([
    ['submitting', null, true],
    ['submitting', 'fill-tx', false],
    ['selecting', null, false],
    [null, null, false],
  ] as const)('may be out with no record of it only once submitting (phase %s, fill %s)', async (phase, txid, may) => {
    const { leg } = legIn({ fillPhase: phase })
    expect(await leg.hasUnrecordedFill(filling(phase, txid))).toBe(may)
  })
})
