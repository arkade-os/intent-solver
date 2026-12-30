/**
 * The asset packet `fulfillOffer` actually submits, read back off the Arkade transaction.
 *
 * These assertions used to hold against this repo's own `buildAssetPacket`.
 * That builder is gone — the spend is the SDK's `fillOffer` now — so they hold
 * against the real thing instead: only the REST providers are stubbed, the
 * Arkade builder runs, and the packet is decoded out of what reached the
 * emulator.
 *
 * The rule they pin is the covenant's: the WANTED asset must be group 0,
 * because the fulfill script's `OP_INSPECTOUTASSETLOOKUP` reads `lookup_index
 * = 0`. Every other asset on every input must still be declared or arkd
 * answers ASSET_NOT_FOUND.
 */
import { afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from 'vitest'
import { base64, hex } from '@scure/base'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import {
  DIRECT_FILL_SEND_TIMEOUT_MS,
  fulfillOffer,
  offerInventoryFor,
  OfferNotSubmittedError,
  OfferSubmitRejectedError,
} from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { DirectFillAttempts } from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import { createDirectFillRecovery } from '@arkade-os/solver-app/ops/directFillRecovery.js'
import type { DirectFillParentStore } from '@arkade-os/solver-app/ops/directFillRecovery.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { sqliteExecutor, type ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { RFQ_ASSET_SWAP_DIRECTED, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 } from '@arkade-os/solver-core/core/rfqContract.js'

const state = vi.hoisted(() => ({
  vtxos: [] as unknown[],
  arkTx: undefined as string | undefined,
  arkdTx: undefined as string | undefined,
  checkpointTxs: [] as string[],
  prevTxs: new Map<string, string>(),
  submitError: undefined as Error | undefined,
  /** The emulator accepted the fill, and its reply never came back; `arkd: 'lost'` is arkd's. */
  replyLost: false,
  /** Whether the indexer shows the last accepted fill yet. */
  finalized: true,
  serverSecret: new Uint8Array(32).fill(0x11),
  arkd: 'refuse' as 'refuse' | 'accept' | 'lost',
  arkdCheckpoints: [] as string[],
  pending: undefined as { arkTxid: string; finalArkTx: string; signedCheckpointTxs: string[] } | undefined,
  finalizedCheckpoints: undefined as string[] | undefined,
  onArkdSubmit: undefined as (() => Promise<void>) | undefined,
  onArkdFinalize: undefined as (() => Promise<void>) | undefined,
  emulatorSubmits: 0,
}))

vi.mock('@arkade-os/sdk', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@arkade-os/sdk')>()
  const SERVER = schnorr.getPublicKey(state.serverSecret)
  // arkd signs with its key and with that key tweaked by each input's Arkade Script: (d + h) mod n, d even-y.
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  const scalar = (bytes: Uint8Array) => BigInt(`0x${hex.encode(bytes)}`)
  const d = scalar(state.serverSecret)
  const even = secp256k1.getPublicKey(state.serverSecret, true)[0] === 2 ? d : N - d
  const tweaked = (script: Uint8Array) =>
    mod.SingleKey.fromPrivateKey(
      hex.decode(((even + scalar(mod.arkade.arkadeScriptHash(script))) % N).toString(16).padStart(64, '0')),
    )
  const cosign = async (psbt: string, scripts: Uint8Array[]): Promise<string> => {
    let tx = mod.Transaction.fromPSBT(base64.decode(psbt))
    for (const key of [mod.SingleKey.fromPrivateKey(state.serverSecret), ...scripts.map(tweaked)])
      tx = await key.sign(tx)
    return base64.encode(tx.toPSBT())
  }
  // The SDK's `fillOffer` builds `RestOperatorProvider`; older SDKs named it `RestArkProvider`.
  class OperatorProvider {
    async getInfo() {
      return {
        signerPubkey: `02${hex.encode(SERVER)}`,
        checkpointTapscript: hex.encode(
          mod.CSVMultisigTapscript.encode({
            timelock: { type: 'seconds', value: 512n },
            pubkeys: [SERVER],
          }).script,
        ),
      }
    }
    async submitTx(arkTx: string, checkpoints: string[]) {
      state.arkdTx = arkTx
      state.arkdCheckpoints = checkpoints
      await state.onArkdSubmit?.()
      if (state.arkd === 'refuse') throw new Error('stub arkd refuses every submission')
      const ark = mod.Transaction.fromPSBT(base64.decode(arkTx))
      const scripts =
        mod.Extension.fromTx(ark)
          .getEmulatorPacket()
          ?.entries.map((entry) => entry.script) ?? []
      state.pending = {
        arkTxid: ark.id,
        finalArkTx: await cosign(arkTx, scripts),
        signedCheckpointTxs: await Promise.all(checkpoints.map((checkpoint) => cosign(checkpoint, scripts))),
      }
      if (state.arkd === 'lost') throw new Error('accepted fill reply lost')
      return state.pending
    }
    async finalizeTx(arkTxid: string, checkpoints: string[]) {
      if (arkTxid !== state.pending?.arkTxid) throw new Error(`stub arkd has no pending ${arkTxid}`)
      await state.onArkdFinalize?.()
      state.finalizedCheckpoints = checkpoints
      state.arkTx = state.pending!.finalArkTx
      state.checkpointTxs = checkpoints
      for (const raw of [state.arkTx, ...checkpoints])
        state.prevTxs.set(mod.Transaction.fromPSBT(base64.decode(raw)).id, raw)
      state.pending = undefined
    }
    async getPendingTxs() {
      return state.pending ? [state.pending] : []
    }
  }
  return {
    ...mod,
    RestArkProvider: OperatorProvider,
    RestOperatorProvider: OperatorProvider,
    RestIndexerProvider: class {
      async getVtxos(options?: { outpoints?: { txid: string; vout: number }[] }) {
        if (!options?.outpoints || state.arkTx === undefined) return { vtxos: state.vtxos }
        if (!state.finalized) return { vtxos: [] }
        // What the indexer says once the last accepted fill is final: its inputs spent, its outputs live.
        const ark = mod.Transaction.fromPSBT(base64.decode(state.arkTx))
        const checkpoints = state.checkpointTxs.map((psbt) => mod.Transaction.fromPSBT(base64.decode(psbt)))
        return {
          vtxos: options.outpoints.flatMap((point): Record<string, unknown>[] => {
            const spender = checkpoints.find((tx) => {
              const input = tx.getInput(0)
              return input.txid && hex.encode(input.txid) === point.txid && input.index === point.vout
            })
            if (spender) return [{ ...point, spentBy: spender.id, arkTxId: ark.id }]
            if (point.txid !== ark.id) return []
            const output = ark.getOutput(point.vout)
            return [{ ...point, script: hex.encode(output.script!), value: Number(output.amount) }]
          }),
        }
      }
      async getVirtualTxs(txids: string[]) {
        return { txs: txids.map((t) => state.prevTxs.get(t)).filter((p): p is string => p !== undefined) }
      }
    },
    RestEmulatorProvider: class {
      constructor(readonly url: string) {}
      async submitTx(arkTx: string, checkpointTxs: string[]) {
        state.emulatorSubmits += 1
        if (state.submitError) throw state.submitError
        state.arkTx = arkTx
        state.checkpointTxs = checkpointTxs
        for (const raw of [arkTx, ...checkpointTxs])
          state.prevTxs.set(mod.Transaction.fromPSBT(base64.decode(raw)).id, raw)
        if (state.replyLost) throw new Error('accepted fill reply lost')
        return { signedArkTx: arkTx, signedCheckpointTxs: checkpointTxs }
      }
    },
  }
})

