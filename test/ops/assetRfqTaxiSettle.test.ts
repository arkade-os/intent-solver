/**
 * The directed carrier fill: the offer it rebuilds from, the taker's pre-signature on the deposit
 * arkd gates, and the bytes it posts. The Taxi server path is replayed offline through the client's
 * own seal, sign and prepare; its app admission and arkd are not.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { schnorr } from '@noble/curves/secp256k1.js'
import { base64, hex } from '@scure/base'
import {
  ArkAddress,
  arkade,
  createAssetPacket,
  CSVMultisigTapscript,
  EmulatorPacket,
  Extension,
  MultisigTapscript,
  P2A,
  SingleKey,
  Transaction,
  VtxoScript,
} from '@arkade-os/sdk'
import { decodeOffer, offerVtxoScript, type AssetSwapContractVersion } from '@arkade-os/swap/protocol'
import { digestJointGraph, OFFER_FILL_TEMPLATE, type JointGraph } from '@arkade-os/swap'
import { TaxiError } from '@arkade-taxi/client'
import { offerExitDelay, offerScriptFrom } from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import { quotedOfferHexFor } from '@arkade-os/solver-arkade/arkade/quotedOfferSettle.js'
import {
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { AssetRfqSwapService } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { assetRfqStatusPayload } from '@arkade-os/solver-corridors/wire/assetRfqPayloads.js'
import {
  CARRIER_RECONCILE_CHAIN_TIMEOUT_MS,
  CarrierReplayUnsentError,
  carrierFillSigner,
  createCarrierConflictCanceller,
  createCarrierPinLedger,
  createTaxiCarrier,
  createTaxiReceiveCarrierObserver,
  createTaxiReceiveCarrierSettler,
  restoreCarrierAttemptPins,
  type CarrierChainReader,
  type CarrierConflictDeps,
  type TaxiAttemptStore,
  type TaxiAttempt,
  type TaxiCarrierComposition,
  type TaxiCarrierProofDeps,
  type TaxiCarrierSettleDeps,
} from '@arkade-taxi/client/fills'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import {
  carrierWallet,
  taxiReceiveCarrierFor,
  taxiReceiveCarrierObserverFor,
} from '@arkade-os/solver-app/ops/assetRfqTaxiAdapter.js'

const seed = (n: number) => new Uint8Array(32).fill(n)
const SERVER_KEY = schnorr.getPublicKey(seed(0x59))
const solver = SingleKey.fromPrivateKey(seed(0x53))
const solverKey = schnorr.getPublicKey(seed(0x53))
const taxiKey = schnorr.getPublicKey(seed(0x54))
const GATE_SCRIPT = new Uint8Array([0x51])
const gateKey = arkade.computeArkadeScriptPublicKey(SERVER_KEY, GATE_SCRIPT)
const UNROLL = CSVMultisigTapscript.encode({
  timelock: { type: 'blocks', value: 10n },
  pubkeys: [SERVER_KEY],
})
const CHECKPOINT = UNROLL.script
const payTo = (n: number) => hex.decode(`5120${hex.encode(schnorr.getPublicKey(seed(n)))}`)
const ASSET = `${'12'.repeat(32)}0000`
const me = hex.encode(solverKey)
const DEPOSIT_TXID = '71'.repeat(32)
const FUNDING_TXID = '72'.repeat(32)

const spendEdge = (leaf: Uint8Array, n: number) => {
  const source = new VtxoScript([leaf])
  const next = new VtxoScript([CHECKPOINT, leaf])
  const checkpoint = new Transaction({ version: 3, lockTime: 0 })
  checkpoint.addInput({
    txid: seed(n),
    index: 0,
    witnessUtxo: { script: source.pkScript, amount: 1_000n },
    tapLeafScript: source.leaves,
  })
  checkpoint.addOutput({ script: next.pkScript, amount: 1_000n })
  checkpoint.addOutput(P2A)
  const input = {
    txid: checkpoint.id,
    index: 0,
    witnessUtxo: { script: next.pkScript, amount: 1_000n },
    tapLeafScript: [next.findLeaf(hex.encode(leaf))],
  }
  return { checkpoint, input }
}

/** offer-fill/1: the v2 deposit arkd gates, [taker, OP⊕fulfill], the solver's funding and the Taxi's carrier. */
const directedFill = (depositKeys = [solverKey, gateKey], paid = false): JointGraph => {
  const edges = [
    spendEdge(MultisigTapscript.encode({ pubkeys: depositKeys }).script, 0x71),
    spendEdge(MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script, 0x72),
    spendEdge(MultisigTapscript.encode({ pubkeys: [taxiKey, SERVER_KEY] }).script, 0x73),
  ]
  const ark = new Transaction({ version: 3, lockTime: 0 })
  for (const { input } of edges) ark.addInput(input)
  const gate = EmulatorPacket.create([{ vin: 0, script: GATE_SCRIPT }])
  if (paid) {
    const held = [{ assetId: ASSET, amount: 100n }]
    for (const [script, amount] of [
      [payTo(0xa1), 330n],
      [payTo(0xc3), 2_000n],
      [payTo(0xb2), 670n],
    ] as const)
      ark.addOutput({ script, amount })
    ark.addOutput(
      Extension.create([createAssetPacket(new Map([[1, held]]), [{ address: '', assets: held }]), gate]).txOut(),
    )
  } else {
    ark.addOutput({ script: payTo(0xa1), amount: 2_000n })
    ark.addOutput({ script: payTo(0xb2), amount: 1_000n })
    ark.addOutput(Extension.create([gate]).txOut())
  }
  const plan = {
    arkTx: base64.encode(ark.toPSBT()),
    checkpoints: edges.map(({ checkpoint }) => base64.encode(checkpoint.toPSBT())),
    inputOwners: [null, 'solver', 'sponsor'],
  }
  return { ...plan, graphId: digestJointGraph(plan, OFFER_FILL_TEMPLATE) }
}

