/**
 * The guards on the fill, and the asset packet's two ordering rules.
 *
 * The transaction construction is NOT covered here — mocking a way through it
 * would assert that covenant code "works" on the strength of the mock.
 * `test/e2e/assetOffer.e2e.test.ts` settles a real offer instead.
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { fillOffer, offerVtxoScript, type Offer } from '@arkade-os/swap/protocol'
import { schnorr } from '@noble/curves/secp256k1.js'
import { base64, hex } from '@scure/base'
import { ArkAddress, asset, buildOffchainTx, CSVMultisigTapscript, MultisigTapscript, VtxoScript } from '@arkade-os/sdk'
import {
  fulfillOffer,
  ASSET_CARRIER_SATS,
  makerScriptHex,
  OfferNotSubmittedError,
  OfferSubmitRejectedError,
} from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { DirectFillAttempts, type DirectFillAttempt } from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import { sqliteExecutor, type ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'

vi.mock('@arkade-os/swap/protocol', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-os/swap/protocol')>()),
  fillOffer: vi.fn(),
}))

const xonly = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
const SERVER = xonly(2)
const ASSET_ID = '41bcbb06921a0e9f6fe4f1b003b878cbb43d9ca3f6d14cab7940090458765a390000'
const ASSET_ID_B = '7cfc24fc9b275633780502ba8d7bf8431501b52246856df8d402e4bc9627ebc90000'

const terms = {
  wantAmount: 1_000n,
  wantAsset: undefined as unknown,
  offerAsset: undefined as unknown,
  makerPkScript: new Uint8Array(34).fill(0xcc),
  makerPublicKey: xonly(3),
  emulatorPubkey: xonly(4),
}
const offerWith = (over: Record<string, unknown> = {}): Offer => ({ ...terms, ...over }) as unknown as Offer
const honest = offerVtxoScript(offerWith({ swapPkScript: new Uint8Array(34) }), SERVER).pkScript

/** Only what the guards reach before any network call. */
const ctx = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): ArkadeContext =>
  ({
    reservations: createReservationLedger(),
    dustSats: 330n,
    wallet: {
      arkServerPublicKey: SERVER,
      arkProvider: { getInfo: async () => ({ signerPubkey: hex.encode(SERVER) }) },
      getVtxos: async () => [],
      getSpendableVtxos: async () => [],
      getAddress: async () => 'tark1nobody',
      ...over,
    },
    ...extra,
  }) as unknown as ArkadeContext

const deposit = { txid: 'a'.repeat(64), vout: 0, value: 900 }

const coin = { txid: 'b'.repeat(64), vout: 0, value: 100_000 }

const refusalOf = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  )