// Calls through, so every fill below still runs the real builder.
vi.mock('@arkade-os/swap/protocol', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@arkade-os/swap/protocol')>()
  return { ...mod, fillOffer: vi.fn(mod.fillOffer) }
})
vi.mock('@arkade-os/swap', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@arkade-os/swap')>()
  return { ...mod, buildOfferFillPlan: vi.fn(mod.buildOfferFillPlan) }
})

const {
  ArkAddress,
  Extension,
  MultisigTapscript,
  RestIndexerProvider,
  RestOperatorProvider,
  SingleKey,
  Transaction,
  VtxoScript,
  arkade,
  asset,
  maybeArkError,
  scriptFromTapLeafScript,
  verifyTapscriptSignatures,
} = await import('@arkade-os/sdk')
const { bindingFromOffer, fillOffer, offerVtxoScript } = await import('@arkade-os/swap/protocol')
const { buildOfferFillPlan } = await import('@arkade-os/swap')
type Offer = import('@arkade-os/swap/protocol').Offer

const SERVER_KEY = schnorr.getPublicKey(state.serverSecret)
const MAKER_KEY = '71102fc86b5c576c72f411e083cc03eb83d1b55065406ba2a483208dbb5074ab'
const EMULATOR_KEY = '466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27'
const ASSET_A = `${'aa'.repeat(32)}0000`
const ASSET_B = `${'bb'.repeat(32)}0000`

const takerKey = schnorr.getPublicKey(new Uint8Array(32).fill(0x7a))
const identity = { xOnlyPublicKey: async () => takerKey, sign: async (tx: unknown) => tx }
const signer = SingleKey.fromPrivateKey(new Uint8Array(32).fill(0x7a))

const PROCEEDS = new ArkAddress(SERVER_KEY, hex.decode('22'.repeat(32)), 'tark')
/** One wallet database per test, so its journal and pins are the ones the test reads back. */
let wallet: { db: ReturnType<typeof sqliteExecutor>; reservations: ReturnType<typeof createReservationLedger> }
let directFills: DirectFillAttempts
const journalOn = (reservations = createReservationLedger()) =>
  DirectFillAttempts.open(wallet.db, reservations, 'packet-test', hex.encode(PROCEEDS.pkScript))
beforeEach(async () => {
  wallet = { db: sqliteExecutor(':memory:'), reservations: createReservationLedger() }
  directFills = await journalOn(wallet.reservations)
  Object.assign(state, {
    arkTx: undefined,
    checkpointTxs: [],
    replyLost: false,
    finalized: true,
    arkd: 'refuse',
    arkdTx: undefined,
    arkdCheckpoints: [],
    pending: undefined,
    finalizedCheckpoints: undefined,
    onArkdSubmit: undefined,
    onArkdFinalize: undefined,
    emulatorSubmits: 0,
  })
})
afterEach(() => wallet.db.close())

/** A parent that has already taken its latch back, which is what lets the sweep close its row. */
const walkedBack: DirectFillParentStore = {
  recoverDirectFill: async () => true,
  cancelDirectFill: async () => true,
  revertDirectFill: async () => 'unneeded',
}

const sweepFor = (context: ArkadeContext, parent: DirectFillParentStore | null) =>
  createDirectFillRecovery({
    attempts: directFills,
    chain: context.wallet.indexerProvider,
    parent: () => parent,
    coins: async () => [],
    serverUnrollScript: {} as never,
    graph: { ark: {} as never, signer: identity as never, serverKey: SERVER_KEY, solverKeys: [] },
  }).sweep()

/** Only what `fulfillOffer` and the SDK client below it reach for. `spendable`
 * is what the gate would have handed back, which is the half this repo keeps. */
const ctx = (
  spendable: unknown[],
  read: () => Promise<unknown[]> = async () => spendable,
  key: unknown = identity,
): ArkadeContext =>
  ({
    wallet: {
      identity: key,
      arkServerPublicKey: SERVER_KEY,
      arkProvider: new RestOperatorProvider('http://arkade'),
      indexerProvider: new RestIndexerProvider('http://arkade'),
      getSpendableVtxos: read,
      getAddress: async () => PROCEEDS.encode(),
      getContractManager: async () => null,
    },
    identity: key,
    operatorUrl: 'http://arkade',
    reservations: wallet.reservations,
    directFills,
    dustSats: 330n,
  }) as unknown as ArkadeContext

let minted = 0
const mintCoin = (value: number, siblingValue?: number) => {
  const seed = ++minted
  const key = new Uint8Array([0x51, 0x20, ...schnorr.getPublicKey(new Uint8Array(32).fill(seed))])
  const tx = new Transaction({ version: 3 })
  tx.addInput({ txid: new Uint8Array(32).fill(seed), index: seed, witnessUtxo: { script: key, amount: BigInt(value) } })
  tx.addOutput({ script: key, amount: BigInt(value) })
  if (siblingValue !== undefined) tx.addOutput({ script: key, amount: BigInt(siblingValue) })
  state.prevTxs.set(tx.id, base64.encode(tx.toPSBT()))
  return { txid: tx.id, vout: 0, value }
}

const fundingCoin = (value: number, assets?: { assetId: string; amount: bigint }[]) => {
  const vs = new VtxoScript([MultisigTapscript.encode({ pubkeys: [takerKey, SERVER_KEY] }).script])
  // `forfeitTapLeafScript`, not `tapLeafScript`: that is the field a real
  // ExtendedVirtualCoin carries and the one `fulfillOffer` forwards.
  return {
    ...mintCoin(value),
    forfeitTapLeafScript: vs.leaves[0],
    tapTree: vs.encode(),
    ...(assets ? { assets } : {}),
  }
}