const txOf = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt))

type BoundGraph = { ark_tx: string; checkpoints: string[] }
const boundGraph = async (store: AssetRfqSwapStore) =>
  (await store.readCarrierAttempt('row'))!.binding!.graph as BoundGraph

const emptyChain: CarrierChainReader = {
  getVtxos: async () => ({ vtxos: [] }),
  getVirtualTxs: async () => ({ txs: [] }),
}

const observerFor = (store: AssetRfqSwapStore, over: Partial<TaxiCarrierProofDeps> = {}) =>
  createTaxiReceiveCarrierObserver({
    store,
    chain: emptyChain,
    pins: createCarrierPinLedger(),
    cancel: async () => ({ status: 'pending' as const }),
    ...over,
  }).reconcile

const defaultArk = {
  submitTx: async (arkTx: string, checkpoints: string[]) =>
    ({ arkTxid: txOf(arkTx).id, signedCheckpointTxs: checkpoints }) as never,
  finalizeTx: async () => {},
  getPendingTxs: async () => [],
}

const cancellerFor = (store: AssetRfqSwapStore, over: Partial<CarrierConflictDeps> = {}) =>
  createCarrierConflictCanceller({
    store,
    chain: emptyChain,
    pins: createCarrierPinLedger(),
    ark: () => defaultArk,
    serverUnrollScript: () => UNROLL,
    signer: solver,
    coins: async () => [],
    solverKeys: [me],
    serverKey: () => SERVER_KEY,
    now: () => 100_000,
    ...over,
  })

const recordingArk = (conflicts: string[]) => ({
  ...defaultArk,
  submitTx: async (arkTx: string, checkpoints: string[]) => {
    const tx = txOf(arkTx)
    conflicts.push(tx.id)
    return { arkTxid: tx.id, signedCheckpointTxs: checkpoints } as never
  },
})

const carrierFor = async (store: AssetRfqSwapStore, over: Partial<TaxiCarrierComposition> = {}) =>
  (
    await createTaxiCarrier({
      taxiUrl: 'https://taxi.example',
      policy: { isMainnet: false, allowPrivate: true },
      quoteValiditySeconds: 30,
      store: store as unknown as TaxiAttemptStore,
      chain: emptyChain,
      pins: createCarrierPinLedger(),
      trust: {
        dustSats: 330n,
        vtxoMinAmount: 330n,
        hrp: 'tark',
        locktimeDomain: 'height',
        inputExpiryMargin: 10n,
      },
      maxServiceFareSats: 330n,
      coins: async () => [],
      reserved: () => new Set(),
      reserve: () => () => {},
      ark: () => defaultArk,
      serverUnrollScript: () => UNROLL,
      identity: solver,
      serverKey: () => SERVER_KEY,
      offerHex: () => '00',
      proceedsAddress: new ArkAddress(SERVER_KEY, solverKey, 'tark').encode(),
      buildFill: async () => {
        throw new Error('planner unused')
      },
      solverKeys: [me],
      now: () => 1_000,
      ...over,
    })
  ).reconcile

const captureFetch = (respond: () => Response | Promise<Response>) => {
  const posted: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    posted.push(`${init?.method ?? (input instanceof Request ? input.method : 'GET')} ${url}`)
    return respond()
  })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  return posted
}

const settlementChain = (
  finalTx: Transaction,
  checkpoint: Transaction,
  makerVout: number | null | (() => number | null) = 0,
): CarrierChainReader => ({
  getVtxos: async ({ outpoints }) => {
    const vout = typeof makerVout === 'function' ? makerVout() : makerVout
    return {
      vtxos: outpoints.flatMap((point) =>
        point.txid === DEPOSIT_TXID
          ? [{ ...point, spentBy: checkpoint.id }]
          : vout === null || (point.txid === finalTx.id && point.vout === vout)
            ? [point]
            : [],
      ),
    }
  },
  getVirtualTxs: async () => ({ txs: [base64.encode(checkpoint.toPSBT()), base64.encode(finalTx.toPSBT())] }),
})

const CARRIER_TERMS = {
  mode: 'recycle_receiver' as const,
  quoteId: 'q-1',
  physicalSats: 330n,
  loanSats: 330n,
  receiptSats: 0n,
  serviceFareSats: 0n,
  pricedSats: 0n,
  expiresAt: 1_600,
  taxiUrl: 'https://taxi.example',
  taxiKey: 'cc'.repeat(32),
}

const serializedCarrierTerms = (taxiUrl: string) =>
  JSON.stringify({
    mode: 'recycle_receiver',
    quote_id: 'q-1',
    physical_sats: '330',
    loan_sats: '330',
    receipt_sats: '0',
    service_fare_sats: '0',
    priced_sats: '0',
    expires_at: 1_600,
    taxi_url: taxiUrl,
    taxi_key: 'cc'.repeat(32),
  })

