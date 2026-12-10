import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MultisigTapscript, VtxoScript } from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { buildOfferFillPlan } from '@arkade-os/swap'
import { createCarrierFillRebuilder } from '@arkade-os/solver-app/ops/assetRfqTaxiRebuild.js'
import type { CarrierFillRebuildRequest } from '@arkade-os/solver-app/ops/assetRfqTaxiSettle.js'

vi.mock('@arkade-os/swap', async (load) => ({
  ...(await load<typeof import('@arkade-os/swap')>()),
  buildOfferFillPlan: vi.fn(async () => {
    throw new Error('planner reached')
  }),
}))

const leaf = (seed: number) =>
  MultisigTapscript.encode({ pubkeys: [schnorr.getPublicKey(new Uint8Array(32).fill(seed))] }).script
const tree = new VtxoScript([leaf(2), leaf(3)])
const txid = 'ab'.repeat(32)
const DEPOSIT = 'cd'.repeat(32)
const request = (spendLeaf: string): CarrierFillRebuildRequest =>
  ({
    row: { id: 'leaf-check', depositTxid: DEPOSIT, depositVout: 2 },
    physicalSats: 1n,
    contributionSats: 1n,
    maxFareSats: 0n,
    inputs: [],
    quote: {
      descriptor: { physicalSats: 1n },
      params: { topup: 1n },
      quote: {
        fare: { currency: 'sats', units: '0' },
        operatorScript: hex.encode(tree.pkScript),
        operatorInputs: [{ txid, vout: 3, value: '10', tapTree: hex.encode(tree.encode()), spendLeaf }],
      },
    },
  }) as unknown as CarrierFillRebuildRequest

beforeEach(() => vi.clearAllMocks())

describe('Taxi funding spend-leaf admission', () => {
  it('names the outpoint and missing leaf before invoking the planner', async () => {
    const rebuild = createCarrierFillRebuilder({ wallet: {} as never, operatorUrl: 'http://unused' })
    await expect(rebuild(request('51'))).rejects.toThrow(`Taxi input ${txid}:3 spend leaf 51 is not in its tap tree`)
    expect(buildOfferFillPlan).not.toHaveBeenCalled()
  })

  it('passes the requested tapleaf to the planner, not the first one', async () => {
    const rebuild = createCarrierFillRebuilder({ wallet: {} as never, operatorUrl: 'http://unused' })
    const second = hex.encode(tree.scripts[1]!)
    await expect(rebuild(request(second))).rejects.toThrow('planner reached')
    expect(buildOfferFillPlan).toHaveBeenCalledOnce()
    expect(vi.mocked(buildOfferFillPlan).mock.calls[0]![3]?.sponsor?.fund[0]?.tapLeafScript).toEqual(
      tree.findLeaf(second),
    )
    // The planner resolves the deposit by outpoint, so the row's own must reach it.
    expect(vi.mocked(buildOfferFillPlan).mock.calls[0]![3]?.fundingOutpoint).toEqual({ txid: DEPOSIT, vout: 2 })
  })
})