const offerFor = (over: Record<string, unknown>, version?: Parameters<typeof offerVtxoScript>[2]): Offer => {
  const terms = {
    wantAmount: 500n,
    makerPkScript: hex.decode(`5120${MAKER_KEY}`),
    makerPublicKey: hex.decode(MAKER_KEY),
    emulatorPubkey: hex.decode(EMULATOR_KEY),
    ...over,
  } as Omit<Offer, 'swapPkScript'>
  return { ...terms, swapPkScript: offerVtxoScript(terms, SERVER_KEY, version).pkScript } as Offer
}

/**
 * Group ids in packet order — the covenant's own requirement.
 *
 * `assetId` is an `asset.AssetId`, not a string: the SDK models it as a class
 * and `toString()` is its canonical hex. Comparing the object would compare
 * identity, which passes or fails for reasons unrelated to the packet.
 */
const groupIds = (packet: unknown): string[] =>
  ((packet as { groups?: { assetId: { toString(): string } }[] }).groups ?? []).map((g) => g.assetId.toString())

/** Decoded once per call site: a second decode of the same tx would report a
 * mismatch as two separate failures. Throws rather than dereferencing an absent
 * tx, so "the fill never reached the emulator" says so. */
const packetGroups = (): string[] => {
  if (state.arkTx === undefined) throw new Error('no Arkade transaction reached the emulator: the fill did not submit')
  return groupIds(Extension.fromTx(Transaction.fromPSBT(base64.decode(state.arkTx))).getAssetPacket())
}

describe('the asset packet fulfillOffer submits', () => {
  const deposit = (assets?: { assetId: string; amount: bigint }[]) => {
    const coin = { ...mintCoin(60_000), ...(assets ? { assets } : {}) }
    state.vtxos = [coin]
    return { txid: coin.txid, vout: coin.vout, value: coin.value }
  }

  it('puts the WANTED asset at group index 0', async () => {
    state.arkTx = undefined
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const coins = [fundingCoin(80_000, [{ assetId: ASSET_A, amount: 600n }])]

    await fulfillOffer(
      ctx(coins),
      'http://emulator.test',
      offerFor({ wantAsset: asset.AssetId.fromString(ASSET_A) }),
      at,
    )

    const groups = packetGroups()
    expect(groups[0]).toBe(ASSET_A)
    expect(groups).toEqual([ASSET_A, ASSET_B])
  })

  it('hoists the wanted asset even when ONE COIN carries it second', async () => {
    // the tight case: entry order alone cannot hoist it
    state.arkTx = undefined
    const at = deposit()
    const coins = [
      fundingCoin(80_000, [
        { assetId: ASSET_B, amount: 7n },
        { assetId: ASSET_A, amount: 500n },
      ]),
    ]

    await fulfillOffer(
      ctx(coins),
      'http://emulator.test',
      offerFor({ wantAsset: asset.AssetId.fromString(ASSET_A) }),
      at,
    )

    expect(packetGroups()).toEqual([ASSET_A, ASSET_B])
  })

  it('routes a deposit asset to the taker when the maker wants sats', async () => {
    state.arkTx = undefined
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])

    await fulfillOffer(
      ctx([fundingCoin(80_000)]),
      'http://emulator.test',
      offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
      at,
    )

    expect(packetGroups()).toEqual([ASSET_B])
  })

  it('spends the checked outpoint when two deposits share a funding transaction', async () => {
    const first = mintCoin(60_000, 70_000)
    const deposit = { ...first, vout: 1, value: 70_000 }
    state.vtxos = [first, deposit]
    await fulfillOffer(
      ctx([fundingCoin(80_000, [{ assetId: ASSET_A, amount: 600n }])]),
      'http://emulator.test',
      offerFor({ wantAsset: asset.AssetId.fromString(ASSET_A) }),
      deposit,
    )
    const checkpoint = Transaction.fromPSBT(base64.decode(state.checkpointTxs[0]!))
    expect(checkpoint.getInput(0).index).toBe(deposit.vout)
    expect(vi.mocked(fillOffer).mock.lastCall?.[3]).toMatchObject({
      fundingOutpoint: { txid: deposit.txid, vout: deposit.vout },
    })
  })

  it('submits once, and refuses the other fill, when two race for one coin', async () => {
    state.arkTx = undefined
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const coins = [fundingCoin(80_000)]
    let entered = 0
    let open: () => void = () => {}
    const barrier = new Promise<void>((resolve) => (open = resolve))
    // Both read the float before either pins it, so the second sees the first's coin only if the pin lands in that turn.
    const racing = ctx(coins, async () => {
      entered += 1
      if (entered === 2) open()
      await barrier
      return coins
    })
    const offer = offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) })

    const results = await Promise.allSettled([
      fulfillOffer(racing, 'http://emulator.test', offer, at),
      fulfillOffer(racing, 'http://emulator.test', offer, at),
    ])

    const refusals = results.flatMap((result) => (result.status === 'rejected' ? [String(result.reason)] : []))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(refusals).toEqual([expect.stringMatching(/no spendable coins/)])
    expect(racing.reservations.reserved().size).toBe(0)
  })

  it('latches the row once, and before anything reaches the emulator', async () => {
    state.arkTx = undefined
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const submittedAtLatch: (string | undefined)[] = []
    const markSubmitting = vi.fn(async () => {
      submittedAtLatch.push(state.arkTx)
      return true
    })

    await fulfillOffer(
      ctx([fundingCoin(80_000)]),
      'http://emulator.test',
      offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
      at,
      { markSubmitting },
    )

    expect(markSubmitting).toHaveBeenCalledTimes(1)
    expect(submittedAtLatch).toEqual([undefined])
    expect(state.arkTx).toBeDefined()
  })

  it('submits nothing when the latch is lost, and says so retryably', async () => {
    state.arkTx = undefined
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const spending = ctx([fundingCoin(80_000)])

    const outcome = await fulfillOffer(
      spending,
      'http://emulator.test',
      offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
      at,
      { markSubmitting: async () => false },
    ).then(
      () => null,
      (error: unknown) => error,
    )

    expect(outcome).toBeInstanceOf(OfferNotSubmittedError)
    expect(state.arkTx).toBeUndefined()
    expect(spending.reservations.reserved().size).toBe(0)
    expect(await directFills.list()).toEqual([])
  })

  it('leaves a FAILED latch write untyped — a broken database is not a clean refusal', async () => {
    state.arkTx = undefined
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const spending = ctx([fundingCoin(80_000)])
    const broken = new Error('database is locked')

    const outcome = await fulfillOffer(
      spending,
      'http://emulator.test',
      offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
      at,
      {
        markSubmitting: async () => {
          throw broken
        },
      },
    ).then(
      () => null,
      (error: unknown) => error,
    )

    expect(outcome).toBe(broken)
    expect(outcome).not.toBeInstanceOf(OfferNotSubmittedError)
    expect(state.arkTx).toBeUndefined()
    expect(spending.reservations.reserved().size).toBe(0)
  })

  it('leaves a rejection from the submission itself untyped, so no loop can retry it', async () => {
    state.arkTx = undefined
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const spending = ctx([fundingCoin(80_000)])
    const rejected = new Error('emulator refused the fill')
    state.submitError = rejected
    try {
      const outcome = await fulfillOffer(
        spending,
        'http://emulator.test',
        offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
        at,
      ).then(
        () => null,
        (error: unknown) => error,
      )
      expect(outcome).toBe(rejected)
      expect(outcome).not.toBeInstanceOf(OfferNotSubmittedError)
      // Not knowing where the coin went, the journal keeps it until the sweep does.
      expect(spending.reservations.reserved().size).toBe(1)
      expect((await directFills.list())[0]?.phase).toBe('submitting')
    } finally {
      state.submitError = undefined
    }
  })
})