describe('the offer a Taxi fill rebuilds from', () => {
  const derivation = {
    serverPubkey: schnorr.getPublicKey(seed(2)),
    emulatorPubkey: schnorr.getPublicKey(seed(4)),
    hrp: 'tark',
    exitDelay: offerExitDelay(605_184),
    taker: solverKey,
  }
  it.each([RFQ_ASSET_SWAP_DIRECTED, RFQ_ASSET_SWAP_DIRECTED_NONCE, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2])(
    'is the %s offer the row was quoted on, taker included',
    (contractVersion) => {
      const terms = {
        rfqId: 'f'.repeat(64),
        wantAmount: 19_900n,
        wantAssetId: ASSET,
        offerAssetId: null,
        makerPkScript: `5120${'cc'.repeat(32)}`,
        makerPublicKey: hex.encode(schnorr.getPublicKey(seed(3))),
      }
      const row = {
        id: 'row',
        ...terms,
        fromAssetId: null,
        fromAmount: 20_000n,
        toAssetId: ASSET,
        toAmount: 19_900n,
        depositTxid: null,
        depositVout: null,
        contractVersion,
        offerPkScript: offerScriptFrom(derivation)(terms, contractVersion).pkScript,
      }
      const offer = decodeOffer(hex.decode(quotedOfferHexFor(derivation)(row)))
      // Recompiled from the decoded offer, so the taker and nonce provably survived the round trip.
      expect(
        hex.encode(
          offerVtxoScript(offer, derivation.serverPubkey, contractVersion as AssetSwapContractVersion).pkScript,
        ),
      ).toBe(row.offerPkScript)
      expect(offer.taker).toEqual(solverKey)
      expect(offer.nonce !== undefined).toBe(contractVersion !== RFQ_ASSET_SWAP_DIRECTED)
      const sponsored = () => quotedOfferHexFor(derivation)({ ...row, carrierTerms: CARRIER_TERMS })
      if (contractVersion === RFQ_ASSET_SWAP_DIRECTED_NONCE_V2) {
        expect(sponsored()).toBe(quotedOfferHexFor(derivation)(row))
      } else {
        expect(sponsored).toThrow('does not support a sponsored fill')
      }
      expect(() => quotedOfferHexFor(derivation)({ ...row, toAmount: 1n })).toThrow('derive')
    },
  )
})