describe('fulfillOffer refuses before it spends', () => {
  it('aborts on an offer whose script does not match its terms (§ 5.1)', async () => {
    // Re-checked here rather than trusted from the caller: this is the function
    // that spends, and the MUST is about fulfillment.
    await expect(
      fulfillOffer(ctx(), 'http://emulator.test', offerWith({ swapPkScript: new Uint8Array(34).fill(0xab) }), deposit),
    ).rejects.toThrow(/offer inconsistency/)
  })

  it('aborts when the terms were changed under an honest script', async () => {
    await expect(
      fulfillOffer(ctx(), 'http://emulator.test', offerWith({ wantAmount: 9_000n, swapPkScript: honest }), deposit),
    ).rejects.toThrow(/offer inconsistency/)
  })

  it('refuses an offer naming an asset on both legs', async () => {
    // § 2.1: exactly one leg names an asset. Both is malformed, and guessing
    // which one the covenant meant is not a decision to make while spending.
    const both = offerWith({
      wantAsset: asset.AssetId.fromString(ASSET_ID),
      offerAsset: asset.AssetId.fromString(ASSET_ID_B),
    })
    const consistent = offerVtxoScript(both, SERVER).pkScript
    await expect(
      fulfillOffer(ctx(), 'http://emulator.test', offerWith({ ...both, swapPkScript: consistent }), deposit),
    ).rejects.toThrow(/exactly one leg/)
  })

  it('refuses when no coin can pay the maker', async () => {
    await expect(
      fulfillOffer(ctx(), 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    ).rejects.toThrow(/no spendable coins/)
  })

  it('will not fund a fill out of a coin the spending gate withholds', async () => {
    const withheld = ctx({ getVtxos: async () => [coin], getSpendableVtxos: async () => [] })
    await expect(
      fulfillOffer(withheld, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    ).rejects.toThrow(/no spendable coins/)
  })

  it('and takes that same coin once the gate reports it spendable', async () => {
    const offered = ctx({ getVtxos: async () => [], getSpendableVtxos: async () => [coin] })
    const message = await refusalOf(
      fulfillOffer(offered, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    )
    expect(message).not.toMatch(/no spendable coins/)
  })

  it('does not spend a coin a funding has already pinned', async () => {
    const reservations = createReservationLedger()
    reservations.reserve([coin])
    const pinned = ctx({ getSpendableVtxos: async () => [coin] }, { reservations })
    await expect(
      fulfillOffer(pinned, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    ).rejects.toThrow(/no spendable coins/)
  })

  it('pins the coins it funds the fill with, and releases them afterwards', async () => {
    const release = vi.fn()
    const reserve = vi.fn((_: readonly unknown[]) => release)
    const reservations = { reserve, reserved: () => new Set<string>() }
    const spending = ctx({ getSpendableVtxos: async () => [coin] }, { reservations })
    // The stub offer cannot be encoded, so the fill throws inside the try and the release comes from the finally.
    await refusalOf(fulfillOffer(spending, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit))
    expect(reserve).toHaveBeenCalledTimes(1)
    expect(reserve).toHaveBeenCalledWith([expect.objectContaining({ txid: coin.txid, vout: coin.vout })])
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('adds sats for asset change under a higher VTXO minimum', async () => {
    const tapTree = new VtxoScript([MultisigTapscript.encode({ pubkeys: [xonly(5), SERVER] }).script]).encode()
    const paying = { ...coin, value: 330, assets: [{ assetId: ASSET_ID, amount: 1_000n }], tapTree }
    const topUp = { ...coin, txid: 'c'.repeat(64), value: 670, tapTree }
    const reserve = vi.fn(() => () => {})
    const proceeds = new ArkAddress(SERVER, xonly(6), 'tark')
    const db = sqliteExecutor(':memory:')
    const directFills = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      'test',
      hex.encode(proceeds.pkScript),
    )
    const spending = ctx(
      { getSpendableVtxos: async () => [paying, topUp], getAddress: async () => proceeds.encode() },
      { reservations: { reserve, reserved: () => new Set<string>() }, directFills },
    )
    const offer = offerWith({ wantAsset: asset.AssetId.fromString(ASSET_ID) })
    offer.swapPkScript = offerVtxoScript(offer, SERVER).pkScript

    await expect(
      fulfillOffer(
        spending,
        'http://emulator.test',
        offer,
        { ...deposit, value: 1_000 },
        {
          minAssetOutputSats: 1_000n,
          markSubmitting: async () => false,
        },
      ),
    ).rejects.toThrow(/already holds the fill/)
    expect(reserve).toHaveBeenCalledWith([
      expect.objectContaining({ txid: paying.txid }),
      expect.objectContaining({ txid: topUp.txid }),
    ])
    db.close()
  })
})

describe('which refusals a caller may retry', () => {
  const pinnedCtx = () => {
    const reservations = createReservationLedger()
    reservations.reserve([coin])
    return ctx({ getSpendableVtxos: async () => [coin] }, { reservations })
  }

  it('types an empty float as provably unsubmitted', async () => {
    const error = await rejectionOf(
      fulfillOffer(ctx(), 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    )
    expect(error).toBeInstanceOf(OfferNotSubmittedError)
  })

  it('types a float another operation has pinned the same way', async () => {
    const error = await rejectionOf(
      fulfillOffer(pinnedCtx(), 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    )
    expect(error).toBeInstanceOf(OfferNotSubmittedError)
  })

  it('types an arkd it cannot ask for its signer keys as unsubmitted, before any coin is pinned', async () => {
    const reserve = vi.fn(() => () => {})
    const unreachable = ctx(
      {
        arkProvider: { getInfo: async () => Promise.reject(new Error('arkd unreachable')) },
        getSpendableVtxos: async () => [coin],
      },
      { reservations: { reserve, reserved: () => new Set<string>() } },
    )
    const error = await rejectionOf(
      fulfillOffer(unreachable, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    )
    expect(error).toBeInstanceOf(OfferNotSubmittedError)
    expect(reserve).not.toHaveBeenCalled()
  })

  it('leaves the § 5.1 abort untyped', async () => {
    const error = await rejectionOf(
      fulfillOffer(ctx(), 'http://emulator.test', offerWith({ swapPkScript: new Uint8Array(34).fill(0xab) }), deposit),
    )
    expect(error).not.toBeInstanceOf(OfferNotSubmittedError)
  })

  it('leaves the both-legs guard untyped', async () => {
    const both = offerWith({
      wantAsset: asset.AssetId.fromString(ASSET_ID),
      offerAsset: asset.AssetId.fromString(ASSET_ID_B),
    })
    const consistent = offerVtxoScript(both, SERVER).pkScript
    const error = await rejectionOf(
      fulfillOffer(ctx(), 'http://emulator.test', offerWith({ ...both, swapPkScript: consistent }), deposit),
    )
    expect(error).not.toBeInstanceOf(OfferNotSubmittedError)
  })

  it('leaves a failure raised AFTER the coins are reserved untyped', async () => {
    const reservations = { reserve: () => () => {}, reserved: () => new Set<string>() }
    const spending = ctx({ getSpendableVtxos: async () => [coin] }, { reservations })
    const error = await rejectionOf(
      fulfillOffer(spending, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit),
    )
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(OfferNotSubmittedError)
  })
})

/**
 * The journal around the submission, with `fillOffer`'s build replaced by the graph this
 * solver would have signed: what the covenant does with it is `test/e2e/assetOffer.e2e.test.ts`.
 */
describe('a fill whose journal write fails around the send', () => {
  const unroll = CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER] })
  const fundingTree = new VtxoScript([MultisigTapscript.encode({ pubkeys: [xonly(5), SERVER] }).script])
  const offerTree = offerVtxoScript(offerWith({ swapPkScript: new Uint8Array(34) }), SERVER)
  const proceeds = new ArkAddress(SERVER, xonly(6), 'tark')
  const fundingCoin = {
    ...coin,
    tapTree: fundingTree.encode(),
    forfeitTapLeafScript: fundingTree.leaves[0]!,
  }
  const graph = () => {
    const built = buildOffchainTx(
      [
        {
          txid: deposit.txid,
          vout: 0,
          value: deposit.value,
          tapLeafScript: offerTree.leaves[0]!,
          tapTree: offerTree.encode(),
        },
        {
          txid: fundingCoin.txid,
          vout: 0,
          value: fundingCoin.value,
          tapLeafScript: fundingTree.leaves[0]!,
          tapTree: fundingTree.encode(),
        },
      ],
      [{ script: proceeds.pkScript, amount: BigInt(deposit.value + fundingCoin.value) }],
      unroll,
    )
    return {
      arkTx: base64.encode(built.arkTx.toPSBT()),
      checkpoints: built.checkpoints.map((tx) => base64.encode(tx.toPSBT())),
    }
  }

  const filling = async (failWhen: (next: DirectFillAttempt) => boolean) => {
    const db = sqliteExecutor(':memory:')
    const directFills = await DirectFillAttempts.open(
      db,
      createReservationLedger(),
      'wallet',
      hex.encode(proceeds.pkScript),
    )
    const change = directFills.change.bind(directFills)
    vi.spyOn(directFills, 'change').mockImplementation(async (expected, next) => {
      // Commits first where the phase is reached: a write whose reply is lost still landed.
      if (failWhen(next) && next.phase === 'submitting') throw new Error('journal write failed')
      const committed = await change(expected, next)
      if (failWhen(next)) throw new Error('journal read-back failed')
      return committed
    })
    vi.mocked(fillOffer).mockImplementation(async (_wallet, _url, _binding, options) => {
      const signed = graph()
      await (
        options as { emulator: { submitTx: (arkTx: string, checkpoints: string[]) => Promise<unknown> } }
      ).emulator.submitTx(signed.arkTx, signed.checkpoints)
      return 'unreached'
    })
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            details: [
              {
                name: 'VTXO_ALREADY_SPENT',
                code: 6,
                metadata: { vtxo_outpoints: `[${fundingCoin.txid}:0]` },
              },
            ],
          }),
          { status: 400 },
        ),
    )
    const spending = ctx(
      { getSpendableVtxos: async () => [fundingCoin], getAddress: async () => proceeds.encode() },
      { directFills, operatorUrl: 'http://arkd.test' },
    )
    const error = await rejectionOf(
      fulfillOffer(spending, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit, {
        markSubmitting: async () => true,
      }),
    )
    return { error, directFills, db }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('types a write that never reached submitting as provably unsent', async () => {
    const { error, directFills, db } = await filling((next) => next.phase === 'submitting')
    expect(error).toBeInstanceOf(OfferNotSubmittedError)
    expect((await directFills.read(`standalone:${deposit.txid}:0`))?.phase).toBe('abandoned')
    expect(await directFills.list()).toEqual([])
    db.close()
  })

  it('keeps the typed rejection when its own journal write commits and then fails', async () => {
    const { error, directFills, db } = await filling((next) => next.phase === 'rejected')
    expect(error).toBeInstanceOf(OfferSubmitRejectedError)
    expect((error as OfferSubmitRejectedError).depositSpent).toBe(false)
    expect((await directFills.read('standalone:' + `${deposit.txid}:0`))?.phase).toBe('rejected')
    expect(await directFills.list()).toEqual([])
    db.close()
  })
})

describe('constants the covenant depends on', () => {
  it('carries the dust value an asset output[0] takes', () => {
    expect(ASSET_CARRIER_SATS).toBe(330n)
  })

  it('reports the maker script an offer pays', () => {
    expect(makerScriptHex(offerWith())).toBe('cc'.repeat(34))
  })
})
