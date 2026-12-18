/**
 * The directed carrier fill: the offer it rebuilds from, the taker's pre-signature on the deposit
 * arkd gates, and the bytes it posts. The Taxi's server path is replayed offline through the
 * 2.0.0 client's own seal, sign and prepare; its app admission and arkd are not.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { base64, hex } from '@scure/base'
import {
  ArkAddress,
  arkade,
  buildOffchainTx,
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
import { prepareFillSubmission, sealFillGraph, signFillForTaxi, TaxiError } from '@arkade-taxi/client'
import { offerExitDelay, offerScriptFrom } from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import { quotedOfferHexFor } from '@arkade-os/solver-arkade/arkade/quotedOfferSettle.js'
import {
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { AssetRfqSwapStore, type AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { createCarrierPinLedger, restoreCarrierAttemptPins } from '@arkade-os/solver-app/ops/assetRfqTaxi.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import {
  CARRIER_CANCEL_ARK_TIMEOUT_MS,
  createCarrierConflictCanceller,
} from '@arkade-os/solver-app/ops/assetRfqTaxiCancel.js'
import {
  CarrierReplayUnsentError,
  createTaxiReceiveCarrierObserver,
  type CarrierSpentVtxo,
} from '@arkade-os/solver-app/ops/assetRfqTaxiProof.js'
import {
  carrierFillSigner,
  createTaxiReceiveCarrierSettler,
  storedFillRequest,
  type TaxiCarrierSettleDeps,
} from '@arkade-os/solver-app/ops/assetRfqTaxiSettle.js'
import {
  CARRIER_RECONCILE_CHAIN_TIMEOUT_MS,
  completeTaxiReceiveCarrier,
  taxiReceiveCarrierObserverFor,
} from '@arkade-os/solver-app/ops/assetRfqTaxiAdapter.js'
import { TaxiConnectError, TaxiLookupError, TaxiRateLimitedError } from '@arkade-os/solver-app/ops/taxiUrlGuard.js'
import type { CarrierAttempt } from '@arkade-os/solver-corridors/db/carrierAttempt.js'

const seed = (n: number) => new Uint8Array(32).fill(n)
const SERVER_KEY = schnorr.getPublicKey(seed(0x59))
const solver = SingleKey.fromPrivateKey(seed(0x53))
const taxi = SingleKey.fromPrivateKey(seed(0x54))
const solverKey = schnorr.getPublicKey(seed(0x53))
const taxiKey = schnorr.getPublicKey(seed(0x54))
const GATE_SCRIPT = new Uint8Array([0x51])
const gateKey = arkade.computeArkadeScriptPublicKey(SERVER_KEY, GATE_SCRIPT)
const CHECKPOINT = CSVMultisigTapscript.encode({
  timelock: { type: 'blocks', value: 10n },
  pubkeys: [SERVER_KEY],
}).script
const payTo = (n: number) => hex.decode(`5120${hex.encode(schnorr.getPublicKey(seed(n)))}`)
const ASSET = `${'12'.repeat(32)}0000`
const me = hex.encode(solverKey)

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
/** `paid` pays the maker its dust and asset, and the solver its proceeds, as a real fill does. */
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

const keysOn = (psbt: string, index: number) =>
  (Transaction.fromPSBT(base64.decode(psbt)).getInput(index).tapScriptSig ?? [])
    .map(([data]) => hex.encode(data.pubKey))
    .sort()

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
      expect(() => quotedOfferHexFor(derivation)({ ...row, toAmount: 1n })).toThrow('derive')
    },
  )
})

describe('the carrier fill signer', () => {
  it("signs the directed deposit as its taker, and the Taxi's own path carries that signature through", async () => {
    const signed = await carrierFillSigner(solver)(directedFill())
    expect(keysOn(signed.arkTx, 0)).toEqual([me])
    expect(keysOn(signed.checkpoints[0]!, 0)).toEqual([me])
    expect(keysOn(signed.arkTx, 1)).toEqual([me])
    expect(keysOn(signed.arkTx, 2)).toEqual([])

    const sealed = sealFillGraph({ arkTx: signed.arkTx, checkpoints: [...signed.checkpoints], taxiInputIndexes: [2] })
    const partial = await signFillForTaxi({ expected: sealed, bindings: [{ inputIndex: 2, identity: taxi }] })
    const prepared = prepareFillSubmission({ expected: sealed, partial, ownerKeys: { taxi: [hex.encode(taxiKey)] } })
    expect(keysOn(prepared.arkTx, 0)).toEqual([me])
    expect(keysOn(prepared.checkpointTxs[0]!, 0)).toEqual([me])
    expect(keysOn(prepared.arkTx, 2)).toEqual([hex.encode(taxiKey)])
  })

  it('refuses a deposit whose fulfill leaf does not name this solver', async () => {
    await expect(carrierFillSigner(solver)(directedFill([taxiKey, gateKey]))).rejects.toThrow('taker')
  })
})

