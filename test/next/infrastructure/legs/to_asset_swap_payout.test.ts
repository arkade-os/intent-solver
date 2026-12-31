import { Fill, FillKind, TransferKind } from '@arkade-os/solver-next/ports/leg.js'
import { describe, expect, it } from 'vitest'
import { SwapContractDepositGone, SwapContractFillNotSent } from '@arkade-os/solver-next/domain/shared/error.js'
import { Reason } from '@arkade-os/solver-next/domain/shared/reason.js'
import { swapFromAssetRfqRow } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import { ToAssetSwapPayout } from '@arkade-os/solver-next/infrastructure/legs/to_asset_swap_payout.js'
import type { FillPhase, SwapContract } from '@arkade-os/solver-next/ports/arkade.js'
import { ref, t } from '../../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const NOW = 1_800_000_000
const VALID_UNTIL = NOW + 30
const ASSET = `${'aa'.repeat(32)}0100`

const OFFER: SwapContract = {
  id: SwapId.of('swap-1'),
  outputScript: OutputScript.of('5120dd'),
  depositAssetId: null,
  depositAmount: 10_000n,
  payoutAssetId: ASSET,
  payoutAmount: 25_000n,
  deposit: { txid: Txid.of('dep'), vout: 1 },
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
  readonly isSubmitting?: boolean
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
        return Txid.of('fill-tx')
      },
    },
    {
      startSubmitting: async () => (said.push('submitting'), !world.isSubmitting),
      backToSelecting: async () => void said.push('selecting again'),
    },
    () => t(times.length > 1 ? times.shift()! : times[0]!),
  )
  return { leg, said }
}

describe('paying the client inside the transaction that takes their deposit', () => {
  it('moves to submitting before it sends, and calls the fill final', async () => {
    const { leg, said } = legIn()
    expect(await leg.fill(filling())).toEqual(Fill.final(ref('fill-tx')))
    expect(said).toEqual(['submitting', 'sent for swap-1'])
  })

  it('sends nothing once the quote has run out, and does not touch the phase', async () => {
    const { leg, said } = legIn({ clock: [VALID_UNTIL + 1] })
    expect((await leg.fill(filling())).kind).toBe(FillKind.Deferred)
    expect(said).toEqual([])
  })

  it('still sends in the last second of the quote', async () => {
    const { leg, said } = legIn({ clock: [VALID_UNTIL] })
    await leg.fill(filling())
    expect(said.at(-1)).toBe('sent for swap-1')
  })

  it('goes back to selecting and sends nothing when the quote ran out on the way to submitting', async () => {
    const { leg, said } = legIn({ clock: [VALID_UNTIL, VALID_UNTIL + 1] })
    expect((await leg.fill(filling())).kind).toBe(FillKind.Deferred)
    expect(said).toEqual(['submitting', 'selecting again'])
  })

  it('sends nothing while another pass is submitting', async () => {
    const { leg, said } = legIn({ isSubmitting: true })
    expect((await leg.fill(filling())).kind).toBe(FillKind.Deferred)
    expect(said).toEqual(['submitting'])
  })

  it('passes on that nothing was sent, as the rail said it', async () => {
    const gone = new SwapContractDepositGone('the deposit is spent')
    expect(await legIn({ fail: gone }).leg.fill(filling())).toEqual(Fill.notSent('the deposit is spent'))
  })

  it('blocks the fill on any other failure: it may have left', async () => {
    expect(await legIn({ fail: new Error('arkd timed out') }).leg.fill(filling())).toEqual(
      Fill.blocked(Reason.unexpectedError('arkd timed out')),
    )
  })
})

describe('a payment once made', () => {
  it('is never taken back', async () => {
    expect((await legIn().leg.refund()).kind).toBe(TransferKind.NotSent)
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