describe('the direct-fill journal around a fill', () => {
  const deposit = () => {
    const coin = { ...mintCoin(60_000), assets: [{ assetId: ASSET_B, amount: 900n }] }
    state.vtxos = [coin]
    return { txid: coin.txid, vout: coin.vout, value: coin.value }
  }
  const offer = () => offerFor({ wantAmount: 50_000n, offerAsset: asset.AssetId.fromString(ASSET_B) })
  const outpoints = (coins: { txid: string; vout: number }[]) => new Set(coins.map((c) => `${c.txid}:${c.vout}`))
  const refusing = (outpoint: string) =>
    new Error(
      `Failed to submit tx to emulator: ${JSON.stringify({
        details: [
          {
            code: 6,
            name: 'VTXO_ALREADY_SPENT',
            metadata: { vtxo_outpoint: outpoint, vtxo_outpoints: `[${outpoint}]` },
          },
        ],
      })}`,
    )

  it('keeps every selected coin through a lost reply, so neither a retry nor a restart can spend it twice', async () => {
    const at = deposit()
    const coins = [fundingCoin(20_000), fundingCoin(30_000)]
    const context = ctx(coins)
    state.replyLost = true
    await expect(fulfillOffer(context, 'http://emulator.test', offer(), at)).rejects.toThrow('accepted fill reply lost')
    state.replyLost = false
    expect(context.reservations.reserved()).toEqual(outpoints(coins))
    expect((await offerInventoryFor(context)).get(null)).toBe(0n)
    await expect(fulfillOffer(context, 'http://emulator.test', offer(), at)).rejects.toThrow('no spendable coins')

    const restarted = createReservationLedger()
    await journalOn(restarted)
    expect(restarted.reserved()).toEqual(outpoints(coins))
  })

  it("returns the fill on the emulator's word and leaves the journal to the sweep until the indexer agrees", async () => {
    const at = deposit()
    const context = ctx([fundingCoin(80_000)])
    state.finalized = false
    const txid = await fulfillOffer(context, 'http://emulator.test', offer(), at)
    expect(txid).toBe(Transaction.fromPSBT(base64.decode(state.arkTx!)).id)
    expect(context.reservations.reserved().size).toBe(1)
    expect((await directFills.list())[0]?.phase).toBe('submitting')

    state.finalized = true
    await createDirectFillRecovery({
      attempts: directFills,
      chain: context.wallet.indexerProvider,
      parent: () => null,
      coins: async () => [],
      serverUnrollScript: {} as never,
      graph: { ark: {} as never, signer: identity as never, serverKey: SERVER_KEY, solverKeys: [] },
    }).sweep()
    expect(await directFills.list()).toEqual([])
    expect(context.reservations.reserved().size).toBe(0)
  })

  it('closes a settled standalone fill on the spot once the indexer shows it', async () => {
    const at = deposit()
    const context = ctx([fundingCoin(80_000)])
    const txid = await fulfillOffer(context, 'http://emulator.test', offer(), at)
    expect(await directFills.read(`standalone:${at.txid}:${at.vout}`)).toMatchObject({
      phase: 'settled',
      outcomeTxid: txid,
      acknowledged: true,
    })
    expect(context.reservations.reserved().size).toBe(0)
  })

  it('sends a latch that committed, though its own read-back and the next one both failed', async () => {
    const at = deposit()
    const context = ctx([fundingCoin(80_000)])
    const get = wallet.db.get.bind(wallet.db)
    let failing = 0
    vi.spyOn(wallet.db, 'get').mockImplementation(async (sql, params) => {
      if (sql.startsWith('SELECT * FROM direct_fill_attempt') && failing > 0) {
        failing -= 1
        throw new Error('database is locked')
      }
      const row = await get(sql, params)
      // The CAS's own read-back, then the first in the catch: the latch is durable under both.
      if (sql.startsWith('UPDATE direct_fill_attempt') && String(params?.[0]).includes('"phase":"submitting"')) {
        failing = 2
      }
      return row
    })

    const txid = await fulfillOffer(context, 'http://emulator.test', offer(), at)

    expect(state.emulatorSubmits).toBe(1)
    expect(failing).toBe(0)
    expect(txid).toBe(Transaction.fromPSBT(base64.decode(state.arkTx!)).id)
    expect(await directFills.read(`standalone:${at.txid}:${at.vout}`)).toMatchObject({
      phase: 'settled',
      outcomeTxid: txid,
      acknowledged: true,
    })
    expect(context.reservations.reserved().size).toBe(0)
  })

  it('sends nothing, retryably, when the journal row cannot be written', async () => {
    const at = deposit()
    const context = ctx([fundingCoin(80_000)])
    const run = wallet.db.run.bind(wallet.db)
    vi.spyOn(wallet.db, 'run').mockImplementation(async (sql, params) => {
      if (sql.startsWith('INSERT INTO direct_fill_attempt')) throw new Error('database full')
      return run(sql, params)
    })
    const outcome = await fulfillOffer(context, 'http://emulator.test', offer(), at).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(OfferNotSubmittedError)
    expect(state.arkTx).toBeUndefined()
    expect(context.reservations.reserved().size).toBe(0)
  })

  it('closes a graph arkd refused as rejected, so the same row retries and fills', async () => {
    const at = deposit()
    const coin = fundingCoin(80_000)
    const context = ctx([coin])
    const parent = { kind: 'rfq' as const, id: 'row' }
    state.submitError = refusing(`${coin.txid}:${coin.vout}`)
    const outcome = await fulfillOffer(context, 'http://emulator.test', offer(), at, { parent }).catch((e) => e)
    state.submitError = undefined
    expect(outcome).toMatchObject({ depositSpent: false, spentOutpoints: [`${coin.txid}:${coin.vout}`] })
    expect(context.reservations.reserved().size).toBe(1)
    expect(await directFills.read('rfq:row')).toMatchObject({ phase: 'rejected', acknowledged: false })

    const early = await fulfillOffer(context, 'http://emulator.test', offer(), at, { parent }).catch((e) => e)
    expect(early).toBeInstanceOf(OfferNotSubmittedError)

    await sweepFor(context, walkedBack)
    expect(await directFills.read('rfq:row')).toMatchObject({ phase: 'rejected', acknowledged: true })
    expect(context.reservations.reserved().size).toBe(0)

    const txid = await fulfillOffer(context, 'http://emulator.test', offer(), at, { parent })
    expect(await directFills.read('rfq:row')).toMatchObject({
      phase: 'settled',
      outcomeTxid: txid,
      acknowledged: false,
    })
  })

  it('sends nothing when another process closed its row first, and says so below the latch', async () => {
    const at = deposit()
    const context = ctx([fundingCoin(80_000)])
    const markSubmitting = async () => {
      const elsewhere = await journalOn()
      const row = (await elsewhere.list())[0]!
      return elsewhere.change(row, { ...row, phase: 'abandoned' })
    }
    const outcome = await fulfillOffer(context, 'http://emulator.test', offer(), at, { markSubmitting }).catch(
      (error: unknown) => error,
    )
    expect(outcome).toBeInstanceOf(OfferSubmitRejectedError)
    expect(outcome).toMatchObject({ depositSpent: false, spentOutpoints: [] })
    expect(state.arkTx).toBeUndefined()
  })

  it('reports a refusal the journal closed as rejected though acknowledging it failed, and the sweep acknowledges it', async () => {
    const at = deposit()
    const coin = fundingCoin(80_000)
    const context = ctx([coin])
    state.submitError = refusing(`${coin.txid}:${coin.vout}`)
    const get = wallet.db.get.bind(wallet.db)
    let locked = 0
    const failing = vi.spyOn(wallet.db, 'get').mockImplementation(async (sql, params) => {
      if (sql.startsWith('UPDATE direct_fill_attempt') && params?.[1] === 1) {
        locked++
        throw new Error('database is locked')
      }
      return get(sql, params)
    })
    // Standalone: only this kind reaches `acknowledge` inside `closeRejected`, so only it can fail there.
    const outcome = await fulfillOffer(context, 'http://emulator.test', offer(), at).catch((error: unknown) => error)
    state.submitError = undefined
    failing.mockRestore()
    expect(locked).toBe(1)
    expect(outcome).toBeInstanceOf(OfferSubmitRejectedError)
    const key = `standalone:${at.txid}:${at.vout}`
    expect(context.reservations.reserved().size).toBe(1)
    expect(await directFills.read(key)).toMatchObject({ phase: 'rejected', acknowledged: false })

    await sweepFor(context, null)
    expect(await directFills.read(key)).toMatchObject({ phase: 'rejected', acknowledged: true })
    expect(context.reservations.reserved().size).toBe(0)
  })
})