describe('the carrier fill settle', () => {
  const submitted = async (
    post: () => Promise<never> = async () => ({}) as never,
    contractVersion: string = RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
    over: (opened: AssetRfqSwapStore) => Partial<TaxiCarrierSettleDeps> = () => ({}),
  ) => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    // The native handle must go even when an assertion below never reaches its own close.
    onTestFinished(() => store.close())
    const carrierTerms = {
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
      carrierTerms,
      contractVersion,
    })
    await store.transition('row', 'quoted', 'funded', { deposit_txid: '71'.repeat(32), deposit_vout: 0 })
    await store.transition('row', 'funded', 'filling')
    const funding = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script])
    const coin = {
      txid: '72'.repeat(32),
      vout: 0,
      value: 5_000,
      expiresAtHeight: 2_000,
      assets: [{ assetId: ASSET, amount: 100n }],
      tapTree: funding.encode(),
      forfeitTapLeafScript: funding.leaves[0]!,
      script: hex.encode(funding.pkScript),
    }
    const floor = { kind: 'height' as const, value: 1_500n }
    const atPost: (CarrierAttempt | null)[] = []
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

  it('binds the signed graph before it posts, and posts exactly the bytes it bound', async () => {
    const { store, submitFill, outcome, unanswered, atPost } = await submitted()
    expect(outcome).toEqual({ status: 'submitted' })
    expect(unanswered.size).toBe(0)
    const bound = (await store.readCarrierAttempt('row'))!
    const graph = bound.binding!.graph as { ark_tx: string; checkpoints: string[] }
    expect(bound.phase).toBe('submitting')
    expect(atPost).toEqual([bound])
    expect(keysOn(graph.ark_tx, 0)).toEqual([me])
    expect(submitFill).toHaveBeenCalledOnce()
    expect(submitFill.mock.calls[0]![0]).toMatchObject({
      operationId: 'row',
      quoteId: 'q-1',
      arkTx: graph.ark_tx,
      checkpoints: graph.checkpoints,
      taxiInputIndexes: [2],
      covenantOutputIndex: 0,
      assetUnits: 100n,
      validUntil: bound.binding!.expires_at,
    })
    await store.close()
  })

  it('refuses a row quoted on another contract before it pins or posts anything', async () => {
    const { store, submitFill, pins, outcome } = await submitted(undefined, RFQ_ASSET_SWAP_DIRECTED_NONCE)
    expect(String(outcome)).toContain(`fills ${RFQ_ASSET_SWAP_DIRECTED_NONCE_V2} only`)
    expect(submitFill).not.toHaveBeenCalled()
    expect(pins.heldFor('row')).toHaveLength(0)
    expect(await store.readCarrierAttempt('row')).toBeNull()
    expect((await store.get('row')).state).toBe('refused')
    await store.close()
  })

  it('never latches a fill past the deadline the Taxi now grants, even when the covenant still verifies', async () => {
    const { store, submitFill, pins, wallet, outcome, unanswered } = await submitted(undefined, undefined, () => ({
      resolve: async () => ({ inputExpiryFloor: { kind: 'height', value: 1_500n }, expiresAt: 1_500 }) as never,
    }))
    expect(String(outcome)).toContain('is bound until 1530 and the Taxi now serves 1500')
    expect(submitFill).not.toHaveBeenCalled()
    expect(unanswered.size).toBe(0)
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('not_submitted')
    expect(pins.heldFor('row')).toHaveLength(0)
    expect(wallet.reserved()).toEqual(new Set())
    await store.close()
  })

  it('replays the stored bytes once when the fill is not yet seen, and leaves the rest to the conflict', async () => {
    const { store, submitFill } = await submitted()
    const unanswered = new Set(['row'])
    const cancel = vi.fn(async () => ({ status: 'pending' as const }))
    const resubmit = vi.fn(async (row: AssetRfqSwapRow, attempt: CarrierAttempt) => {
      await submitFill(storedFillRequest(row, attempt))
    })
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) },
      pins: createCarrierPinLedger(),
      cancel,
      resubmit,
      unanswered,
    }).reconcile
    const row = await store.get('row')
    expect(await reconcile(row)).toEqual({ status: 'pending' })
    expect(await reconcile(row)).toEqual({ status: 'pending' })
    expect(resubmit).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(submitFill.mock.calls[1]![0]).toEqual(submitFill.mock.calls[0]![0])
    await store.close()
  })

  it('posts nothing when it reconciles with no replay, and keeps the pin for the conflict', async () => {
    const { store, submitFill, pins } = await submitted()
    const cancel = vi.fn(async () => ({ status: 'pending' as const }))
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) },
      pins,
      cancel,
    }).reconcile
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(submitFill).toHaveBeenCalledOnce()
    expect(pins.heldFor('row')).toHaveLength(1)
    await store.close()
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
    await store.close()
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
    await store.close()
  })

  // Both spellings are live: the vendored client's own Taxi answers the first, a later one the second.
  it.each(['fill_submission_ambiguous', 'swap_fill_submission_ambiguous'])(
    'keeps an attempt answered %s pinned and observable, and never replays it',
    async (code) => {
      const reply = new TaxiError(code, 'fill submission is ambiguous (ambiguous: reconcile before retrying)')
      const { store, pins, outcome, unanswered } = await submitted(async () => {
        throw reply
      })
      expect(outcome).toBe(reply)
      expect(unanswered).toEqual(new Set())
      expect((await store.readCarrierAttempt('row'))?.phase).toBe('submitting')
      expect(pins.heldFor('row')).toHaveLength(1)
      expect((await store.get('row')).state).toBe('filling')
      await store.close()
    },
  )

  it('keeps a POST that timed out as submitted, pinned, for reconciliation rather than release', async () => {
    const timedOut = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const { store, pins, wallet, coin, outcome, unanswered } = await submitted(async () => {
      throw timedOut
    })
    expect(unanswered).toEqual(new Set(['row']))
    expect(outcome).toBe(timedOut)
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('submitting')
    expect(pins.heldFor('row')).toHaveLength(1)
    expect(wallet.reserved()).toEqual(new Set([`${coin.txid}:${coin.vout}`]))
    expect((await store.get('row')).state).toBe('filling')

    const replayed: unknown[] = []
    const cancel = vi.fn(async () => ({ status: 'pending' as const }))
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) },
      pins,
      cancel,
      resubmit: async (row, attempt) => void replayed.push(storedFillRequest(row, attempt)),
      unanswered,
    }).reconcile
    const row = await store.get('row')
    expect(await reconcile(row)).toEqual({ status: 'pending' })
    expect(await reconcile(row)).toEqual({ status: 'pending' })
    expect(replayed).toEqual([storedFillRequest(row, (await store.readCarrierAttempt('row'))!)])
    expect(cancel).toHaveBeenCalledOnce()
    await store.close()
  })

  it('still reports the rebuild failure when the cleanup read fails too, and keeps the pin', async () => {
    let reads = 0
    const { store, submitFill, pins, outcome } = await submitted(undefined, undefined, (opened) => {
      const read = opened.readCarrierAttempt.bind(opened)
      vi.spyOn(opened, 'readCarrierAttempt').mockImplementation(async (id) => {
        if (++reads > 1) throw new Error('cleanup read failed')
        return read(id)
      })
      return {
        fill: {
          rebuild: async () => {
            throw new Error('rebuild failed')
          },
          sign: carrierFillSigner(solver),
        },
      }
    })
    expect(submitFill).not.toHaveBeenCalled()
    expect(String(outcome)).toContain('rebuild failed')
    expect((outcome as AggregateError).errors).toEqual([new Error('rebuild failed'), new Error('cleanup read failed')])
    expect(pins.heldFor('row')).toHaveLength(1)
    expect((await store.get('row')).state).toBe('filling')
  })

  it('sends the fill when a store read fails after the latch: the CAS is the last fallible step', async () => {
    const { store, submitFill, pins, unanswered, atPost } = await submitted(undefined, undefined, (opened) => {
      const mark = opened.markCarrierAttemptSubmitting.bind(opened)
      vi.spyOn(opened, 'markCarrierAttemptSubmitting').mockImplementation(async (id, expected) => {
        const marked = await mark(id, expected)
        if (marked) vi.spyOn(opened, 'readCarrierAttempt').mockRejectedValue(new Error('read failed'))
        return marked
      })
      return {}
    })
    expect(submitFill).toHaveBeenCalledOnce()
    expect(atPost.map((attempt) => attempt?.phase)).toEqual(['submitting'])
    expect(unanswered.size).toBe(0)
    expect(pins.heldFor('row')).toHaveLength(1)
    await expect(store.readCarrierAttempt('row')).rejects.toThrow('read failed')
    await store.close()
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

    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) },
      pins,
      cancel: async () => ({ status: 'pending' as const }),
    }).reconcile
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('not_submitted')
    expect((await store.get('row')).state).toBe('refused')
    expect((await store.history('row')).at(-1)).toMatchObject({ from: 'filling', to: 'refused' })
    expect(pins.heldFor('row')).toHaveLength(0)
    await store.close()
  })

  it('releases its pin when the refusal commits without its event, and still propagates that error', async () => {
    const { store, pins, coin } = await submitted()
    const cancel = createCarrierConflictCanceller({
      store,
      chain: {
        getVtxos: async ({ outpoints }) => ({ vtxos: outpoints.map((point) => ({ ...point })) }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      pins,
      ark: () => ({
        submitTx: async (arkTx: string, checkpoints: string[]) =>
          ({ arkTxid: Transaction.fromPSBT(base64.decode(arkTx)).id, signedCheckpointTxs: checkpoints }) as never,
        finalizeTx: async () => {},
        getPendingTxs: async () => [],
      }),
      serverUnrollScript: () =>
        CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER_KEY] }),
      signer: solver,
      coins: async () => [coin],
      solverKeys: [me],
      serverKey: () => SERVER_KEY,
      now: () => 100_000,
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
    await store.close()
  })

  it('does not post a fill whose deadline passed while its durable writes were in flight', async () => {
    let late = false
    const { store, submitFill, pins, outcome, unanswered } = await submitted(undefined, undefined, (opened) => {
      const mark = opened.markCarrierAttemptSubmitting.bind(opened)
      vi.spyOn(opened, 'markCarrierAttemptSubmitting').mockImplementation(async (id, expected) => {
        const marked = await mark(id, expected)
        late = true
        return marked
      })
      return { now: () => (late ? 9_000 : 1_000) }
    })
    expect(String(outcome)).toContain('expired')
    expect(submitFill).not.toHaveBeenCalled()
    expect(unanswered.size).toBe(0)
    // Latched but provably never sent, so it resolves as unsent here rather than waiting out the
    // conflict bound: both POST sites refuse an expired request.
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('not_submitted')
    expect((await store.get('row')).state).toBe('refused')
    expect((await store.history('row')).at(-1)).toMatchObject({ from: 'filling', to: 'refused' })
    expect(pins.heldFor('row')).toHaveLength(0)
    const cancel = vi.fn(async () => ({ status: 'pending' as const }))
    const resubmit = vi.fn(async () => {})
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) },
      pins,
      cancel,
      resubmit,
      unanswered,
    }).reconcile
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect(resubmit).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    await store.close()
  })

  it('keeps an expired fill latched and pinned when its unsent resolution cannot commit', async () => {
    let late = false
    const { store, submitFill, pins, unanswered } = await submitted(undefined, undefined, (opened) => {
      const mark = opened.markCarrierAttemptSubmitting.bind(opened)
      vi.spyOn(opened, 'markCarrierAttemptSubmitting').mockImplementation(async (id, expected) => {
        const marked = await mark(id, expected)
        late = true
        return marked
      })
      vi.spyOn(opened, 'refuseExpiredCarrierAttempt').mockRejectedValue(new Error('refusal write failed'))
      return { now: () => (late ? 9_000 : 1_000) }
    })
    expect(submitFill).not.toHaveBeenCalled()
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('submitting')
    expect(pins.heldFor('row')).toHaveLength(1)
    expect(unanswered.size).toBe(0)
    await store.close()
  })

  it('settles only once the maker output is indexed, not when arkd merely holds the graph', async () => {
    const { store, pins } = await submitted()
    const graph = (await store.readCarrierAttempt('row'))!.binding!.graph as { ark_tx: string; checkpoints: string[] }
    const finalTx = Transaction.fromPSBT(base64.decode(graph.ark_tx))
    const checkpoint = Transaction.fromPSBT(base64.decode(graph.checkpoints[0]!))
    let delivered = false
    const chain = {
      getVtxos: async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({
        vtxos: outpoints.flatMap((point) =>
          point.txid === '71'.repeat(32)
            ? [{ ...point, spentBy: checkpoint.id }]
            : point.txid === finalTx.id && point.vout === (delivered ? 0 : 1)
              ? [point]
              : [],
        ),
      }),
      getVirtualTxs: async () => ({ txs: [base64.encode(checkpoint.toPSBT()), base64.encode(finalTx.toPSBT())] }),
    }
    const cancel = vi.fn(async () => ({ status: 'pending' as const }))
    const reconcile = createTaxiReceiveCarrierObserver({ store, chain, pins, cancel }).reconcile
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect(cancel).toHaveBeenCalledOnce()
    expect((await store.readCarrierAttempt('row'))?.phase).toBe('submitting')
    expect(pins.heldFor('row')).toHaveLength(1)
    delivered = true
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'settled', txid: finalTx.id })
    expect(pins.heldFor('row')).toHaveLength(0)
    await store.close()
  })

  it('proves the same fill through the reconcile-only carrier a Taxi-less boot builds', async () => {
    const { store, pins } = await submitted()
    const graph = (await store.readCarrierAttempt('row'))!.binding!.graph as { ark_tx: string; checkpoints: string[] }
    const finalTx = Transaction.fromPSBT(base64.decode(graph.ark_tx))
    const checkpoint = Transaction.fromPSBT(base64.decode(graph.checkpoints[0]!))
    const ctx = {
      wallet: {
        arkServerPublicKey: SERVER_KEY,
        indexerProvider: {
          getVtxos: async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({
            vtxos: outpoints.flatMap((point) =>
              point.txid === '71'.repeat(32)
                ? [{ ...point, spentBy: checkpoint.id }]
                : point.txid === finalTx.id && point.vout === 0
                  ? [point]
                  : [],
            ),
          }),
          getVirtualTxs: async () => ({ txs: [base64.encode(checkpoint.toPSBT()), base64.encode(finalTx.toPSBT())] }),
        },
      },
      identity: solver,
    }
    const { reconcile } = await taxiReceiveCarrierObserverFor({ ctx: ctx as never, store, pins })
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'settled', txid: finalTx.id })
    expect(pins.heldFor('row')).toHaveLength(0)
    await store.close()
  })

  it('spends a pinned coin through the same checkpoint the fill does, so only arkTxId separates them', () => {
    const funding = new VtxoScript([MultisigTapscript.encode({ pubkeys: [solverKey, SERVER_KEY] }).script])
    const pinned = {
      txid: '72'.repeat(32),
      vout: 0,
      value: 5_000,
      tapLeafScript: funding.leaves[0]!,
      tapTree: funding.encode(),
    }
    const unroll = CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER_KEY] })
    const spendTo = (script: Uint8Array, amount: bigint) => buildOffchainTx([pinned], [{ script, amount }], unroll)
    const asFill = spendTo(payTo(0xa1), 4_000n)
    const asConflict = spendTo(payTo(0xc3), 5_000n)
    // The premise `evidenceOf` rests on: a shared spentBy is undecidable, so it must not mean "spent".
    expect(asConflict.checkpoints[0]!.id).toBe(asFill.checkpoints[0]!.id)
    expect(asConflict.arkTx.id).not.toBe(asFill.arkTx.id)
  })

  it('builds no conflict for a pinned input the indexer calls spent without naming a spender', async () => {
    const { store, pins, coin } = await submitted()
    const conflicts: string[] = []
    const canceller = (over: Record<string, unknown>) =>
      createCarrierConflictCanceller({
        store,
        chain: {
          getVtxos: async ({ outpoints }) => ({ vtxos: outpoints.map((point) => ({ ...point, ...over })) }),
          getVirtualTxs: async () => ({ txs: [] }),
        },
        pins,
        ark: () => ({
          submitTx: async (arkTx: string, checkpoints: string[]) => {
            const tx = Transaction.fromPSBT(base64.decode(arkTx))
            conflicts.push(tx.id)
            return { arkTxid: tx.id, signedCheckpointTxs: checkpoints } as never
          },
          finalizeTx: async () => {},
          getPendingTxs: async () => [],
        }),
        serverUnrollScript: () =>
          CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER_KEY] }),
        signer: solver,
        coins: async () => [coin],
        solverKeys: [me],
        serverKey: () => SERVER_KEY,
        now: () => 100_000,
      })
    const attempt = (await store.readCarrierAttempt('row'))!
    for (const over of [{ isSpent: true }, { isSwept: true }]) {
      expect(await canceller(over)(await store.get('row'), attempt)).toEqual({ status: 'pending' })
      expect(conflicts).toEqual([])
      expect((await store.readCarrierAttempt('row'))?.phase).toBe('submitting')
      expect(pins.heldFor('row')).toHaveLength(1)
    }
    await store.close()
  })

  it('parks on a foreign spender even when a sibling input is unindexed or unattributed', async () => {
    const { store, pins } = await submitted()
    const stored = (await store.readCarrierAttempt('row'))!
    const [held, quiet] = [
      { txid: '72'.repeat(32), vout: 0 },
      { txid: '73'.repeat(32), vout: 0 },
    ]
    const foreign = 'ee'.repeat(32)
    for (const inputs of [
      [held, quiet],
      [quiet, held],
    ]) {
      for (const over of [null, { isSpent: true }, { isSwept: true }]) {
        const cancel = createCarrierConflictCanceller({
          store,
          chain: {
            getVtxos: async ({ outpoints }) => ({
              vtxos: outpoints.flatMap((point): CarrierSpentVtxo[] =>
                point.txid !== quiet.txid ? [{ ...point, spentBy: foreign }] : over ? [{ ...point, ...over }] : [],
              ),
            }),
            getVirtualTxs: async () => ({ txs: [] }),
          },
          pins,
          ark: () => {
            throw new Error('a stuck attempt sends nothing')
          },
          serverUnrollScript: () =>
            CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER_KEY] }),
          signer: solver,
          coins: async () => [],
          solverKeys: [me],
          serverKey: () => SERVER_KEY,
          now: () => 100_000,
        })
        const attempt = { ...stored, snapshot: { ...stored.snapshot, inputs } }
        expect(await cancel(await store.get('row'), attempt)).toEqual({
          status: 'stuck',
          reason: `carrier input spent by ${foreign}, which is neither the fill nor its conflict`,
        })
        expect(pins.heldFor('row')).toHaveLength(1)
      }
    }
    await store.close()
  })

  it('rolls the refusal back with the event row that failed beside it, keeping the pin', async () => {
    const { store, pins, coin } = await submitted()
    const conflicts: string[] = []
    const cancel = createCarrierConflictCanceller({
      store,
      // Every queried outpoint is present and unspent, so the conflict is built and then seen finalized.
      chain: {
        getVtxos: async ({ outpoints }) => ({ vtxos: outpoints.map((point) => ({ ...point })) }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      pins,
      ark: () => ({
        submitTx: async (arkTx: string, checkpoints: string[]) => {
          const tx = Transaction.fromPSBT(base64.decode(arkTx))
          conflicts.push(tx.id)
          return { arkTxid: tx.id, signedCheckpointTxs: checkpoints } as never
        },
        finalizeTx: async () => {},
        getPendingTxs: async () => [],
      }),
      serverUnrollScript: () =>
        CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER_KEY] }),
      signer: solver,
      coins: async () => [coin],
      solverKeys: [me],
      serverKey: () => SERVER_KEY,
      now: () => 100_000,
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
    await store.close()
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
    await store.close()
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
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) },
      pins,
      cancel: async () => ({ status: 'pending' }),
    }).reconcile
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'pending' })
    expect((await store.get('row')).state).toBe('refused')
    expect(pins.heldFor('row')).toHaveLength(0)
    await store.close()
  })

  it('bounds each arkd call the conflict makes, keeping the stored bytes and the pin on a timeout', async () => {
    const { store, pins, coin } = await submitted()
    const stalls = { submitTx: false, finalizeTx: false, getPendingTxs: false }
    let duplicate = false
    const stalled = <T>(at: keyof typeof stalls, answer: () => T): Promise<T> =>
      stalls[at] ? new Promise<T>(() => {}) : Promise.resolve(answer())
    // One per call: a canceller refuses a second POST while its first is outstanding, which these
    // stalls never answer, and the bounding asserted here is per call rather than per canceller.
    const canceller = () =>
      createCarrierConflictCanceller({
        store,
        // Only the pinned coin is indexed, so the conflict output never proves finalize.
        chain: {
          getVtxos: async ({ outpoints }) => ({
            vtxos: outpoints.filter((point) => point.txid === coin.txid).map((point) => ({ ...point })),
          }),
          getVirtualTxs: async () => ({ txs: [] }),
        },
        pins,
        ark: () => ({
          submitTx: (arkTx: string, checkpoints: string[]) =>
            stalled('submitTx', () => {
              const tx = Transaction.fromPSBT(base64.decode(arkTx))
              if (duplicate) throw new Error(`duplicated offchain tx ${tx.id}`)
              return { arkTxid: tx.id, signedCheckpointTxs: checkpoints } as never
            }),
          finalizeTx: () => stalled('finalizeTx', () => undefined),
          getPendingTxs: () => stalled('getPendingTxs', () => [] as never),
        }),
        serverUnrollScript: () =>
          CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER_KEY] }),
        signer: solver,
        coins: async () => [coin],
        solverKeys: [me],
        serverKey: () => SERVER_KEY,
        now: () => 100_000,
      })
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const timesOut = async (at: keyof typeof stalls, attempt: CarrierAttempt) => {
      stalls[at] = true
      // Asserted before the clock moves, so the rejection is never momentarily unhandled.
      const drive = expect(canceller()(await store.get('row'), attempt)).rejects.toThrow('did not answer within')
      await vi.advanceTimersByTimeAsync(CARRIER_CANCEL_ARK_TIMEOUT_MS)
      await drive
      stalls[at] = false
    }

    await timesOut('submitTx', (await store.readCarrierAttempt('row'))!)
    const cancelling = (await store.readCarrierAttempt('row'))!
    expect(cancelling.phase).toBe('cancelling')
    expect(cancelling.binding!.conflict).toBeDefined()
    expect(pins.heldFor('row')).toHaveLength(1)

    await timesOut('finalizeTx', cancelling)
    duplicate = true
    await timesOut('getPendingTxs', cancelling)
    expect((await store.readCarrierAttempt('row'))!.binding!.conflict).toEqual(cancelling.binding!.conflict)
    expect(pins.heldFor('row')).toHaveLength(1)
    await store.close()
  })

  it('starts no second conflict POST while the first is still outstanding, and resends once it settles', async () => {
    const { store, pins, coin } = await submitted()
    const calls = { submitTx: 0, finalizeTx: 0, getPendingTxs: 0 }
    const replies: (() => void)[] = []
    let stall: keyof typeof calls | 'none' = 'none'
    let duplicate = false
    let finalizeFails = false
    let indexed = false
    // A stalled call is parked rather than dropped, so the pass after it settles can resend.
    const answered = <T>(at: keyof typeof calls, answer: () => T): Promise<T> => {
      calls[at] += 1
      const settle = (resolve: (value: T) => void, reject: (error: unknown) => void): void => {
        try {
          resolve(answer())
        } catch (error) {
          reject(error)
        }
      }
      return new Promise<T>((resolve, reject) => {
        if (stall === at) replies.push(() => settle(resolve, reject))
        else settle(resolve, reject)
      })
    }
    const cancel = createCarrierConflictCanceller({
      store,
      chain: {
        getVtxos: async ({ outpoints }) => ({
          vtxos: outpoints.filter((point) => indexed || point.txid === coin.txid).map((point) => ({ ...point })),
        }),
        getVirtualTxs: async () => ({ txs: [] }),
      },
      pins,
      ark: () => ({
        submitTx: (arkTx: string, checkpoints: string[]) =>
          answered('submitTx', () => {
            const tx = Transaction.fromPSBT(base64.decode(arkTx))
            if (duplicate) throw new Error(`duplicated offchain tx ${tx.id}`)
            return { arkTxid: tx.id, signedCheckpointTxs: checkpoints } as never
          }),
        finalizeTx: () =>
          answered('finalizeTx', () => {
            if (finalizeFails) throw new Error('arkd closed the connection')
          }),
        getPendingTxs: () => answered('getPendingTxs', () => [] as never),
      }),
      serverUnrollScript: () =>
        CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [SERVER_KEY] }),
      signer: solver,
      coins: async () => [coin],
      solverKeys: [me],
      serverKey: () => SERVER_KEY,
      now: () => 100_000,
    })
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const timesOut = async (at: keyof typeof calls, attempt: CarrierAttempt) => {
      stall = at
      const drive = expect(cancel(await store.get('row'), attempt)).rejects.toThrow('did not answer within')
      await vi.advanceTimersByTimeAsync(CARRIER_CANCEL_ARK_TIMEOUT_MS)
      await drive
      stall = 'none'
    }
    const answers = async () => {
      replies.shift()!()
      await vi.advanceTimersByTimeAsync(0)
    }

    await timesOut('submitTx', (await store.readCarrierAttempt('row'))!)
    const cancelling = (await store.readCarrierAttempt('row'))!
    expect(cancelling.phase).toBe('cancelling')
    expect(calls.submitTx).toBe(1)

    const blocked = async (at: keyof typeof calls) => {
      const sent = calls[at]
      await expect(cancel(await store.get('row'), cancelling)).rejects.toThrow('is still outstanding')
      expect(calls[at]).toBe(sent)
    }
    await blocked('submitTx')
    expect((await store.readCarrierAttempt('row'))!.binding!.conflict).toEqual(cancelling.binding!.conflict)
    expect(pins.heldFor('row')).toHaveLength(1)

    await answers()
    expect(await cancel(await store.get('row'), cancelling)).toEqual({ status: 'pending' })
    expect(calls.submitTx).toBe(2)

    await timesOut('finalizeTx', cancelling)
    expect(calls.finalizeTx).toBe(2)
    await blocked('finalizeTx')
    // The parked write fails, so the guard is proven to clear on rejection as well as on an answer.
    finalizeFails = true
    await answers()
    await expect(cancel(await store.get('row'), cancelling)).rejects.toThrow('arkd closed the connection')
    expect(calls.finalizeTx).toBe(3)
    finalizeFails = false

    // The lookup is a READ: it stays re-askable while an earlier one is outstanding, as the
    // finalize it recovers may be resumable only by another signer.
    duplicate = true
    await timesOut('getPendingTxs', cancelling)
    expect(calls.getPendingTxs).toBe(1)
    await expect(cancel(await store.get('row'), cancelling)).rejects.toThrow('holds no pending copy')
    expect(calls.getPendingTxs).toBe(2)

    duplicate = false
    await timesOut('submitTx', cancelling)
    // An outstanding submit stops no evidence read: the conflict is now indexed, so the row is refused.
    indexed = true
    expect(await cancel(await store.get('row'), cancelling)).toEqual({ status: 'pending' })
    expect((await store.readCarrierAttempt('row'))!.phase).toBe('cancelled')
    expect(pins.heldFor('row')).toHaveLength(0)
    await store.close()
  })

  it.each(['getVtxos', 'getVirtualTxs'] as const)(
    'bounds the indexer %s read both carriers make, keeping the attempt, its pin and its replay on a timeout',
    async (stalled) => {
      const { store, pins, unanswered } = await submitted()
      unanswered.add('row')
      const graph = (await store.readCarrierAttempt('row'))!.binding!.graph as { checkpoints: string[] }
      // Spent by the bound deposit checkpoint, so the proof goes on to read the graph back.
      const spentBy =
        stalled === 'getVirtualTxs' ? Transaction.fromPSBT(base64.decode(graph.checkpoints[0]!)).id : undefined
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
      const posted: string[] = []
      vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        posted.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        return new Response('{}', { status: 200 })
      })
      onTestFinished(() => {
        vi.unstubAllGlobals()
      })
      const ctx = { wallet: { arkServerPublicKey: SERVER_KEY, indexerProvider: chain }, identity: solver }
      const full = completeTaxiReceiveCarrier({} as never, {
        taxiUrl: 'https://taxi.example',
        policy: { isMainnet: false, allowPrivate: true },
        store,
        chain: chain as never,
        pins,
        coins: async () => [],
        reserved: () => new Set(),
        reserve: () => () => {},
        wallet: {} as never,
        identity: solver,
        operatorUrl: 'http://arkd.invalid',
        dustSats: 330n,
        offerHex: () => '00',
        proceedsAddress: new ArkAddress(SERVER_KEY, solverKey, 'tark').encode(),
        solverKeys: [me],
        serverKey: () => SERVER_KEY,
        now: () => 1_000,
        unanswered,
      }).reconcile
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
      await store.close()
    },
  )

  it.each([
    ['the limiter', () => new TaxiRateLimitedError('taxi host is rate-limited: taxi.example')],
    ['a failed pinned lookup', () => new TaxiLookupError(new Error('getaddrinfo EAI_AGAIN taxi.example'))],
    ['a refused connection', () => new TaxiConnectError(new Error('connect ECONNREFUSED 203.0.113.7:443'))],
  ])(
    'keeps the replay token for a refusal by %s before the POST, and spends it for a failure after one',
    async (_, refusal) => {
      const { store, pins } = await submitted()
      // Both refuse inside the client's own fetch, so the client wraps them exactly like this.
      let reply: () => Response = () => {
        throw refusal()
      }
      let reached = 0
      vi.stubGlobal('fetch', async () => {
        reached += 1
        return reply()
      })
      onTestFinished(() => {
        vi.unstubAllGlobals()
      })
      // ONE adapter across every pass: the replay token is its state, not the caller's.
      const reconcile = completeTaxiReceiveCarrier({} as never, {
        taxiUrl: 'https://taxi.example',
        policy: { isMainnet: false, allowPrivate: true },
        store,
        chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) } as never,
        pins,
        coins: async () => [],
        reserved: () => new Set(),
        reserve: () => () => {},
        wallet: {} as never,
        identity: solver,
        operatorUrl: 'http://arkd.invalid',
        dustSats: 330n,
        offerHex: () => '00',
        proceedsAddress: new ArkAddress(SERVER_KEY, solverKey, 'tark').encode(),
        solverKeys: [me],
        serverKey: () => SERVER_KEY,
        now: () => 1_000,
        unanswered: ['row'],
      }).reconcile
      const pass = async () =>
        reconcile(await store.get('row')).then(
          (outcome) => outcome,
          (error: unknown) => error,
        )

      expect(await pass()).toBeInstanceOf(CarrierReplayUnsentError)
      expect(reached).toBe(1)

      reply = () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.error(new Error('connection reset while reading the reply')),
          }),
          { status: 200 },
        )
      const lostReply = await pass()
      expect(lostReply).toBeInstanceOf(Error)
      expect(lostReply).not.toBeInstanceOf(CarrierReplayUnsentError)
      expect(reached).toBe(2)

      // The token is spent, so this pass must reach the conflict instead of posting again.
      expect(await pass()).toEqual({ status: 'pending' })
      expect(reached).toBe(2)
      expect(pins.heldFor('row')).toHaveLength(1)
      await store.close()
    },
  )

  it('replays a stored fill to the Taxi its row names, never the one this solver configures', async () => {
    const { store } = await submitted()
    const posted: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      posted.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      return new Response('{}', { status: 500 })
    })
    const replayVia = async (taxiUrl: string) =>
      completeTaxiReceiveCarrier({} as never, {
        taxiUrl,
        policy: { isMainnet: false, allowPrivate: true },
        store,
        chain: { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) } as never,
        pins: createCarrierPinLedger(),
        coins: async () => [],
        reserved: () => new Set(),
        reserve: () => () => {},
        wallet: {} as never,
        identity: solver,
        operatorUrl: 'http://arkd.invalid',
        dustSats: 330n,
        offerHex: () => '00',
        proceedsAddress: new ArkAddress(SERVER_KEY, solverKey, 'tark').encode(),
        solverKeys: [me],
        serverKey: () => SERVER_KEY,
        now: () => 1_000,
        unanswered: ['row'],
      })
        .reconcile(await store.get('row'))
        .catch((error: unknown) => error)
    try {
      for (const configured of ['https://taxi-b.example', 'https://taxi.example']) {
        const failed = await replayVia(configured)
        expect(failed).toBeInstanceOf(TaxiError)
        expect(String(failed)).toContain('POST /v1/fills failed with HTTP 500')
      }
      expect(posted).toHaveLength(2)
      expect(posted.filter((url) => url.startsWith('https://taxi.example/'))).toHaveLength(2)
      // The attempt was bound to the Taxi the row named then, so a row naming another is not replayed.
      await (store as unknown as { driver: { run: (text: string, params: unknown[]) => Promise<unknown> } }).driver.run(
        'UPDATE asset_rfq_swap SET carrier_terms = ? WHERE id = ?',
        [
          JSON.stringify({
            mode: 'recycle_receiver',
            quote_id: 'q-1',
            physical_sats: '330',
            loan_sats: '330',
            receipt_sats: '0',
            service_fare_sats: '0',
            priced_sats: '0',
            expires_at: 1_600,
            taxi_url: 'https://taxi-c.example',
            taxi_key: 'cc'.repeat(32),
          }),
          'row',
        ],
      )
      const refused = await replayVia('https://taxi.example')
      expect(refused).toBeInstanceOf(CarrierReplayUnsentError)
      expect(String(refused)).toContain('is bound to https://taxi.example, not https://taxi-c.example')
      expect(posted).toHaveLength(2)
    } finally {
      vi.unstubAllGlobals()
      await store.close()
    }
  })

  it('forgets the replay token of a settled row, also when it reads the attempt already settled', async () => {
    const { store, pins } = await submitted()
    const graph = (await store.readCarrierAttempt('row'))!.binding!.graph as { ark_tx: string; checkpoints: string[] }
    const finalTx = Transaction.fromPSBT(base64.decode(graph.ark_tx))
    const checkpoint = Transaction.fromPSBT(base64.decode(graph.checkpoints[0]!))
    const unanswered = new Set(['row'])
    const getVtxos = vi.fn(async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({
      vtxos: outpoints.map((point) => (point.txid === '71'.repeat(32) ? { ...point, spentBy: checkpoint.id } : point)),
    }))
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: {
        getVtxos,
        getVirtualTxs: async () => ({ txs: [base64.encode(checkpoint.toPSBT()), base64.encode(finalTx.toPSBT())] }),
      },
      pins,
      cancel: async () => ({ status: 'pending' as const }),
      resubmit: async () => {},
      unanswered,
    }).reconcile
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'settled', txid: finalTx.id })
    expect(unanswered.size).toBe(0)

    const reads = getVtxos.mock.calls.length
    unanswered.add('row')
    expect(await reconcile(await store.get('row'))).toEqual({ status: 'settled', txid: finalTx.id })
    expect(unanswered.size).toBe(0)
    expect(getVtxos).toHaveBeenCalledTimes(reads)
    await store.close()
  })

  it('raises the same read error again once a read in between has succeeded', async () => {
    const { store, pins } = await submitted()
    let down = true
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: {
        getVtxos: async () => {
          if (down) throw new Error('indexer unavailable')
          return { vtxos: [] }
        },
        getVirtualTxs: async () => ({ txs: [] }),
      },
      pins,
      cancel: async () => ({ status: 'pending' as const }),
    }).reconcile
    const row = await store.get('row')
    await expect(reconcile(row)).rejects.toThrow('indexer unavailable')
    expect(await reconcile(row)).toEqual({ status: 'pending' })
    down = false
    expect(await reconcile(row)).toEqual({ status: 'pending' })
    down = true
    await expect(reconcile(row)).rejects.toThrow('indexer unavailable')
    await store.close()
  })

  it('keeps the replay available when the replay provably sent nothing', async () => {
    const { store, pins } = await submitted()
    const unanswered = new Set(['row'])
    const chain = { getVtxos: async () => ({ vtxos: [] }), getVirtualTxs: async () => ({ txs: [] }) }
    const cancel = vi.fn(async () => ({ status: 'pending' as const }))
    const observer = (resubmit: () => Promise<void>) =>
      createTaxiReceiveCarrierObserver({ store, chain, pins, cancel, resubmit, unanswered }).reconcile
    const row = await store.get('row')
    await expect(
      observer(async () => {
        throw new CarrierReplayUnsentError('bound to another Taxi')
      })(row),
    ).rejects.toThrow('bound to another Taxi')
    expect(unanswered).toEqual(new Set(['row']))
    await expect(
      observer(async () => {
        throw new Error('the POST may have landed')
      })(row),
    ).rejects.toThrow('may have landed')
    expect(unanswered.size).toBe(0)
    expect(cancel).not.toHaveBeenCalled()
    await store.close()
  })

  it('raises a contradiction even after a transient read error was raised for the row', async () => {
    const { store } = await submitted()
    const graph = (await store.readCarrierAttempt('row'))!.binding!.graph as { checkpoints: string[] }
    const forged = Transaction.fromPSBT(base64.decode(graph.checkpoints[0]!))
    forged.updateInput(0, { witnessUtxo: { ...forged.getInput(0).witnessUtxo!, amount: 1n } }, true)
    let down = true
    const reconcile = createTaxiReceiveCarrierObserver({
      store,
      chain: {
        getVtxos: async () => {
          if (down) throw new Error('indexer unavailable')
          return { vtxos: [{ txid: '71'.repeat(32), vout: 0, spentBy: forged.id }] }
        },
        getVirtualTxs: async () => ({ txs: [base64.encode(forged.toPSBT())] }),
      },
      pins: createCarrierPinLedger(),
      cancel: async () => ({ status: 'pending' as const }),
    }).reconcile
    const row = await store.get('row')
    await expect(reconcile(row)).rejects.toThrow('indexer unavailable')
    down = false
    await expect(reconcile(row)).rejects.toThrow('input 0 prevout value')
    expect(await reconcile(row)).toEqual({ status: 'pending' })
    await store.close()
  })
})
