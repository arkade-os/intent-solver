/**
 * The guards on the RFQ route's spend.
 *
 * Every one of them is a way the row and the chain can disagree, and none is
 * reachable through the orchestrator alone — they are tripwires on someone
 * else's deposit, not error handling. A throw leaves the row `stuck`, which is
 * what a disagreement needs.
 *
 * `fulfill` is injected, so what is exercised here is the decision to spend
 * rather than the spend.
 */
import { describe, it, expect, vi } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { offerExitDelay, offerScriptFrom } from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import {
  RFQ_ASSET_SWAP_V2,
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { quotedOfferSettleFor, type QuotedOfferIntent } from '@arkade-os/solver-arkade/arkade/quotedOfferSettle.js'
import type { OfferOutpoint } from '@arkade-os/solver-arkade/arkade/offerOutpoints.js'
import { OfferNotSubmittedError, type fulfillOffer } from '@arkade-os/solver-arkade/arkade/offerFulfill.js'

const xonly = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
const TAKER = xonly(5)
const derivation = {
  serverPubkey: xonly(2),
  emulatorPubkey: xonly(4),
  hrp: 'tark',
  exitDelay: offerExitDelay(605_184),
  taker: TAKER,
}
const USDA = '11'.repeat(34)
const EURA = '22'.repeat(34)
const MAKER_SCRIPT = '5120' + 'cc'.repeat(32)
const MAKER_KEY = hex.encode(xonly(3))
const TXID = 'a'.repeat(64)

/** A BTC deposit buying the asset — the direction the e2e drives. */
const intent = (over: Partial<QuotedOfferIntent> = {}): QuotedOfferIntent => {
  const base = {
    id: 'row-1',
    rfqId: 'f'.repeat(64),
    fromAssetId: null,
    fromAmount: 20_000n,
    toAssetId: USDA,
    toAmount: 19_900n,
    makerPkScript: MAKER_SCRIPT,
    makerPublicKey: MAKER_KEY,
    depositTxid: TXID,
    depositVout: 1,
    contractVersion: null,
    ...over,
  }
  const derived = offerScriptFrom(derivation)(
    {
      rfqId: base.rfqId,
      wantAmount: base.toAmount,
      wantAssetId: base.toAssetId,
      offerAssetId: base.fromAssetId,
      makerPkScript: base.makerPkScript,
      makerPublicKey: base.makerPublicKey,
      emulatorPubkey: base.emulatorPubkey,
    },
    base.contractVersion ?? undefined,
  )
  return { offerPkScript: derived.pkScript, ...base }
}

const funded = (over: Partial<OfferOutpoint> = {}): OfferOutpoint => ({
  txid: TXID,
  vout: 1,
  sats: 20_000n,
  assets: [],
  ...over,
})

const settleWith = (
  outpoints: OfferOutpoint[],
  // Typed from the real function: an untyped `vi.fn` infers `[]` for its call
  // tuple, so every argument assertion below silently checks nothing.
  fulfill = vi.fn<typeof fulfillOffer>(async () => 'fill'.padEnd(64, '0')),
) => ({
  fulfill,
  settle: quotedOfferSettleFor({
    ctx: { dustSats: 330n, vtxoMinSats: 1_000n } as never,
    emulatorUrl: 'http://emulator.test',
    derivation,
    outpointsAt: async () => outpoints,
    fulfill,
  }),
})

describe('quotedOfferSettleFor', () => {
  it.each(['recycle', 'recycle_receiver'] as const)(
    'refuses persisted %s terms before reading or spending an outpoint',
    async (mode) => {
      const outpointsAt = vi.fn(async () => [funded()])
      const fulfill = vi.fn<typeof fulfillOffer>(async () => 'fill'.padEnd(64, '0'))
      const settle = quotedOfferSettleFor({
        ctx: {} as never,
        emulatorUrl: 'http://emulator.test',
        derivation,
        outpointsAt,
        fulfill,
      })
      await expect(settle({ ...intent(), carrierTerms: { mode } })).rejects.toThrow(`${mode} settlement`)
      expect(outpointsAt).not.toHaveBeenCalled()
      expect(fulfill).not.toHaveBeenCalled()
    },
  )

  it('keeps persisted purchase terms on direct settlement', async () => {
    const { settle, fulfill } = settleWith([funded()])
    await settle({ ...intent(), carrierTerms: { mode: 'purchase' } })
    expect(fulfill).toHaveBeenCalledOnce()
  })

  it('spends the outpoint the row recorded, at the value the chain reports', async () => {
    const { settle, fulfill } = settleWith([funded({ vout: 0, sats: 999n }), funded()])
    await settle(intent())
    expect(fulfill).toHaveBeenCalledWith(
      expect.anything(),
      'http://emulator.test',
      expect.anything(),
      {
        txid: TXID,
        vout: 1,
        value: 20_000,
        assetAmount: undefined,
      },
      { parent: { kind: 'rfq', id: 'row-1' } },
    )
  })

  it('forwards the submission latch, which is what keeps a walk-back sound', async () => {
    const { settle, fulfill } = settleWith([funded()])
    const options = { markSubmitting: async () => true }
    await settle(intent(), options)
    expect(fulfill.mock.calls[0]![4]).toEqual({ ...options, parent: { kind: 'rfq', id: 'row-1' } })
  })

  it('hands `fulfill` an offer whose script is the DERIVED one', async () => {
    const { settle, fulfill } = settleWith([funded()])
    const row = intent()
    await settle(row)
    expect(hex.encode(fulfill.mock.calls[0]![2].swapPkScript)).toBe(row.offerPkScript)
  })

  it.each([RFQ_ASSET_SWAP_V2, RFQ_ASSET_SWAP_DIRECTED])(
    're-derives a %s offer with the recorded co-signer key',
    async (contractVersion) => {
      const operator = hex.encode(xonly(6))
      const cases = [
        [intent({ contractVersion, emulatorPubkey: operator }), operator],
        [intent({ contractVersion, emulatorPubkey: null }), hex.encode(derivation.emulatorPubkey)],
      ] as const
      for (const [row, key] of cases) {
        const { settle, fulfill } = settleWith([funded()])
        await settle(row)
        expect(hex.encode(fulfill.mock.calls[0]![2].emulatorPubkey)).toBe(key)
        expect(hex.encode(fulfill.mock.calls[0]![2].swapPkScript)).toBe(row.offerPkScript)
      }
      expect(cases[0][0].offerPkScript).not.toBe(cases[1][0].offerPkScript)
    },
  )

  it('returns whatever txid the fill landed as', async () => {
    const { settle } = settleWith(
      [funded()],
      vi.fn(async () => 'c'.repeat(64)),
    )
    expect(await settle(intent())).toBe('c'.repeat(64))
  })

  it('refuses a row that records no deposit outpoint', async () => {
    const { settle, fulfill } = settleWith([funded()])
    await expect(settle(intent({ depositTxid: null }))).rejects.toThrow(/records no deposit outpoint/)
    await expect(settle(intent({ depositVout: null }))).rejects.toThrow(/records no deposit outpoint/)
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('refuses when the row terms no longer derive its own offer script', async () => {
    // A hand-edited row, or a rotated emulator key. Spending the recorded
    // script would spend a covenant these terms do not open.
    const { settle, fulfill } = settleWith([funded()])
    await expect(settle({ ...intent(), offerPkScript: '5120' + 'ee'.repeat(32) })).rejects.toThrow(
      /derive .*, not the offer script/,
    )
    expect(fulfill).not.toHaveBeenCalled()
  })

  it.each([
    ['directed with nonce', RFQ_ASSET_SWAP_DIRECTED_NONCE],
    ['single-key directed with nonce', RFQ_ASSET_SWAP_DIRECTED_NONCE_V2],
    ['directed', RFQ_ASSET_SWAP_DIRECTED],
    ['v2', RFQ_ASSET_SWAP_V2],
    ['NULL (baseline)', null],
  ])('settles a %s row on the tree its version derives', async (_label, contractVersion) => {
    const { settle, fulfill } = settleWith([funded()])
    const row = intent({ contractVersion })
    await settle(row)
    expect(hex.encode(fulfill.mock.calls[0]![2].swapPkScript)).toBe(row.offerPkScript)
  })

  it('names the taker on a directed offer only', async () => {
    const { settle, fulfill } = settleWith([funded()])
    await settle(intent({ contractVersion: RFQ_ASSET_SWAP_DIRECTED }))
    await settle(intent({ contractVersion: RFQ_ASSET_SWAP_V2 }))
    expect(fulfill.mock.calls[0]![2].taker).toEqual(TAKER)
    expect(fulfill.mock.calls[1]![2].taker).toBeUndefined()
  })

  it('refuses to fill a different RFQ at the same terms', async () => {
    const { settle, fulfill } = settleWith([funded()])
    const row = intent({ contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE })
    await expect(settle({ ...row, rfqId: 'e'.repeat(64) })).rejects.toThrow(/derive .*, not the offer script/)
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('refuses a stored asset-swap-v3 row as unsupported, before reading the chain', async () => {
    const outpointsAt = vi.fn(async () => [funded()])
    const fulfill = vi.fn<typeof fulfillOffer>(async () => 'fill'.padEnd(64, '0'))
    const settle = quotedOfferSettleFor({ ctx: {} as never, emulatorUrl: '', derivation, outpointsAt, fulfill })
    await expect(settle({ ...intent(), contractVersion: 'asset-swap-v3' })).rejects.toThrow(
      /unsupported contract version asset-swap-v3/,
    )
    expect(outpointsAt).not.toHaveBeenCalled()
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('refuses a directed row quoted under a taker key this solver no longer holds', async () => {
    const fulfill = vi.fn<typeof fulfillOffer>(async () => 'fill'.padEnd(64, '0'))
    const rotated = quotedOfferSettleFor({
      ctx: {} as never,
      emulatorUrl: 'http://emulator.test',
      derivation: { ...derivation, taker: xonly(6) },
      outpointsAt: async () => [funded()],
      fulfill,
    })
    await expect(rotated(intent({ contractVersion: RFQ_ASSET_SWAP_DIRECTED }))).rejects.toThrow(
      /derive .*, not the offer script/,
    )
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('derives a directed row at a different script than a v2 one', () => {
    expect(intent({ contractVersion: RFQ_ASSET_SWAP_DIRECTED }).offerPkScript).not.toBe(intent().offerPkScript)
  })

  it('refuses a row whose stored script does not match its stored version', async () => {
    const { settle, fulfill } = settleWith([funded()])
    const directedScript = intent({ contractVersion: RFQ_ASSET_SWAP_DIRECTED }).offerPkScript
    await expect(settle({ ...intent(), offerPkScript: directedScript })).rejects.toThrow(
      /derive .*, not the offer script/,
    )
    await expect(settle({ ...intent(), contractVersion: RFQ_ASSET_SWAP_DIRECTED })).rejects.toThrow(
      /derive .*, not the offer script/,
    )
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('refuses when the recorded outpoint is no longer live', async () => {
    const { settle, fulfill } = settleWith([funded({ vout: 4 })])
    await expect(settle(intent())).rejects.toThrow(/is no longer live at/)
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('types that refusal as unsubmitted, so a lost race walks back instead of paging', async () => {
    const { settle } = settleWith([funded({ vout: 4 })])
    const error = await settle(intent()).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(OfferNotSubmittedError)
  })

  it('never falls back to another outpoint at the same script', async () => {
    // Identical terms compile to one address, so a second deposit can land
    // beside the one the fill decision was made about. Spending it would be
    // paying the quoted payout against money nobody evaluated.
    const { settle, fulfill } = settleWith([funded({ txid: 'b'.repeat(64), sats: 10n ** 6n })])
    await expect(settle(intent())).rejects.toThrow(/is no longer live at/)
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('refuses an outpoint holding less than the quote was priced against', async () => {
    const { settle, fulfill } = settleWith([funded({ sats: 19_999n })])
    await expect(settle(intent())).rejects.toThrow(/holds 19999 of the deposit leg/)
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('spends an outpoint holding MORE, which only ever favours the solver', async () => {
    const { settle, fulfill } = settleWith([funded({ sats: 25_000n })])
    await settle(intent())
    expect(fulfill.mock.calls[0]![3].value).toBe(25_000)
  })
})

describe('an asset DEPOSIT, where the packet declares what vin 0 carries', () => {
  const assetIntent = () => intent({ fromAssetId: USDA, fromAmount: 500n, toAssetId: null, toAmount: 20_000n })
  const carrying = (amount: bigint) => funded({ sats: 330n, assets: [{ assetId: USDA, amount }] })

  it('declares what the outpoint holds, not what was quoted', async () => {
    // Under-declaring leaves the surplus unaccounted for on an input the packet
    // must describe completely; `buildAssetPacket` routes the remainder back to
    // this solver.
    const { settle, fulfill } = settleWith([carrying(700n)])
    await settle(assetIntent())
    expect(fulfill.mock.calls[0]![3].assetAmount).toBe(700n)
  })

  it('refuses when the asset leg is short, even with the sats value intact', async () => {
    const { settle, fulfill } = settleWith([carrying(499n)])
    await expect(settle(assetIntent())).rejects.toThrow(/holds 499 of the deposit leg/)
    expect(fulfill).not.toHaveBeenCalled()
  })

  it('reads the asset the row names, not any asset on the outpoint', async () => {
    const other = funded({ sats: 330n, assets: [{ assetId: '22'.repeat(34), amount: 10n ** 9n }] })
    const { settle } = settleWith([other])
    await expect(settle(assetIntent())).rejects.toThrow(/holds 0 of the deposit leg/)
  })
})

describe('a quote exchanging two assets', () => {
  const row = intent({ fromAssetId: EURA, fromAmount: 500n, contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE })
  const carrying = (amount: bigint) => funded({ sats: 330n, assets: [{ assetId: EURA, amount }] })

  it('settles the exact deposit against an offer that encodes the payout asset', async () => {
    const { settle, fulfill } = settleWith([carrying(500n)])
    await settle(row)
    const offer = fulfill.mock.calls[0]![2]
    expect(offer.wantAsset?.toString()).toBe(USDA)
    expect(offer.offerAsset).toBeUndefined()
    expect(offer.nonce).toBeDefined()
    expect(fulfill.mock.calls[0]![4]).toEqual({ minAssetOutputSats: 1_000n, parent: { kind: 'rfq', id: row.id } })
  })

  it('settles a single-key row on its own tree, not the nonce one', async () => {
    const singleKey = intent({ fromAssetId: EURA, fromAmount: 500n, contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 })
    const { settle, fulfill } = settleWith([carrying(500n)])
    await settle(singleKey)
    expect(hex.encode(fulfill.mock.calls[0]![2].swapPkScript)).toBe(singleKey.offerPkScript)
    expect(singleKey.offerPkScript).not.toBe(row.offerPkScript)
  })

  it.each([
    carrying(499n),
    carrying(501n),
    funded({ sats: 330n, assets: [{ assetId: USDA, amount: 500n }] }),
    funded({ sats: 330n, assets: [...carrying(500n).assets, { assetId: USDA, amount: 1n }] }),
  ])('refuses a deposit with non-quoted assets or amounts', async (deposit) => {
    const { settle, fulfill } = settleWith([deposit])
    await expect(settle(row)).rejects.toThrow(/does not match the quoted asset deposit/)
    expect(fulfill).not.toHaveBeenCalled()
  })
})