/** The bodies are arkd's own shape, `vtxo_outpoints` included. @see outpointsIn */
const SUBMIT_PREFIX = 'Failed to submit tx to emulator: '

describe('a submission arkd refused as already spent', () => {
  const refusalBody = (outpoints: string[], over: Record<string, unknown> = {}) =>
    JSON.stringify({
      code: 3,
      message: 'VTXO_ALREADY_SPENT (6): vtxo(s) already spent',
      details: [
        {
          '@type': 'type.googleapis.com/ark.v1.ErrorDetails',
          code: 6,
          name: 'VTXO_ALREADY_SPENT',
          message: 'vtxo(s) already spent',
          metadata: { vtxo_outpoint: outpoints[0] ?? '', vtxo_outpoints: `[${outpoints.join(' ')}]` },
          ...over,
        },
      ],
    })

  const submitting = async (body: string, coins: ReturnType<typeof fundingCoin>[], at: ReturnType<typeof deposit>) => {
    state.arkTx = undefined
    const spending = ctx(coins)
    state.submitError = new Error(`Failed to submit tx to emulator: ${body}`)
    try {
      const outcome = await fulfillOffer(
        spending,
        'http://emulator.test',
        offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
        at,
      ).then(
        () => null,
        (error: unknown) => error,
      )
      return { outcome, spending, sent: state.submitError }
    } finally {
      state.submitError = undefined
    }
  }

  const deposit = (assets?: { assetId: string; amount: bigint }[]) => {
    const coin = { ...mintCoin(60_000), ...(assets ? { assets } : {}) }
    state.vtxos = [coin]
    return { txid: coin.txid, vout: coin.vout, value: coin.value }
  }

  /** Row d13acd93's stored `failure_reason`, byte for byte; its deposit reads
   * `isSpent: true, spentBy: 76ff78fd…` at the public indexer. */
  const INCIDENT_BODY =
    'Failed to submit tx to emulator: {"code":3,"message":"VTXO_ALREADY_SPENT (6): vtxo(s) already spent","details":[{"@type":"type.googleapis.com/ark.v1.ErrorDetails","code":6,"name":"VTXO_ALREADY_SPENT","message":"VTXO_ALREADY_SPENT (6): vtxo(s) already spent","metadata":{"vtxo_outpoint":"7da3508518eb5fec43370d26fb85e2fe105796f1869d183e16a38dbe41e05730:0","vtxo_outpoints":"[7da3508518eb5fec43370d26fb85e2fe105796f1869d183e16a38dbe41e05730:0]"}}]}'
  const INCIDENT_DEPOSIT = '7da3508518eb5fec43370d26fb85e2fe105796f1869d183e16a38dbe41e05730:0'

  it('parses the stored body from row d13acd93 verbatim, Go-slice metadata and all', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const { outcome } = await submitting(INCIDENT_BODY.slice(SUBMIT_PREFIX.length), [fundingCoin(80_000)], at)

    expect(outcome).toBeInstanceOf(OfferSubmitRejectedError)
    // Read out of `[<txid>:0]`, unquoted.
    expect(outcome).toMatchObject({ spentOutpoints: [INCIDENT_DEPOSIT] })
    expect(outcome).toMatchObject({ depositSpent: false })
  })

  it('calls it the deposit when that stored body names the outpoint we were given', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    // Only the txid swapped: the SDK needs a deposit whose prevout it can resolve.
    const body = INCIDENT_BODY.slice(SUBMIT_PREFIX.length).replaceAll(INCIDENT_DEPOSIT.split(':')[0] as string, at.txid)
    const { outcome } = await submitting(body, [fundingCoin(80_000)], at)

    expect(outcome).toMatchObject({ depositSpent: true, spentOutpoints: [`${at.txid}:0`] })
  })

  it('refuses to build the fill when the deposit is gone, and says nothing was sent', async () => {
    // After the latch, before any submission — and no claim the deposit is spent.
    state.arkTx = undefined
    state.vtxos = []
    const at = { txid: 'c'.repeat(64), vout: 0, value: 900 }
    const spending = ctx([fundingCoin(80_000)])
    const latched: string[] = []

    const outcome = await fulfillOffer(
      spending,
      'http://emulator.test',
      offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
      at,
      {
        markSubmitting: async () => {
          latched.push('latched')
          return true
        },
      },
    ).then(
      () => null,
      (error: unknown) => error,
    )

    expect(outcome).toBeInstanceOf(OfferSubmitRejectedError)
    // The latch HAD flipped, which is why the 'selecting' walk-back cannot serve.
    expect(latched).toEqual(['latched'])
    expect(outcome).toMatchObject({ depositSpent: false, spentOutpoints: [] })
    expect(state.arkTx).toBeUndefined()
    expect(spending.reservations.reserved().size).toBe(0)
  })

  it('names the DEPOSIT when that is the outpoint arkd refused over', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const outpoint = `${at.txid}:${at.vout}`
    const { outcome, spending } = await submitting(refusalBody([outpoint]), [fundingCoin(80_000)], at)

    expect(outcome).toBeInstanceOf(OfferSubmitRejectedError)
    expect(outcome).toMatchObject({ depositSpent: true, spentOutpoints: [outpoint.toLowerCase()] })
    expect(spending.reservations.reserved().size).toBe(0)
  })

  it('says the deposit is NOT spent when one of our own coins is the one named', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const coin = fundingCoin(80_000)
    const outpoint = `${coin.txid}:${coin.vout}`
    const { outcome } = await submitting(refusalBody([outpoint]), [coin], at)

    expect(outcome).toBeInstanceOf(OfferSubmitRejectedError)
    expect(outcome).toMatchObject({ depositSpent: false, spentOutpoints: [outpoint.toLowerCase()] })
  })

  it('reads every outpoint out of the space-separated slice, not just the first', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const coin = fundingCoin(80_000)
    const theirs = `${'9'.repeat(64)}:3`
    const { outcome } = await submitting(refusalBody([theirs, `${at.txid}:${at.vout}`]), [coin], at)

    expect(outcome).toMatchObject({
      depositSpent: true,
      spentOutpoints: [theirs, `${at.txid}:${at.vout}`.toLowerCase()],
    })
  })

  /** The deposit named BESIDE a coin of ours is also what a fill of ours that
   * landed looks like. @see spec/tla OfferFill_RejectedProof.cfg */
  it('refuses to classify the deposit and one of our own coins named TOGETHER', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const coin = fundingCoin(80_000)
    const body = refusalBody([`${at.txid}:${at.vout}`, `${coin.txid}:${coin.vout}`])
    const { outcome, sent } = await submitting(body, [coin], at)

    expect(outcome).toBe(sent)
    expect(outcome).not.toBeInstanceOf(OfferSubmitRejectedError)
  })

  it('leaves another arkd refusal exactly as it was', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const body = refusalBody([`${at.txid}:${at.vout}`], { code: 11, name: 'ASSET_NOT_FOUND' })
    const { outcome, sent } = await submitting(body, [fundingCoin(80_000)], at)

    expect(outcome).toBe(sent)
    expect(outcome).not.toBeInstanceOf(OfferSubmitRejectedError)
  })

  it('leaves a body it cannot parse alone, because an unreadable refusal proves nothing', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const { outcome, sent } = await submitting('<html>502 Bad Gateway</html>', [fundingCoin(80_000)], at)

    expect(outcome).toBe(sent)
    expect(outcome).not.toBeInstanceOf(OfferSubmitRejectedError)
  })

  it('leaves a VTXO_ALREADY_SPENT carrying no outpoint alone: nothing identifies what was spent', async () => {
    const at = deposit([{ assetId: ASSET_B, amount: 900n }])
    const { outcome, sent } = await submitting(refusalBody([]), [fundingCoin(80_000)], at)

    expect(outcome).toBe(sent)
    expect(outcome).not.toBeInstanceOf(OfferSubmitRejectedError)
  })
})

