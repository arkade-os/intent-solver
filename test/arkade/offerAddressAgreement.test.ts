/**
 * Derive an offer address as this solver does and as a client's `createOffer`
 * does, and require the SAME STRING — a wrong unit, a rounded value or the local
 * override all pass a mere "is `exitDelay` set?" check and still strand the
 * deposit. The client half is the REAL `createOffer` against a stubbed
 * `/v1/info`: `serverExitDelay` is package-internal and otherwise unobservable.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { ArkAddress, CSVMultisigTapscript, RestArkProvider, asset } from '@arkade-os/sdk'
import {
  assetRfqNonce,
  bindingFromOffer,
  createOffer,
  offerFromBinding,
  offerVtxoScript,
  type AssetSwapContractVersion,
} from '@arkade-os/swap/protocol'
import { hex } from '@scure/base'
import {
  offerExitDelay,
  offerFromTerms,
  offerScriptFrom,
  xOnlyPubkey,
  type QuotedOfferTerms,
} from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import {
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'

const xonly = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
const SERVER = xonly(2)
const MAKER_KEY = xonly(3)
const EMULATOR = xonly(4)
const TAKER = xonly(6)
const USDA = '11'.repeat(34)
const HRP = 'tark'
const MAKER_ADDRESS = new ArkAddress(SERVER, xonly(5), HRP).encode()
const MAKER_SCRIPT = hex.encode(ArkAddress.decode(MAKER_ADDRESS).pkScript)
const ARKD_URL = 'http://arkd.test'

const terms: QuotedOfferTerms = {
  rfqId: 'a'.repeat(64),
  wantAmount: 19_900n,
  wantAssetId: USDA,
  offerAssetId: null,
  makerPkScript: MAKER_SCRIPT,
  makerPublicKey: hex.encode(MAKER_KEY),
}

const infoBody = (unilateralExitDelay: string): string =>
  JSON.stringify({
    signerPubkey: hex.encode(SERVER),
    network: 'regtest',
    unilateralExitDelay,
    vtxoTreeExpiry: '604672',
    boardingExitDelay: '604672',
    roundInterval: '10',
    dust: '1000',
    forfeitAddress: 'bcrt1qforfeit',
    marketHour: null,
    checkpointTapscript: hex.encode(
      CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER] }).script,
    ),
  })

const clientWallet = () => ({
  getAddress: async () => MAKER_ADDRESS,
  identity: { xOnlyPublicKey: async () => MAKER_KEY },
  getContractManager: async () =>
    new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : async () => undefined) }),
  // `createOffer` now reads server info off the wallet rather than a raw
  // `operatorUrl`; routed through the real provider so the stubbed `/v1/info`
  // still exercises the SDK's own parsing.
  getOperatorInfo: async () => new RestArkProvider(ARKD_URL).getInfo(),
})

const clientOffer = async (
  unilateralExitDelay: number,
  over: { contractVersion?: AssetSwapContractVersion; taker?: Uint8Array; nonce?: Uint8Array } = {},
) => {
  vi.stubGlobal('fetch', async (url: unknown) =>
    String(url).includes('/v1/info')
      ? new Response(infoBody(String(unilateralExitDelay)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      : new Response('{}', { status: 500 }),
  )
  return createOffer(clientWallet() as never, {
    wantAmount: terms.wantAmount,
    wantAsset: asset.AssetId.fromString(USDA),
    emulatorPubkey: '02' + hex.encode(EMULATOR),
    contractVersion: 'asset-swap-v2', // the version derived by older clients
    ...over,
  })
}

const solverOffer = (unilateralExitDelay: number) =>
  offerScriptFrom({
    serverPubkey: SERVER,
    emulatorPubkey: EMULATOR,
    hrp: HRP,
    exitDelay: offerExitDelay(unilateralExitDelay),
    taker: TAKER,
  })(terms)

afterEach(() => vi.unstubAllGlobals())

describe('offer address agreement for legacy asset-swap-v2', () => {
  it.each([
    ['seconds-typed, as a public deployment advertises', 605_184],
    ['block-typed, as a regtest deployment advertises', 144],
    ['at the 512 boundary, where the unit flips to seconds', 512],
    ['one below the boundary, still blocks', 511],
  ])('derives the SAME address as the client — %s', async (_name, advertised) => {
    const mine = solverOffer(advertised)
    const theirs = await clientOffer(advertised)

    expect(mine.address).toBe(theirs.address)
    expect(mine.pkScript).toBe(hex.encode(theirs.swapPkScript))
  })

  it('reconstructs the SAME covenant on the settle path', async () => {
    // A rebuild that drops the exit leaf spends what the client never funded.
    const exitDelay = offerExitDelay(605_184)
    const rebuilt = offerFromTerms(terms, xOnlyPubkey(EMULATOR), exitDelay)
    const theirs = await clientOffer(605_184)

    expect(hex.encode(offerVtxoScript(rebuilt, SERVER, 'asset-swap-v2').pkScript)).toBe(hex.encode(theirs.swapPkScript))
  })

  it('moves the address when the advertised delay does', async () => {
    expect(solverOffer(605_184).address).not.toBe(solverOffer(604_672).address)
  })
})

describe('the directed covenant', () => {
  it('derives the address the client derives, and the one its binding compiles', async () => {
    const exitDelay = offerExitDelay(605_184)
    const mine = offerScriptFrom({ serverPubkey: SERVER, emulatorPubkey: EMULATOR, hrp: HRP, exitDelay, taker: TAKER })(
      terms,
      RFQ_ASSET_SWAP_DIRECTED,
    )
    const theirs = await clientOffer(605_184, { contractVersion: RFQ_ASSET_SWAP_DIRECTED, taker: TAKER })
    const bound = offerFromBinding({
      version: RFQ_ASSET_SWAP_DIRECTED,
      receiverPkScript: hex.decode(MAKER_SCRIPT),
      amount: terms.wantAmount,
      wantAsset: asset.AssetId.fromString(USDA),
      userPublicKey: MAKER_KEY,
      serverPublicKey: SERVER,
      emulatorPublicKey: EMULATOR,
      exitDelay,
      taker: TAKER,
    })

    expect(mine.address).toBe(theirs.address)
    expect(mine.pkScript).toBe(hex.encode(theirs.swapPkScript))
    expect(mine.pkScript).toBe(hex.encode(bound.swapPkScript))
  })
})

describe('the single-key nonce covenant', () => {
  const exitDelay = offerExitDelay(605_184)
  const derive = (emulatorPubkey: Uint8Array, version: string) =>
    offerScriptFrom({ serverPubkey: SERVER, emulatorPubkey, hrp: HRP, exitDelay, taker: TAKER })(terms, version)

  it('derives the address the client derives, and fills through the binding of that version', async () => {
    const mine = derive(EMULATOR, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2)
    const theirs = await clientOffer(605_184, {
      contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
      taker: TAKER,
      nonce: assetRfqNonce(terms.rfqId),
    })

    expect(mine.address).toBe(theirs.address)
    expect(mine.pkScript).toBe(hex.encode(theirs.swapPkScript))
    expect(bindingFromOffer(mine.offer, SERVER).version).toBe(RFQ_ASSET_SWAP_DIRECTED_NONCE_V2)
  })

  it('compiles apart from the nonce covenant, and on no co-signer key', () => {
    const v2 = derive(EMULATOR, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2).pkScript
    const nonce = derive(EMULATOR, RFQ_ASSET_SWAP_DIRECTED_NONCE).pkScript

    expect(v2).not.toBe(nonce)
    expect(derive(xonly(7), RFQ_ASSET_SWAP_DIRECTED_NONCE_V2).pkScript).toBe(v2)
    expect(derive(xonly(7), RFQ_ASSET_SWAP_DIRECTED_NONCE).pkScript).not.toBe(nonce)
  })
})

describe('offerExitDelay', () => {
  it('reads the unit off the value, the way BIP68 encodes it', () => {
    expect(offerExitDelay(605_184)).toEqual({ type: 'seconds', value: 605_184n })
    expect(offerExitDelay(144)).toEqual({ type: 'blocks', value: 144n })
  })

  it('refuses a delay no client could build an exit closure from', () => {
    expect(() => offerExitDelay(0)).toThrow(/unilateralExitDelay=0/)
    expect(() => offerExitDelay(-1)).toThrow(/no client can build/)
    expect(() => offerExitDelay(1.5)).toThrow(/unilateralExitDelay=1.5/)
  })

  it('refuses a seconds delay BIP68 cannot encode, rather than leaving it to quote time', async () => {
    // BOTH sides throw, so no deposit is misdirected — legibility, not agreement.
    expect(() => offerExitDelay(605_000)).toThrow(/must be a whole multiple of 512/)
    await expect(clientOffer(605_000)).rejects.toThrow(/multiple of 512/)
    expect(() => offerExitDelay(511)).not.toThrow()
  })
})
