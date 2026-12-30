/**
 * The guards on the fill, and the asset packet's two ordering rules.
 *
 * The transaction construction is NOT covered here — mocking a way through it
 * would assert that covenant code "works" on the strength of the mock.
 * `test/e2e/assetOffer.e2e.test.ts` settles a real offer instead.
 */
import { afterEach, describe, it, expect, onTestFinished, vi } from 'vitest'
import { fillOffer, offerVtxoScript, type Offer } from '@arkade-os/swap/protocol'
import { schnorr } from '@noble/curves/secp256k1.js'
import { base64, hex } from '@scure/base'
import { ArkAddress, asset, buildOffchainTx, CSVMultisigTapscript, MultisigTapscript, VtxoScript } from '@arkade-os/sdk'
import {
  fulfillOffer,
  ASSET_CARRIER_SATS,
  DIRECT_FILL_SEND_TIMEOUT_MS,
  makerScriptHex,
  offerInventoryFor,
  OfferNotSubmittedError,
  OfferSubmitRejectedError,
} from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { DirectFillAttempts, type DirectFillAttempt } from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import { sqliteExecutor, type ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { OfferFillStore } from '@arkade-os/solver-corridors/db/offerFills.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { OFFER_CONTRACT_V1 } from '@arkade-os/solver-core/core/offerContract.js'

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

  it('refuses to fund a fill from an asset coin claimed by an unresolved withdrawal', async () => {
    const held = { ...coin, assets: [{ assetId: ASSET_ID, amount: 1_000n }] }
    const spending = ctx({ getSpendableVtxos: async () => [held] })
    spending.pendingWithdrawalInputs = async () => new Set([`${held.txid}:${held.vout}`])
    expect(await offerInventoryFor(spending)).toEqual(new Map([[null, 0n]]))
    const offer = offerWith({ wantAsset: asset.AssetId.fromString(ASSET_ID) })
    offer.swapPkScript = offerVtxoScript(offer, SERVER).pkScript
    await expect(fulfillOffer(spending, 'http://emulator.test', offer, deposit)).rejects.toThrow(/no spendable coins/)
    expect(spending.reservations.reserved().size).toBe(0)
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
    onTestFinished(() => db.close())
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

  it.each(['wallet', 'withdrawal journal'])('allows a retry after a failed %s read', async (source) => {
    const cause = new Error(`${source} unavailable`)
    const spending = ctx({ getSpendableVtxos: async () => [coin] })
    if (source === 'wallet') vi.spyOn(spending.wallet, 'getSpendableVtxos').mockRejectedValue(cause)
    else spending.pendingWithdrawalInputs = vi.fn().mockRejectedValue(cause)
    const reserve = vi.spyOn(spending.reservations, 'reserve')
    const markSubmitting = vi.fn(async () => true)

    const error = await rejectionOf(
      fulfillOffer(spending, 'http://emulator.test', offerWith({ swapPkScript: honest }), deposit, { markSubmitting }),
    )
    expect(reserve).not.toHaveBeenCalled()
    expect(markSubmitting).not.toHaveBeenCalled()
    expect(error).toBeInstanceOf(OfferNotSubmittedError)
    expect(error).toMatchObject({ cause })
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

  type Fault = 'uncommitted' | 'committed' | false
  const PARENT_ID = 'offer-fill-1'

  const latchedParent = async () => {
    const driver = betterSqliteDriver(':memory:')
    onTestFinished(() => void driver.close())
    const store = await OfferFillStore.open(driver)
    onTestFinished(() => void store.close())
    await store.insertIntent({
      id: PARENT_ID,
      offerTxid: deposit.txid,
      offerVout: deposit.vout,
      offerPkScript: hex.encode(honest),
      contractVersion: OFFER_CONTRACT_V1,
      wantAssetId: null,
      wantAmount: terms.wantAmount,
      offerAssetId: null,
      offerAmount: BigInt(deposit.value),
    })
    await store.transition(PARENT_ID, 'fillable', 'filling', { fill_phase: 'selecting' })
    return store
  }

  const filling = async (
    failWhen: (next: DirectFillAttempt) => Fault,
    parent?: OfferFillStore,
    hang = false,
    reference = deposit,
  ) => {
    const db = sqliteExecutor(':memory:')
    onTestFinished(() => db.close())
    const pins = createReservationLedger()
    const directFills = await DirectFillAttempts.open(db, pins, 'wallet', hex.encode(proceeds.pkScript))
    const change = directFills.change.bind(directFills)
    vi.spyOn(directFills, 'change').mockImplementation(async (expected, next) => {
      const fault = failWhen(next)
      if (fault === 'uncommitted') throw new Error('journal write failed')
      const committed = await change(expected, next)
      if (fault === 'committed') throw new Error('journal read-back failed')
      return committed
    })
    vi.mocked(fillOffer).mockImplementation(async (_wallet, _url, _binding, options) => {
      const signed = graph()
      await (
        options as { emulator: { submitTx: (arkTx: string, checkpoints: string[]) => Promise<unknown> } }
      ).emulator.submitTx(signed.arkTx, signed.checkpoints)
      return 'unreached'
    })
    const fetch = vi.fn(async () =>
      hang
        ? new Promise<Response>(() => {})
        : new Response(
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
    vi.stubGlobal('fetch', fetch)
    const spending = ctx(
      { getSpendableVtxos: async () => [fundingCoin], getAddress: async () => proceeds.encode() },
      { directFills, operatorUrl: 'http://arkd.test', reservations: pins },
    )
    const error = await rejectionOf(
      fulfillOffer(spending, 'http://emulator.test', offerWith({ swapPkScript: honest }), reference, {
        markSubmitting: parent ? () => parent.markSubmitting(PARENT_ID) : async () => true,
        ...(parent ? { parent: { kind: 'offer' as const, id: PARENT_ID } } : {}),
      }),
    )
    return { error, directFills, fetch, pins }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const whenSubmitting = (fault: Fault) => (next: DirectFillAttempt) => (next.phase === 'submitting' ? fault : false)

  it('types a write that never reached submitting as provably unsent', async () => {
    const { error, directFills, fetch, pins } = await filling(whenSubmitting('uncommitted'))
    expect(pins.reserved()).toEqual(new Set())
    expect(fetch).not.toHaveBeenCalled()
    expect(error).toBeInstanceOf(OfferSubmitRejectedError)
    expect((error as OfferSubmitRejectedError).depositSpent).toBe(false)
    expect((error as OfferSubmitRejectedError).spentOutpoints).toEqual([])
    expect((await directFills.read(`standalone:${deposit.txid}:0`))?.phase).toBe('abandoned')
    expect(await directFills.list()).toEqual([])
  })

  it('journals and spends an uppercase deposit reference as the lowercase outpoint', async () => {
    const upper = { ...deposit, txid: deposit.txid.toUpperCase() }
    const { error, directFills } = await filling(whenSubmitting('uncommitted'), undefined, false, upper)
    expect(error).toBeInstanceOf(OfferSubmitRejectedError)
    expect((await directFills.read(`standalone:${deposit.txid}:0`))?.deposit).toEqual({ txid: deposit.txid, vout: 0 })
    expect(vi.mocked(fillOffer).mock.calls[0]![3]).toMatchObject({ fundingOutpoint: { txid: deposit.txid, vout: 0 } })
  })

  it('refuses the unsent write with the walk-back the latched parent can apply', async () => {
    const parent = await latchedParent()
    const { error, directFills, fetch } = await filling(whenSubmitting('uncommitted'), parent)
    expect(fetch).not.toHaveBeenCalled()
    expect(error).toBeInstanceOf(OfferSubmitRejectedError)
    expect((await directFills.read(`offer:${PARENT_ID}`))?.acknowledged).toBe(false)
    expect(await directFills.list()).toHaveLength(1)
    expect(await parent.findById(PARENT_ID)).toMatchObject({ state: 'filling', fillPhase: 'submitting' })
    expect(await parent.revertUnsubmitted(PARENT_ID)).toBe(false)
    expect(await parent.revertRejectedSubmit(PARENT_ID)).toBe(true)
    expect(await parent.findById(PARENT_ID)).toMatchObject({ state: 'fillable', fillPhase: null })
  })

  it('sends a journal row whose write committed and only its read-back failed', async () => {
    const parent = await latchedParent()
    const { error, directFills, fetch } = await filling(whenSubmitting('committed'), parent)
    expect(fetch).toHaveBeenCalledOnce()
    expect((error as OfferSubmitRejectedError).spentOutpoints).toEqual([`${fundingCoin.txid}:0`])
    expect((await directFills.read(`offer:${PARENT_ID}`))?.phase).toBe('rejected')
  })

  it('bounds a dispatch that never answers, keeping the graph, the pins and an unknown outcome', async () => {
    vi.useFakeTimers()
    onTestFinished(() => void vi.useRealTimers())
    const parent = await latchedParent()
    let settled = false
    const running = filling(() => false, parent, true).finally(() => void (settled = true))
    await vi.advanceTimersByTimeAsync(DIRECT_FILL_SEND_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1_001)
    const { error, directFills, fetch, pins } = await running
    // Before any read: `read` and `list` re-pin an unacknowledged row.
    expect([...pins.reserved()]).toEqual([`${fundingCoin.txid}:0`])
    expect(fetch).toHaveBeenCalledOnce()
    expect((error as Error).message).toMatch(/^the dispatch of the fill of \S+ did not answer within /)
    expect(error).not.toBeInstanceOf(OfferNotSubmittedError)
    expect(error).not.toBeInstanceOf(OfferSubmitRejectedError)
    const key = `offer:${PARENT_ID}`
    expect((await directFills.read(key))?.phase).toBe('submitting')
    expect(await directFills.list()).toHaveLength(1)
    expect(directFills.invocationActive(key)).toBe(false)
  })

  it('keeps the typed rejection when its own journal write commits and then fails', async () => {
    const { error, directFills } = await filling((next) => next.phase === 'rejected' && 'committed')
    expect(error).toBeInstanceOf(OfferSubmitRejectedError)
    expect((error as OfferSubmitRejectedError).depositSpent).toBe(false)
    expect((await directFills.read('standalone:' + `${deposit.txid}:0`))?.phase).toBe('rejected')
    expect(await directFills.list()).toEqual([])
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