/** The same probe one step lower, where `resolveDeposit` refuses to build. */
describe('the deposit-gone probe under the latch', () => {
  const DEPOSIT_TXID = 'c'.repeat(64)
  const gone = (vtxos: unknown[]) => ({ getVtxos: async () => ({ vtxos: vtxos as never }) })

  const building = async (probe?: { getVtxos: () => Promise<{ vtxos: never }> }) => {
    state.arkTx = undefined
    state.vtxos = []
    const at = { txid: DEPOSIT_TXID, vout: 0, value: 900 }
    const spending = ctx([fundingCoin(80_000)])
    const outcome = await fulfillOffer(
      spending,
      'http://emulator.test',
      offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B) }),
      at,
      { markSubmitting: async () => true, ...(probe ? { probe } : {}) },
    ).then(
      () => null,
      (error: unknown) => error,
    )
    return { outcome, at, spending }
  }

  it('claims the deposit spent when the indexer names a foreign spender', async () => {
    const { outcome } = await building(
      gone([{ txid: DEPOSIT_TXID, vout: 0, isSpent: true, spentBy: 'e5'.repeat(32), isUnrolled: false }]),
    )
    expect(outcome).toMatchObject({
      depositSpent: true,
      spentOutpoints: [`${DEPOSIT_TXID}:0`],
      spentBy: 'e5'.repeat(32),
    })
  })

  it('withholds the claim when the indexer names no spender', async () => {
    const { outcome, spending } = await building(
      gone([{ txid: DEPOSIT_TXID, vout: 0, isSpent: true, spentBy: '', isUnrolled: false }]),
    )
    expect(outcome).toBeInstanceOf(OfferSubmitRejectedError)
    expect(outcome).toMatchObject({ depositSpent: false, spentOutpoints: [] })
    expect(spending.reservations.reserved().size).toBe(0)
  })

  it('withholds the claim when no indexer is wired', async () => {
    const { outcome } = await building()
    expect(outcome).toMatchObject({ depositSpent: false, spentOutpoints: [] })
  })
})

const v2Offer = () =>
  offerFor(
    { offerAsset: asset.AssetId.fromString(ASSET_B), taker: takerKey, nonce: new Uint8Array(32).fill(9) },
    RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
  )