describe('the carrier fill settle', () => {
  afterEach(() => yieldToEventLoop())

  it('keeps pending withdrawal inputs out of the Taxi inventory on every read', async () => {
    const funding = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script])
    const coin = { txid: FUNDING_TXID, vout: 0, value: 5_000, tapTree: funding.encode() }
    const getSpendableVtxos = vi.fn(async () => [coin, { ...coin, vout: 1 }])
    const pending = new Set([`${FUNDING_TXID}:0`])
    const pendingWithdrawalInputs = vi.fn(async () => pending)
    const { coins } = carrierWallet({
      ctx: { wallet: { getSpendableVtxos, indexerProvider: emptyChain }, pendingWithdrawalInputs } as never,
      store: {} as never,
      pins: createCarrierPinLedger(),
    })
    expect((await coins()).map((c) => c.vout)).toEqual([1])
    expect(getSpendableVtxos).toHaveBeenCalledWith({ withRecoverable: false, genericallySpendableOnly: true })
    pending.clear()
    expect((await coins()).map((c) => c.vout)).toEqual([0, 1])
    pendingWithdrawalInputs.mockRejectedValueOnce(new Error('withdrawal read failed'))
    await expect(coins()).rejects.toThrow('withdrawal read failed')
  })

  const submitted = async (
    post: () => Promise<never> = async () => ({}) as never,
    contractVersion: string = RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
    over: (opened: AssetRfqSwapStore) => Partial<TaxiCarrierSettleDeps> = () => ({}),
    path = ':memory:',
  ) => {
    const store = await AssetRfqSwapStore.open(path, () => 1_000)
    // The native handle must go even when an assertion below never reaches its own close.
    onTestFinished(() => store.close())
    await store.insertQuote({
      id: 'row',
      rfqId: 'row',
      pair: `arkade:BTC->arkade:${ASSET}`,
      fromAssetId: null,
      fromAmount: 20_000n,
      toAssetId: ASSET,
      toAmount: 100n,
      makerPkScript: hex.encode(payTo(0xa1)),
      makerPublicKey: 'bb'.repeat(32),
      offerPkScript: `5120${'dd'.repeat(32)}`,
      offerAddress: 'ark1qoffer',
      solverPubkey: me,
      validUntil: 1_500,
      carrierTerms: CARRIER_TERMS,
      contractVersion,
    })
    await store.transition('row', 'quoted', 'funded', { deposit_txid: DEPOSIT_TXID, deposit_vout: 0 })
    await store.transition('row', 'funded', 'filling')
    const funding = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script])
    const coin = {
      txid: FUNDING_TXID,
      vout: 0,
      value: 5_000,
      expiresAtHeight: 2_000,
      assets: [{ assetId: ASSET, amount: 100n }],
      tapTree: funding.encode(),
      forfeitTapLeafScript: funding.leaves[0]!,
      script: hex.encode(funding.pkScript),
    }
    const floor = { kind: 'height' as const, value: 1_500n }
    const atPost: (TaxiAttempt | null)[] = []
    // Bound before `over` can spy on the store, so a test that fails its reads still sees the POST's store.
    const readAtPost = store.readCarrierAttempt.bind(store)
    const submitFill = vi.fn(async (_request: unknown) => {
      atPost.push(await readAtPost('row'))
      return post()
    })
    const pins = createCarrierPinLedger()
    const wallet = createReservationLedger()
    const unanswered = new Set<string>()
    const settle = createTaxiReceiveCarrierSettler({
      store,
      taxiFor: () => ({ provider: 'https://taxi.example', fills: { submitFill } }),
      resolve: async () => ({ inputExpiryFloor: floor, expiresAt: 1_600 }) as never,
      receiveQuote: async () =>
        ({ quote: { inputExpiryFloor: { kind: 'height', value: '1500' } }, descriptor: { expiresAt: 1_600 } }) as never,
      coins: async () => [coin],
      reserved: wallet.reserved,
      reserve: wallet.reserve,
      pins,
      dustSats: 330n,
      offerHex: () => '00',
      proceedsScript: payTo(0xc3),
      solverKeys: [me],
      serverKey: () => SERVER_KEY,
      fill: { rebuild: async () => directedFill(undefined, true), sign: carrierFillSigner(solver) },
      now: () => 1_000,
      unanswered,
      ...over(store),
    }).settle

    const outcome = await settle(await store.get('row')).catch((error: unknown) => error)
    return { store, submitFill, coin, pins, wallet, outcome, unanswered, atPost }
  }

  it('does not replay an unanswered fill when the operator parks during the proof lookup', async () => {
    const { store, pins } = await submitted()
    const before = await store.readCarrierAttempt('row')
    const posted = captureFetch(() => new Response(null, { status: 503 }))
    const reconcile = await carrierFor(store, {
      pins,
      unanswered: ['row'],
      chain: {
        ...emptyChain,
        getVtxos: async () => {
          expect(await store.failByOperator('row', 'filling', 'halt market')).toBe(true)
          return { vtxos: [] }
        },
      },
    })
    const result = await reconcile(await store.get('row')).catch((error: unknown) => error)
    expect(posted).toEqual([])
    expect(result).toBeInstanceOf(CarrierReplayUnsentError)
    expect(await store.get('row')).toMatchObject({ state: 'stuck', fillTxid: null })
    expect(await store.readCarrierAttempt('row')).toEqual(before)
    expect(pins.heldFor('row')).toHaveLength(1)
  })

  const restartOutcomes = [
    [true, 'filled', false, 'stuck'],
    [false, 'filled', false, 'stuck'],
    [true, 'filled', false, 'filling'],
    [false, 'filled', false, 'filling'],
    [true, 'filled', false, 'proof saved'],
    [false, 'filled', false, 'proof saved'],
    [true, 'refused', false, 'stuck'],
    [false, 'refused', false, 'stuck'],
    [true, 'refused', true, 'stuck'],
    [false, 'refused', true, 'stuck'],
    [true, 'refused', true, 'filling'],
    [false, 'refused', true, 'filling'],
  ] as const
  it.each(restartOutcomes)(
    'after restart with Taxi enabled=%s records %s only on saved proof (deposit read fails=%s, restart point=%s)',
    async (enabled, outcome, depositUnavailable, restart) => {
      const state = restart === 'stuck' ? 'stuck' : 'filling'
      const saved = restart === 'proof saved'
      const dir = mkdtempSync(join(tmpdir(), 'restarted-taxi-'))
      const path = join(dir, 'swaps.db')
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
      const { store: source, coin, pins: originalPins } = await submitted(undefined, undefined, undefined, path)
      const graph = await boundGraph(source)
      const finalTx = txOf(graph.ark_tx)
      const conflicts: string[] = []
      if (!enabled || outcome === 'refused') {
        const cancel = cancellerFor(source, {
          pins: originalPins,
          chain: { ...emptyChain, getVtxos: async () => ({ vtxos: [coin] }) },
          coins: async () => [coin],
          ark: () => recordingArk(conflicts),
        })
        await cancel(await source.get('row'), (await source.readCarrierAttempt('row'))!)
        expect(conflicts).toHaveLength(1)
      }
      if (state === 'stuck') await source.failByOperator('row', 'filling', 'halt market')
      if (saved) {
        const reconcile = observerFor(source, {
          pins: originalPins,
          chain: settlementChain(finalTx, txOf(graph.checkpoints[0]!)),
        })
        expect(await reconcile(await source.get('row'))).toEqual({ status: 'settled', txid: finalTx.id })
        expect(await source.readCarrierAttempt('row')).toMatchObject({ phase: 'settled', fillTxid: finalTx.id })
        const peer = await AssetRfqSwapStore.open(path)
        try {
          expect(await peer.failByOperator('row', 'filling', 'late operator stop')).toBe(false)
          expect(await peer.fail('row', 'filling', 'stale sweep')).toBe(false)
          expect(await peer.get('row')).toMatchObject({ state: 'filling', fillTxid: null })
        } finally {
          await peer.close()
        }
      }
      await source.close()

      const store = await AssetRfqSwapStore.open(path)
      onTestFinished(() => store.close())
      const pins = createCarrierPinLedger()
      const release = vi.fn()
      const records = (await store.listUnresolvedCarrierAttempts()).records
      await restoreCarrierAttemptPins({ attempts: async () => records, reserve: () => release, pins })
      let proven = false
      let failedDepositRead = false
      const chain: CarrierChainReader =
        outcome === 'filled'
          ? settlementChain(finalTx, txOf(graph.checkpoints[0]!), () => (proven ? 0 : 1))
          : {
              ...emptyChain,
              getVtxos: async ({ outpoints }) => {
                if (proven && depositUnavailable && outpoints.some(({ txid }) => txid === DEPOSIT_TXID)) {
                  failedDepositRead = true
                  throw new Error('deposit lookup failed')
                }
                return {
                  vtxos: outpoints
                    .filter(({ txid }) => txid === conflicts[0])
                    .map(({ txid }) => ({ txid, vout: proven ? 0 : 1 })),
                }
              },
            }
      const write = vi.fn((): never => {
        throw new Error('unexpected write')
      })
      const ctx = {
        wallet: {
          arkServerPublicKey: SERVER_KEY,
          indexerProvider: chain,
          getAddress: async () => new ArkAddress(SERVER_KEY, solverKey, 'tark').encode(),
          arkProvider: { submitTx: write, finalizeTx: write, getPendingTxs: write },
        },
        identity: { xOnlyPublicKey: async () => solverKey, sign: write },
        advertisedExitDelay: 10,
        hrp: 'tark',
        dustSats: 330n,
        vtxoMinSats: 330n,
      }
      const args = { store, pins, ctx: ctx as never }
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
      onTestFinished(() => {
        clock.mockRestore()
      })
      const posted = captureFetch(() => new Response(null, { status: 503 }))
      const adapter = enabled
        ? await taxiReceiveCarrierFor({
            ...args,
            taxiUrl: 'https://taxi.example',
            policy: { isMainnet: false, allowPrivate: true },
            quoteValiditySeconds: 30,
            offerHex: () => '00',
            unanswered: ['row'],
          })
        : await taxiReceiveCarrierObserverFor(args)
      const reconcile = vi.spyOn(adapter, 'reconcile')
      const onError = vi.fn()
      const service = new AssetRfqSwapService({
        store,
        onError,
        markets: [],
        solverPubkey: me,
        quoteValiditySeconds: 30,
        carrierFundingWindowSeconds: 60,
        dustSats: 330n,
        deriveOffer: write,
        depositAt: write,
        balance: write,
        fetchPrice: write,
        settle: write,
        ...('settle' in adapter ? { receiveCarrierQuotes: adapter } : { receiveCarrierObserver: adapter }),
      })
      onTestFinished(() => service.stop())
      const replay = enabled && restart === 'filling' && outcome === 'filled'
      if (!saved) {
        await service.tick('row')
        expect(posted).toEqual(replay ? ['POST https://taxi.example/v1/fills'] : [])
        expect(await store.get('row')).toMatchObject({ state, fillTxid: null })
        expect(pins.heldFor('row')).toHaveLength(1)
        expect(onError).toHaveBeenCalledTimes(replay ? 1 : 0)
        onError.mockClear()
        posted.length = 0
        proven = true
      }
      store.onTransition = vi.fn()
      await service.tickAll()
      await service.stop()
      expect(failedDepositRead).toBe(depositUnavailable)
      const fillTxid = outcome === 'filled' ? finalTx.id : null
      expect(await store.get('row')).toMatchObject({ state: outcome, fillTxid })
      expect(store.onTransition).toHaveBeenCalledExactlyOnceWith({ id: 'row', from: state, to: outcome })
      expect(reconcile).toHaveBeenCalledTimes(state === 'stuck' ? 0 : saved ? 1 : 2)
      expect(onError).not.toHaveBeenCalledWith('row', expect.anything())
      expect(posted).toEqual([])
      expect(write).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledOnce()
      await store.close()
      const recovered = await AssetRfqSwapStore.open(path)
      onTestFinished(() => recovered.close())
      expect(await recovered.listForSweep()).toEqual([])
      expect(await recovered.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
      const status = assetRfqStatusPayload(await recovered.get('row'), 'row')
      if (outcome === 'filled') {
        expect(status).toMatchObject({ state: 'settled', profile: { fill_txid: finalTx.id } })
        expect(status.profile).not.toHaveProperty('recovery')
        expect(await recovered.readCarrierAttempt('row')).toMatchObject({ phase: 'settled', fillTxid: finalTx.id })
      } else {
        expect(status).toMatchObject({ state: 'stuck', profile: { recovery: 'check_deposit' } })
        expect(status.profile).not.toHaveProperty('fill_txid')
        expect((await recovered.readCarrierAttempt('row'))?.phase).toBe('cancelled')
        expect((await recovered.get('row')).failureReason).toContain(conflicts[0])
      }
    },
  )

  it('replays a pre-adapter attempt envelope after reopening the solver store', async () => {
    const { store: source } = await submitted()
    const sourceAttempt = (await source.readCarrierAttempt('row'))!
    const dir = mkdtempSync(join(tmpdir(), 'taxi-carrier-migration-'))
    let store: AssetRfqSwapStore | undefined
    try {
      store = await AssetRfqSwapStore.open(join(dir, 'swaps.db'), () => 1_000)
      await store.insertQuote({
        id: 'row',
        rfqId: 'row',
        pair: `arkade:BTC->arkade:${ASSET}`,
        fromAssetId: null,
        fromAmount: 20_000n,
        toAssetId: ASSET,
        toAmount: 100n,
        makerPkScript: hex.encode(payTo(0xa1)),
        makerPublicKey: 'bb'.repeat(32),
        offerPkScript: `5120${'dd'.repeat(32)}`,
        offerAddress: 'ark1qoffer',
        solverPubkey: me,
        validUntil: 1_500,
        carrierTerms: CARRIER_TERMS,
        contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
      })
      await store.transition('row', 'quoted', 'funded', { deposit_txid: DEPOSIT_TXID, deposit_vout: 0 })
      await store.transition('row', 'funded', 'filling')
      expect(await store.prepareCarrierAttempt('row', sourceAttempt.snapshot)).toBe(true)
      let attempt = (await store.readCarrierAttempt('row'))!
      expect(await store.bindCarrierAttempt('row', attempt, sourceAttempt.binding!)).toBe(true)
      attempt = (await store.readCarrierAttempt('row'))!
      expect(await store.markCarrierAttemptSubmitting('row', attempt)).toBe(true)
      const submitting = (await store.readCarrierAttempt('row'))!
      const legacyEnvelope = JSON.stringify({
        v: 1,
        phase: submitting.phase,
        snapshot: submitting.snapshot,
        binding: submitting.binding,
      })
      await (
        store as unknown as {
          driver: { run: (text: string, params: unknown[]) => Promise<unknown> }
        }
      ).driver.run('UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?', [legacyEnvelope, 'row'])
      await store.close()
      store = await AssetRfqSwapStore.open(join(dir, 'swaps.db'), () => 1_000)
      const unresolved = await store.listUnresolvedCarrierAttempts()
      expect(unresolved.records.map(({ row, attempt }) => [row.id, attempt.phase])).toEqual([['row', 'submitting']])
      const pins = createCarrierPinLedger()
      const reserve = vi.fn(() => () => {})
      expect(await restoreCarrierAttemptPins({ attempts: async () => unresolved.records, reserve, pins })).toEqual([
        'row',
      ])
      const posted: unknown[] = []
      const submitFill = vi.fn(async (request: unknown) => {
        posted.push(request)
      })
      const reconcile = await carrierFor(store, {
        pins,
        unanswered: ['row'],
        clientFor: () => ({ submitFill }) as never,
      })
      expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
      expect(posted).toHaveLength(1)
      const graph = sourceAttempt.binding!.graph as BoundGraph
      expect(posted[0]).toMatchObject({
        operationId: 'row',
        quoteId: 'q-1',
        arkTx: graph.ark_tx,
        checkpoints: graph.checkpoints,
      })
      expect(pins.heldFor('row')).toHaveLength(1)
      await store.close()
      store = undefined
    } finally {
      await store?.close().catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('re-pins an unresolved attempt at boot, from what the store holds', async () => {
    const { store, coin } = await submitted()
    const reserve = vi.fn(() => () => {})
    const pins = createCarrierPinLedger()
    const unresolved = await store.listUnresolvedCarrierAttempts()
    const quarantinedInputs = [{ txid: '7f'.repeat(32), vout: 3 }]
    const restored = await restoreCarrierAttemptPins({
      attempts: async () => unresolved.records,
      quarantined: [{ id: 'unreadable', snapshot: { inputs: quarantinedInputs }, reason: 'phase unknown' }],
      reserve,
      pins,
    })
    expect(restored).toEqual(['row', 'unreadable'])
    expect(reserve).toHaveBeenCalledWith([{ txid: coin.txid, vout: coin.vout }])
    expect(reserve).toHaveBeenCalledWith(quarantinedInputs)
    expect(pins.heldFor('row')).toHaveLength(1)
    expect(pins.heldFor('unreadable')).toHaveLength(1)
  })

  it('pins nothing at all when a quarantined row does not name its inputs either', async () => {
    const { store } = await submitted()
    const pins = createCarrierPinLedger()
    const unresolved = await store.listUnresolvedCarrierAttempts()
    const reserve = vi.fn(() => () => {})
    await expect(
      restoreCarrierAttemptPins({
        attempts: async () => unresolved.records,
        quarantined: [{ id: 'unreadable', snapshot: {}, reason: 'phase unknown' }],
        reserve,
        pins,
      }),
    ).rejects.toThrow('unreadable')
    expect(reserve).not.toHaveBeenCalled()
    expect(pins.heldFor('row')).toHaveLength(0)
  })

  it('keeps the row refusable when its refusal event does not land, and finishes it next pass', async () => {
    const { store, submitFill, pins } = await submitted(undefined, undefined, (opened) => ({
      resolve: async () => {
        vi.spyOn(opened as unknown as { recordEvent: () => Promise<void> }, 'recordEvent').mockRejectedValueOnce(
          new Error('event insert failed'),
        )
        return { inputExpiryFloor: { kind: 'height', value: 1_499n } } as never
      },
    }))
    expect(submitFill).not.toHaveBeenCalled()
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('quoted')
    expect((await store.get('row')).state).toBe('filling')
    expect(pins.heldFor('row')).toHaveLength(1)

    const reconcile = observerFor(store, { pins })
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('not_submitted')
    expect((await store.get('row')).state).toBe('refused')
    expect((await store.history('row')).at(-1)).toMatchObject({ from: 'filling', to: 'refused' })
    expect(pins.heldFor('row')).toHaveLength(0)
  })

  it('releases its pin when the refusal commits without its event, and still propagates that error', async () => {
    const { store, pins, coin } = await submitted()
    const cancel = cancellerFor(store, {
      pins,
      chain: {
        getVtxos: async ({ outpoints }) => ({ vtxos: outpoints.map((point) => ({ ...point })) }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      coins: async () => [coin],
    })
    expect(await cancel(await store.get('row'), (await store.readCarrierAttempt('row'))!)).toEqual({
      status: 'pending',
    })
    const cancelling = (await store.readCarrierAttempt('row'))!
    expect(cancelling.phase).toBe('cancelling')
    // A pass-through transaction: the phase is durable, only its event insert failed.
    const { driver } = store as unknown as {
      driver: { transaction: (work: () => Promise<unknown>) => Promise<unknown> }
    }
    vi.spyOn(driver, 'transaction').mockImplementationOnce((work) => work())
    vi.spyOn(store as unknown as { recordEvent: () => Promise<void> }, 'recordEvent').mockRejectedValueOnce(
      new Error('event insert failed'),
    )
    await expect(cancel(await store.get('row'), cancelling)).rejects.toThrow('event insert failed')
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('cancelled')
    expect((await store.get('row')).state).toBe('refused')
    expect((await store.history('row')).at(-1)).toMatchObject({ to: 'filling' })
    expect(pins.heldFor('row')).toHaveLength(0)
    vi.restoreAllMocks()
  })

  it('settles only once the maker output is indexed, through the full carrier or a Taxi-less boot', async () => {
    const { store, pins } = await submitted()
    const graph = await boundGraph(store)
    const finalTx = txOf(graph.ark_tx)
    const checkpoint = txOf(graph.checkpoints[0]!)
    let delivered = false
    const chain = settlementChain(finalTx, checkpoint, () => (delivered ? 0 : 1))
    const cancel = vi.fn(async () => ({ status: 'pending' as const }))
    const reconcile = observerFor(store, { chain, pins, cancel })
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect(cancel).toHaveBeenCalledOnce()
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('submitting')
    expect(pins.heldFor('row')).toHaveLength(1)

    const ctx = { wallet: { arkServerPublicKey: SERVER_KEY, indexerProvider: chain }, identity: solver }
    const reconcileOnly = (await taxiReceiveCarrierObserverFor({ ctx: ctx as never, store, pins })).reconcile
    delivered = true
    expect(await reconcileOnly(await store.get('row'))).toEqual({ status: 'settled', txid: finalTx.id })
    expect(pins.heldFor('row')).toHaveLength(0)
  })

  it('rolls the refusal back with the event row that failed beside it, keeping the pin', async () => {
    const { store, pins, coin } = await submitted()
    const conflicts: string[] = []
    const cancel = cancellerFor(store, {
      pins,
      // Every queried outpoint is present and unspent, so the conflict is built and then seen finalized.
      chain: {
        getVtxos: async ({ outpoints }) => ({ vtxos: outpoints.map((point) => ({ ...point })) }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      ark: () => recordingArk(conflicts),
      coins: async () => [coin],
    })
    const submittingAttempt = (await store.readCarrierAttempt('row'))!
    expect(await cancel(await store.get('row'), submittingAttempt)).toEqual({ status: 'pending' })
    expect(conflicts).toHaveLength(1)
    expect(pins.heldFor('row')).toHaveLength(1)

    const cancelling = (await store.readCarrierAttempt('row'))!
    expect(cancelling.phase).toBe('cancelling')
    vi.spyOn(store as unknown as { recordEvent: () => Promise<void> }, 'recordEvent').mockRejectedValueOnce(
      new Error('event insert failed'),
    )
    await expect(cancel(await store.get('row'), cancelling)).rejects.toThrow('event insert failed')
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('cancelling')
    expect((await store.get('row')).state).toBe('filling')
    expect(pins.heldFor('row')).toHaveLength(1)
    // The conflict is already proven, so the retry records it without submitting a second one.
    expect(await cancel(await store.get('row'), cancelling)).toEqual({ status: 'pending' })
    expect(conflicts).toHaveLength(1)
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('cancelled')
    expect((await store.history('row')).at(-1)).toMatchObject({ from: 'filling', to: 'refused' })
    expect(pins.heldFor('row')).toHaveLength(0)
  })

  /** Prepare fails after the pin is taken, and the cleanup read fails too, so the pin is left behind. */
  const leakedPin = (opened: AssetRfqSwapStore) => {
    vi.spyOn(opened, 'prepareCarrierAttempt').mockRejectedValue(new Error('prepare write failed'))
    vi.spyOn(opened, 'readCarrierAttempt').mockResolvedValueOnce(null).mockRejectedValue(new Error('store read failed'))
  }

  it('releases the pin it took once the no-attempt refusal proves nothing was sent', async () => {
    const { store, pins, outcome } = await submitted(undefined, undefined, (opened) => {
      leakedPin(opened)
      return {}
    })
    expect(String(outcome)).toContain('store read failed')
    expect((await store.get('row')).state).toBe('refused')
    expect(pins.heldFor('row')).toHaveLength(0)
  })

  it('keeps the pin when that refusal cannot commit, and releases it on the next sweep', async () => {
    const { store, pins, outcome } = await submitted(undefined, undefined, (opened) => {
      leakedPin(opened)
      vi.spyOn(opened, 'refuseUnattemptedCarrierFill').mockRejectedValueOnce(new Error('refusal write failed'))
      return {}
    })
    expect(String(outcome)).toContain('store read failed')
    expect((await store.get('row')).state).toBe('filling')
    expect(pins.heldFor('row')).toHaveLength(1)

    vi.restoreAllMocks()
    const reconcile = observerFor(store, { pins })
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect((await store.get('row')).state).toBe('refused')
    expect(pins.heldFor('row')).toHaveLength(0)
  })

  it('gives each page of the Taxi settlement proof a full deadline', async () => {
    const { store, pins } = await submitted()
    const graph = await boundGraph(store)
    const finalTx = txOf(graph.ark_tx)
    const chain = settlementChain(finalTx, txOf(graph.checkpoints[0]!))
    const { txs } = await chain.getVirtualTxs([])
    const pages: number[] = []
    const indexerProvider = {
      ...chain,
      getVirtualTxs: async (_ids: string[], { pageIndex }: { pageIndex: number }) => {
        pages.push(pageIndex)
        await new Promise((resolve) => setTimeout(resolve, 16_000))
        return pageIndex === 0 ? { txs: [txs[0]], page: { current: 1, total: 2, next: 2 } } : { txs: [txs[1]] }
      },
    }
    const ctx = { wallet: { arkServerPublicKey: SERVER_KEY, indexerProvider }, identity: solver }
    const adapter = await taxiReceiveCarrierObserverFor({ ctx: ctx as never, store, pins })
    const row = await store.get('row')
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const proof = adapter.reconcile(row).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(CARRIER_RECONCILE_CHAIN_TIMEOUT_MS)
    expect(pages).toEqual([0, 2])
    expect(pins.heldFor('row')).toHaveLength(1)
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('submitting')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await proof).toEqual({ status: 'settled', txid: finalTx.id })
    expect(pins.heldFor('row')).toHaveLength(0)
  })

  it.each(['getVtxos', 'getVirtualTxs'] as const)(
    'bounds the indexer %s read both carriers make, keeping the attempt, its pin and its replay on a timeout',
    async (stalled) => {
      const { store, pins, unanswered } = await submitted()
      unanswered.add('row')
      const graph = await boundGraph(store)
      // Spent by the bound deposit checkpoint, so the proof goes on to read the graph back.
      const spentBy = stalled === 'getVirtualTxs' ? txOf(graph.checkpoints[0]!).id : undefined
      let stall = true
      const reads: string[] = []
      const answer = <T>(method: typeof stalled, value: T): Promise<T> => {
        if (method !== stalled) return Promise.resolve(value)
        reads.push(method)
        return stall ? new Promise<never>(() => {}) : Promise.resolve(value)
      }
      const chain = {
        getVtxos: (opts: { outpoints: { txid: string; vout: number }[] }) =>
          answer('getVtxos', { vtxos: opts.outpoints.map((at) => ({ ...at, spentBy })) }),
        getVirtualTxs: () => answer('getVirtualTxs', { txs: [] }),
      }
      const posted = captureFetch(() => new Response('{}', { status: 200 }))
      const ctx = { wallet: { arkServerPublicKey: SERVER_KEY, indexerProvider: chain }, identity: solver }
      const full = await carrierFor(store, { chain: chain as never, pins, unanswered })
      const observerOnly = (await taxiReceiveCarrierObserverFor({ ctx: ctx as never, store, pins })).reconcile

      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      const before = await store.readCarrierAttempt('row')
      for (const reconcile of [full, observerOnly]) {
        // Asserted before the clock moves, so the rejection is never momentarily unhandled.
        const drive = expect(reconcile(await store.get('row'))).rejects.toThrow(`the indexer ${stalled} did not answer`)
        await vi.advanceTimersByTimeAsync(CARRIER_RECONCILE_CHAIN_TIMEOUT_MS)
        await drive
        expect(await store.readCarrierAttempt('row')).toEqual(before)
        expect(pins.heldFor('row')).toHaveLength(1)
        expect(posted).toEqual([])
      }
      stall = false
      expect(reads).toHaveLength(2)
      // The adapter holds the replay token in its OWN set, so only a later pass can show it survived.
      await full(await store.get('row')).catch(() => undefined)
      expect(posted).toHaveLength(1)
    },
  )

  it('replays a stored fill to the Taxi its row names, never the one this solver configures', async () => {
    const { store } = await submitted()
    const posted = captureFetch(() => new Response('{}', { status: 500 }))
    const replayVia = async (taxiUrl: string) =>
      (await carrierFor(store, { taxiUrl, unanswered: ['row'] }))(await store.get('row')).catch(
        (error: unknown) => error,
      )
    for (const configured of ['https://taxi-b.example', 'https://taxi.example']) {
      const failed = await replayVia(configured)
      expect(failed).toBeInstanceOf(TaxiError)
      expect(String(failed)).toContain('POST /v1/fills failed with HTTP 500')
    }
    expect(posted).toHaveLength(2)
    expect(posted).toEqual(Array(2).fill('POST https://taxi.example/v1/fills'))
    // The attempt was bound to the Taxi the row named then, so a row naming another is not replayed.
    await (store as unknown as { driver: { run: (text: string, params: unknown[]) => Promise<unknown> } }).driver.run(
      'UPDATE asset_rfq_swap SET carrier_terms = ? WHERE id = ?',
      [serializedCarrierTerms('https://taxi-c.example'), 'row'],
    )
    const refused = await replayVia('https://taxi.example')
    expect(refused).toBeInstanceOf(CarrierReplayUnsentError)
    expect(String(refused)).toContain('is bound to https://taxi.example, not https://taxi-c.example')
    expect(posted).toHaveLength(2)
  })
})