describe('a directed deposit', () => {
  const OTHER_TAKER = schnorr.getPublicKey(new Uint8Array(32).fill(0x7b))
  const directed = (taker: Uint8Array) => offerFor({ offerAsset: asset.AssetId.fromString(ASSET_B), taker })
  const deposit = () => {
    const coin = { ...mintCoin(60_000), assets: [{ assetId: ASSET_B, amount: 900n }] }
    state.vtxos = [coin]
    return { txid: coin.txid, vout: coin.vout, value: coin.value }
  }

  it('fills it through a binding that carries the taker', async () => {
    state.arkTx = undefined
    vi.mocked(fillOffer).mockClear()

    await fulfillOffer(ctx([fundingCoin(80_000)]), 'http://emulator.test', directed(takerKey), deposit())

    expect(vi.mocked(fillOffer).mock.calls[0]![2]).toMatchObject({ version: RFQ_ASSET_SWAP_DIRECTED, taker: takerKey })
  })

  it('submits a v2 fill to arkd through [taker, OP⊕fulfill], the leaf the Taxi carrier signer pre-signs', async () => {
    await expect(
      fulfillOffer(ctx([fundingCoin(80_000)]), 'http://emulator.test', v2Offer(), deposit()),
    ).rejects.toThrow('stub arkd refuses')

    expect(state.emulatorSubmits).toBe(0)
    const arkTx = Transaction.fromPSBT(base64.decode(state.arkdTx!))
    const leaf = arkTx.getInput(0).tapLeafScript!
    expect(leaf).toHaveLength(1)
    const [fulfill] = Extension.fromTx(arkTx).getEmulatorPacket()!.entries
    expect(MultisigTapscript.decode(scriptFromTapLeafScript(leaf[0]!)).params.pubkeys.map(hex.encode)).toEqual([
      hex.encode(takerKey),
      hex.encode(arkade.computeArkadeScriptPublicKey(SERVER_KEY, fulfill!.script)),
    ])
  })

  it('refuses a deposit quoted for another taker above the latch, sending nothing', async () => {
    state.arkTx = undefined
    const spending = ctx([fundingCoin(80_000)])
    const markSubmitting = vi.fn(async () => true)

    const outcome = await fulfillOffer(spending, 'http://emulator.test', directed(OTHER_TAKER), deposit(), {
      markSubmitting,
    }).then(
      () => null,
      (error: unknown) => error,
    )

    expect(outcome).toBeInstanceOf(OfferNotSubmittedError)
    expect(markSubmitting).not.toHaveBeenCalled()
    expect(state.arkTx).toBeUndefined()
    expect(spending.reservations.reserved().size).toBe(0)
  })
})

describe('a fill arkd co-signs itself', () => {
  const deposit = () => {
    const coin = { ...mintCoin(60_000), assets: [{ assetId: ASSET_B, amount: 900n }] }
    state.vtxos = [coin]
    return { txid: coin.txid, vout: coin.vout, value: coin.value }
  }
  const signedByEveryLeafKey = (psbt: string) => {
    const tx = Transaction.fromPSBT(base64.decode(psbt))
    for (let i = 0; i < tx.inputsLength; i++) {
      const leaf = scriptFromTapLeafScript(tx.getInput(i).tapLeafScript![0]!)
      verifyTapscriptSignatures(
        tx,
        i,
        MultisigTapscript.decode(leaf).params.pubkeys.map((key) => hex.encode(key)),
      )
    }
  }

  it('journals the exact graph as submitting before arkd sees it', async () => {
    const at = deposit()
    state.arkd = 'accept'
    let seen: Awaited<ReturnType<typeof directFills.list>> = []
    state.onArkdSubmit = async () => {
      seen = await directFills.list()
    }

    await fulfillOffer(ctx([fundingCoin(80_000)], undefined, signer), 'http://emulator.test', v2Offer(), at)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      phase: 'submitting',
      graph: { arkTx: state.arkdTx, checkpoints: state.arkdCheckpoints },
    })
    expect(state.emulatorSubmits).toBe(0)
  })

  it("submits the graph the SDK's own fillOffer would", async () => {
    const at = deposit()
    const coin = fundingCoin(80_000)
    const context = ctx([coin])
    await expect(fulfillOffer(context, 'http://emulator.test', v2Offer(), at)).rejects.toThrow('stub arkd refuses')
    const ours = { arkTx: state.arkdTx, checkpoints: state.arkdCheckpoints }

    await expect(
      fillOffer(context.wallet, context.operatorUrl, bindingFromOffer(v2Offer(), SERVER_KEY), {
        fund: [
          {
            txid: coin.txid,
            vout: coin.vout,
            value: coin.value,
            tapLeafScript: coin.forfeitTapLeafScript!,
            tapTree: coin.tapTree,
            assets: [],
          },
        ],
        fundingOutpoint: { txid: at.txid, vout: at.vout },
        assetCarrierSats: 330n,
        emulator: 'http://emulator.test',
      }),
    ).rejects.toThrow('stub arkd refuses')

    expect({ arkTx: state.arkdTx, checkpoints: state.arkdCheckpoints }).toEqual(ours)
  })

  it('finalizes the fill itself, and settles the row once the indexer shows it', async () => {
    const at = deposit()
    state.arkd = 'accept'
    const context = ctx([fundingCoin(80_000)], undefined, signer)

    const txid = await fulfillOffer(context, 'http://emulator.test', v2Offer(), at)

    expect(txid).toBe(Transaction.fromPSBT(base64.decode(state.arkdTx!)).id)
    signedByEveryLeafKey(state.arkTx!)
    expect(state.finalizedCheckpoints).toHaveLength(2)
    state.finalizedCheckpoints!.forEach(signedByEveryLeafKey)
    expect(await directFills.read(`standalone:${at.txid}:${at.vout}`)).toMatchObject({
      phase: 'settled',
      outcomeTxid: txid,
      acknowledged: true,
    })
    expect(context.reservations.reserved().size).toBe(0)
  })

  it("sends a legacy offer whose emulator key is arkd's own to arkd too, journalled and finalized", async () => {
    const at = deposit()
    state.arkd = 'accept'
    let seen: Awaited<ReturnType<typeof directFills.list>> = []
    state.onArkdSubmit = async () => {
      seen = await directFills.list()
    }
    const offer = offerFor(
      { offerAsset: asset.AssetId.fromString(ASSET_B), taker: takerKey, emulatorPubkey: SERVER_KEY },
      RFQ_ASSET_SWAP_DIRECTED,
    )

    const txid = await fulfillOffer(ctx([fundingCoin(80_000)], undefined, signer), 'http://emulator.test', offer, at)

    expect(seen[0]?.phase).toBe('submitting')
    expect(state.emulatorSubmits).toBe(0)
    state.finalizedCheckpoints!.forEach(signedByEveryLeafKey)
    expect(await directFills.read(`standalone:${at.txid}:${at.vout}`)).toMatchObject({
      phase: 'settled',
      outcomeTxid: txid,
    })
  })

  it('sends nothing, retryably, when the plan hands back an input with no tapscript leaf', async () => {
    const at = deposit()
    const real = vi.mocked(buildOfferFillPlan).getMockImplementation()!
    vi.mocked(buildOfferFillPlan).mockImplementationOnce(async (...args) => {
      const plan = await real(...args)
      const tx = Transaction.fromPSBT(base64.decode(plan.arkTx))
      tx.updateInput(1, { tapLeafScript: undefined })
      return { ...plan, arkTx: base64.encode(tx.toPSBT()) }
    })
    const context = ctx([fundingCoin(80_000)])

    const outcome = await fulfillOffer(context, 'http://emulator.test', v2Offer(), at).catch((error: unknown) => error)

    expect(outcome).toBeInstanceOf(OfferNotSubmittedError)
    expect(state.arkdTx).toBeUndefined()
    expect(context.reservations.reserved().size).toBe(0)
  })

  it('bounds a finalize arkd never answers, leaving the accepted graph for the sweep', async () => {
    const at = deposit()
    state.arkd = 'accept'
    const finalize = vi.fn(() => new Promise<void>(() => {}))
    state.onArkdFinalize = finalize
    const context = ctx([fundingCoin(80_000)], undefined, signer)
    vi.useFakeTimers()
    onTestFinished(() => void vi.useRealTimers())
    const running = fulfillOffer(context, 'http://emulator.test', v2Offer(), at).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(DIRECT_FILL_SEND_TIMEOUT_MS + 1_000)
    const outcome = await running

    expect(finalize).toHaveBeenCalledOnce()
    expect((outcome as Error).message).toMatch(/^the finalize of the fill [0-9a-f]{64} did not answer within /)
    expect(outcome).not.toBeInstanceOf(OfferNotSubmittedError)
    expect(outcome).not.toBeInstanceOf(OfferSubmitRejectedError)
    const key = `standalone:${at.txid}:${at.vout}`
    expect(context.reservations.reserved().size).toBe(1)
    expect(await directFills.read(key)).toMatchObject({ phase: 'submitting', acknowledged: false })
    expect(directFills.invocationActive(key)).toBe(false)
  })

  it('keeps the pins through a lost reply, and the sweep finalizes what arkd holds', async () => {
    const at = deposit()
    state.arkd = 'lost'
    const context = ctx([fundingCoin(80_000)], undefined, signer)

    await expect(fulfillOffer(context, 'http://emulator.test', v2Offer(), at)).rejects.toThrow(
      'accepted fill reply lost',
    )
    expect(context.reservations.reserved().size).toBe(1)
    expect((await directFills.list())[0]?.phase).toBe('submitting')

    const recovery = createDirectFillRecovery({
      attempts: directFills,
      chain: context.wallet.indexerProvider,
      parent: () => null,
      coins: async () => [],
      serverUnrollScript: {} as never,
      graph: { ark: context.wallet.arkProvider, signer, serverKey: SERVER_KEY, solverKeys: [hex.encode(takerKey)] },
    })
    await recovery.sweep()
    state.finalizedCheckpoints!.forEach(signedByEveryLeafKey)
    await recovery.sweep()

    expect(await directFills.list()).toEqual([])
    expect(context.reservations.reserved().size).toBe(0)
  })

  /** What the SDK's provider throws for arkd's own refusal body. */
  const arkdRefusal = (...outpoints: string[]) =>
    maybeArkError(
      new Error(
        JSON.stringify({
          code: 3,
          message: 'VTXO_ALREADY_SPENT (6): vtxo(s) already spent',
          details: [
            {
              '@type': 'type.googleapis.com/ark.v1.ErrorDetails',
              code: 6,
              name: 'VTXO_ALREADY_SPENT',
              message: 'VTXO_ALREADY_SPENT (6): vtxo(s) already spent',
              metadata: { vtxo_outpoint: outpoints[0], vtxo_outpoints: `[${outpoints.join(' ')}]` },
            },
          ],
        }),
      ),
    )!

  it('closes a graph arkd itself refused as rejected, so the same row retries and fills', async () => {
    const at = deposit()
    const coin = fundingCoin(80_000)
    const context = ctx([coin], undefined, signer)
    const parent = { kind: 'rfq' as const, id: 'row' }
    state.onArkdSubmit = async () => {
      throw arkdRefusal(`${coin.txid}:${coin.vout}`)
    }
    const outcome = await fulfillOffer(context, 'http://emulator.test', v2Offer(), at, { parent }).catch((e) => e)
    expect(outcome).toMatchObject({ depositSpent: false, spentOutpoints: [`${coin.txid}:${coin.vout}`] })
    expect(context.reservations.reserved().size).toBe(1)
    expect(await directFills.read('rfq:row')).toMatchObject({ phase: 'rejected', acknowledged: false })

    state.onArkdSubmit = undefined
    await sweepFor(context, walkedBack)
    expect(await directFills.read('rfq:row')).toMatchObject({ phase: 'rejected', acknowledged: true })
    expect(context.reservations.reserved().size).toBe(0)

    state.arkd = 'accept'
    const txid = await fulfillOffer(context, 'http://emulator.test', v2Offer(), at, { parent })
    expect(await directFills.read('rfq:row')).toMatchObject({ phase: 'settled', outcomeTxid: txid })
  })

  it('leaves a fill arkd accepted in submitting, whatever finalizing it throws', async () => {
    const at = deposit()
    const coin = fundingCoin(80_000)
    state.arkd = 'accept'
    const context = ctx([coin], undefined, signer)
    const refusal = arkdRefusal(`${coin.txid}:${coin.vout}`)
    const finalizeTx = vi.spyOn(context.wallet.arkProvider, 'finalizeTx').mockRejectedValueOnce(refusal)
    const outcome = await fulfillOffer(context, 'http://emulator.test', v2Offer(), at).catch((e) => e)
    expect(finalizeTx).toHaveBeenCalled()
    expect(outcome).toBe(refusal)
    expect(outcome).not.toBeInstanceOf(OfferSubmitRejectedError)
    expect(context.reservations.reserved().size).toBe(1)
    expect((await directFills.list())[0]?.phase).toBe('submitting')
  })

  it('leaves arkd naming the deposit beside one of our coins unclassified', async () => {
    const at = deposit()
    const coin = fundingCoin(80_000)
    const refusal = arkdRefusal(`${at.txid}:${at.vout}`, `${coin.txid}:${coin.vout}`)
    state.onArkdSubmit = async () => {
      throw refusal
    }
    const outcome = await fulfillOffer(ctx([coin], undefined, signer), 'http://emulator.test', v2Offer(), at).catch(
      (e) => e,
    )
    expect(outcome).toBe(refusal)
    expect((await directFills.list())[0]?.phase).toBe('submitting')
  })
})
