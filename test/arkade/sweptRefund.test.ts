import { describe, it, expect, vi, beforeEach } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { base64, hex } from '@scure/base'
import {
  ArkAddress,
  Extension,
  MnemonicIdentity,
  MultisigTapscript,
  SettlementEventType,
  Transaction,
  VtxoScript,
} from '@arkade-os/sdk'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import type { ArkadeContext, FundedOutput } from '@arkade-os/solver-arkade/arkade/wallet.js'

// Constructed inside the module under test, so a file-scoped mock is the only
// seam. What this asserts is the INTENT registered.
// `vi.hoisted`: this file imports the mocked module at top level, so the
// factory runs before a plain const would exist.
const { submitIntent, join } = vi.hoisted(() => ({
  submitIntent: vi.fn(async ({ proof }: { proof: string }) => proof),
  join: vi.fn(async () => 'commitment-txid'),
}))
vi.mock('@arkade-os/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arkade-os/sdk')>()
  return {
    ...actual,
    RestEmulatorProvider: vi.fn().mockImplementation(() => ({ submitIntent })),
    Batch: { ...actual.Batch, join },
    // The handler tests sign a stub tree, which the real graph checks would reject.
    validateVtxoTxGraph: vi.fn(),
    validateBatchRecipients: vi.fn(),
  }
})

const { refundSweptSwapScript, sweptRefundBatchHandler } =
  await import('@arkade-os/solver-arkade/arkade/sweptRefund.js')
const { claimSweptSwapScript } = await import('@arkade-os/solver-arkade/arkade/sweptClaim.js')

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program])

const identity = MnemonicIdentity.fromMnemonic(
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  { isMainnet: false },
)
const RECEIVER = await identity.xOnlyPublicKey()
const SERVER = key(3)
const CLIENT_REFUND = p2tr(key(5))
const SOLVER_PAYOUT = p2tr(key(13))

const swapScript = () =>
  new CovenantSwapScript({
    receiver: RECEIVER,
    server: SERVER,
    preimageHash: ripemd160(sha256(new Uint8Array(32).fill(7))),
    refundLocktime: 1_800_000_000,
    claimDelay: 512,
    client: key(11),
    clientRefundDelay: 6144,
    refundWithoutServerDelay: 5120,
    nonInteractiveParameters: {
      emulatorPubkey: key(9),
      receiverPkScript: SOLVER_PAYOUT,
      senderPkScript: CLIENT_REFUND,
    },
  })

const unifiedScript = () =>
  new CovenantSwapScript({
    receiver: RECEIVER,
    server: SERVER,
    preimageHash: ripemd160(sha256(new Uint8Array(32).fill(7))),
    refundLocktime: 1_800_000_000,
    claimDelay: 512,
    client: key(11),
    clientRefundDelay: 6144,
    refundWithoutServerDelay: 5120,
    unifiedHtlc: { amountSats: 1976, receiverPkScript: SOLVER_PAYOUT, senderPkScript: CLIENT_REFUND },
  })

const sourceTx = (vout: number, amount: bigint): { id: string; b64: string } => {
  const tx = new Transaction({ allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true })
  tx.addInput({ txid: 'c'.repeat(64), index: vout, witnessUtxo: { script: CLIENT_REFUND, amount: 1_000_000n } })
  tx.addOutput({ script: CLIENT_REFUND, amount })
  return { id: tx.id, b64: base64.encode(tx.toPSBT()) }
}

const FLOAT_FORFEIT = MultisigTapscript.encode({ pubkeys: [RECEIVER, SERVER] }).script
const FLOAT_SCRIPT = new VtxoScript([FLOAT_FORFEIT])
const FLOAT_TAPTREE = FLOAT_SCRIPT.encode()
const FLOAT_LEAF = FLOAT_SCRIPT.findLeaf(hex.encode(FLOAT_FORFEIT))

interface Stack {
  ctx: ArkadeContext
  registered: { proof: string }[]
  topics: string[][]
}

const stack = (options: {
  swept: readonly FundedOutput[]
  inputFee?: string
  outputFee?: string
  floatCoins?: { txid: string; vout: number; value: number; isSwept?: boolean }[]
  duringFloatRead?: (reservations: ReturnType<typeof createReservationLedger>) => void
  beforeStreamStarted?: () => Promise<void>
  omitStreamStarted?: boolean
  streamError?: Error
  operatorHolds?: boolean
}): Stack => {
  const virtualTxs = new Map<string, string>()
  for (const output of options.swept) virtualTxs.set(output.txid, sourceTx(output.vout, BigInt(output.value)).b64)
  for (const coin of options.floatCoins ?? []) virtualTxs.set(coin.txid, sourceTx(coin.vout, BigInt(coin.value)).b64)
  const registered: { proof: string }[] = []
  const topics: string[][] = []
  const reservations = createReservationLedger()

  const ctx = {
    identity,
    hrp: 'ark',
    dustSats: 330n,
    vtxoMinSats: 1n,
    reservations,
    wallet: {
      arkServerPublicKey: SERVER,
      getAddress: async () => new ArkAddress(SERVER, key(21), 'ark').encode(),
      // Honours `withRecoverable` as the SDK read does: off, a swept coin is not returned.
      getSpendableVtxos: async (filter?: { withRecoverable?: boolean }) => {
        options.duringFloatRead?.(reservations)
        return (options.floatCoins ?? [])
          .filter((coin) => filter?.withRecoverable === true || coin.isSwept !== true)
          .map((coin) => ({
            ...coin,
            isSwept: coin.isSwept === true,
            createdAt: new Date(0),
            tapTree: FLOAT_TAPTREE,
            forfeitTapLeafScript: FLOAT_LEAF,
            intentTapLeafScript: FLOAT_LEAF,
          }))
      },
      arkProvider: {
        getInfo: async () => ({
          network: 'regtest',
          signerPubkey: hex.encode(SERVER),
          deprecatedSigners: options.operatorHolds ? [{ pubkey: hex.encode(key(9)), cutoffDate: 0n }] : [],
          dust: 330n,
          vtxoTreeExpiry: 180n,
          forfeitPubkey: hex.encode(SERVER),
          forfeitAddress: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
          fees: { intentFee: { offchainInput: options.inputFee ?? '', offchainOutput: options.outputFee ?? '' } },
        }),
        registerIntent: async (intent: { proof: string }) => {
          registered.push(intent)
          return 'intent-1'
        },
        getEventStream: (_signal: AbortSignal, subscribed: string[]) => {
          topics.push(subscribed)
          return (async function* () {
            await options.beforeStreamStarted?.()
            if (options.streamError) throw options.streamError
            if (!options.omitStreamStarted) yield { type: SettlementEventType.StreamStarted, id: 'stream-1' }
          })()
        },
      },
      indexerProvider: {
        getVirtualTxs: async (txids: string[]) => ({
          txs: txids.map((id) => virtualTxs.get(id)).filter((tx): tx is string => tx !== undefined),
        }),
      },
    },
  } as unknown as ArkadeContext
  return { ctx, registered, topics }
}

const proofOf = (registered: { proof: string }[]): InstanceType<typeof Transaction> =>
  Transaction.fromPSBT(base64.decode(registered.at(-1)!.proof))

describe('swept claim intent fees', () => {
  it('prices the change output at its actual amount', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const feeCoin = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, registered } = stack({ swept, outputFee: 'amount * 0.01', floatCoins: [feeCoin] })

    await claimSweptSwapScript(ctx, swapScript(), swept, new Uint8Array(32).fill(7), 1976)

    expect(proofOf(registered).getOutput(1).amount).toBe(49_485n)
  })

  it('prices the swept input from its mint time', async () => {
    const swept: FundedOutput[] = [
      { txid: sourceTx(0, 1976n).id, vout: 0, value: 1976, createdAt: new Date(86_400_000) },
    ]
    const feeCoin = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, registered } = stack({ swept, inputFee: 'birth / 86400.0', floatCoins: [feeCoin] })

    await claimSweptSwapScript(ctx, swapScript(), swept, new Uint8Array(32).fill(7), 1976)

    expect(proofOf(registered).getOutput(1).amount).toBe(49_999n)
  })
})

describe('swept claim event subscription', () => {
  const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]

  it('waits for the stream acknowledgment before registering the intent', async () => {
    let acknowledge!: () => void
    const streamReady = new Promise<void>((resolve) => {
      acknowledge = resolve
    })
    const { ctx, registered, topics } = stack({ swept, beforeStreamStarted: () => streamReady })
    const prepared = vi.fn(async () => undefined)
    const claim = claimSweptSwapScript(
      ctx,
      swapScript(),
      swept,
      new Uint8Array(32).fill(7),
      1976,
      undefined,
      undefined,
      prepared,
    )

    await vi.waitFor(() => expect(topics).toHaveLength(1))
    expect(registered).toHaveLength(0)
    expect(prepared).not.toHaveBeenCalled()
    acknowledge()
    await expect(claim).resolves.toBe('commitment-txid')
    expect(prepared).toHaveBeenCalledOnce()
    expect(registered).toHaveLength(1)
  })

  it.each([
    {
      name: 'closes without an acknowledgment',
      options: { omitStreamStarted: true },
      message: 'subscription was acknowledged',
    },
    {
      name: 'fails before an acknowledgment',
      options: { streamError: new Error('stream unavailable') },
      message: 'stream unavailable',
    },
  ])('$name', async ({ options, message }) => {
    const { ctx, registered } = stack({ swept, ...options })
    const prepared = vi.fn(async () => undefined)

    await expect(
      claimSweptSwapScript(ctx, swapScript(), swept, new Uint8Array(32).fill(7), 1976, undefined, undefined, prepared),
    ).rejects.toThrow(message)
    expect(prepared).not.toHaveBeenCalled()
    expect(registered).toHaveLength(0)
    expect(ctx.reservations.reserved().size).toBe(0)
  })
})

describe('refundSweptSwapScript on a UnifiedHTLC lockup', () => {
  const swept: FundedOutput[] = [
    { txid: sourceTx(0, 5016n).id, vout: 0, value: 5016 },
    { txid: sourceTx(1, 1512n).id, vout: 1, value: 1512 },
  ]
  const coin = (vout: number) => ({ txid: sourceTx(vout, 50_000n).id, vout, value: 50_000 })

  beforeEach(() => {
    submitIntent.mockClear()
    join.mockClear()
  })

  it('registers one intent per output, spent at vin 1 and refunded at output 0', async () => {
    const { ctx, registered } = stack({ swept })

    await refundSweptSwapScript(ctx, 'http://emulator', unifiedScript(), swept, CLIENT_REFUND)

    expect(submitIntent).not.toHaveBeenCalled()
    expect(registered).toHaveLength(swept.length)
    swept.forEach((lockup, index) => {
      const proof = Transaction.fromPSBT(base64.decode(registered[index]!.proof))
      expect(proof.inputsLength).toBe(2)
      expect(hex.encode(proof.getInput(1).txid!)).toBe(lockup.txid)
      expect(proof.outputsLength).toBe(2)
      expect(hex.encode(proof.getOutput(0).script!)).toBe(hex.encode(CLIENT_REFUND))
      expect(proof.getOutput(0).amount).toBe(BigInt(lockup.value))
      const packet = Extension.fromBytes(proof.getOutput(1).script!).getEmulatorPacket()
      expect(packet?.entries.map((entry) => entry.vin)).toEqual([1])
      expect(hex.encode(packet!.entries[0]!.script)).toBe(hex.encode(unifiedScript().refundArkadeScript))
    })
  })

  it('pays each intent from its own fee coin, keeping the refund at output 0', async () => {
    const { ctx, registered } = stack({ swept, inputFee: 'amount * 0.01', floatCoins: [coin(8), coin(9)] })

    await refundSweptSwapScript(ctx, 'http://emulator', unifiedScript(), swept, CLIENT_REFUND)

    const proofs = registered.map(({ proof }) => Transaction.fromPSBT(base64.decode(proof)))
    expect(proofs.map((proof) => hex.encode(proof.getInput(2).txid!))).toEqual([coin(8).txid, coin(9).txid])
    expect(proofs.map((proof) => proof.getOutput(0).amount)).toEqual([5016n, 1512n])
    expect(ctx.reservations.reserved().size).toBe(0)
  })

  it('still refunds the other outputs when one batch fails, and reports the failure', async () => {
    join.mockRejectedValueOnce(new Error('batch failed'))
    const { ctx, registered } = stack({ swept })

    await expect(refundSweptSwapScript(ctx, 'http://emulator', unifiedScript(), swept, CLIENT_REFUND)).rejects.toThrow(
      'batch failed',
    )
    expect(registered).toHaveLength(2)
  })
})

describe('refundSweptSwapScript builds an intent the covenant can satisfy', () => {
  beforeEach(() => {
    submitIntent.mockClear()
    join.mockClear()
    submitIntent.mockImplementation(async ({ proof }: { proof: string }) => proof)
  })

  it('skips the emulator and registers straight with arkd when arkd holds the co-signer key, and only then', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    for (const operatorHolds of [true, false]) {
      submitIntent.mockClear()
      const { ctx, registered } = stack({ swept, operatorHolds })
      await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)
      expect(submitIntent).toHaveBeenCalledTimes(operatorHolds ? 0 : 1)
      expect(registered).toHaveLength(1)
    }
  })

  it('puts the extension at output 0 with value 0, naming every lockup vin', async () => {
    const swept: FundedOutput[] = [
      { txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 },
      { txid: sourceTx(1, 1505n).id, vout: 1, value: 1505 },
    ]
    const { ctx, registered } = stack({ swept })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    const proof = proofOf(registered)
    const extension = proof.getOutput(0)
    expect(extension.amount).toBe(0n)
    // Never vin 0, which is the toSpend copy the emulator synthesises.
    const packet = Extension.fromBytes(extension.script!).getEmulatorPacket()
    expect(packet?.entries.map((entry) => entry.vin)).toEqual([1, 2])
    expect(packet?.entries.map((entry) => hex.encode(entry.script))).toEqual(
      [1, 2].map(() => hex.encode(swapScript().refundArkadeScript)),
    )
  })

  it('answers each lockup at vin k with the refund at output k, for at least its value', async () => {
    const swept: FundedOutput[] = [
      { txid: sourceTx(0, 5016n).id, vout: 0, value: 5016 },
      { txid: sourceTx(1, 1512n).id, vout: 1, value: 1512 },
      { txid: sourceTx(2, 1976n).id, vout: 2, value: 1976 },
    ]
    const { ctx, registered } = stack({ swept })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    const proof = proofOf(registered)
    // The real coins start at 1, and the covenant at vin k reads output k.
    expect(proof.inputsLength).toBe(swept.length + 1)
    swept.forEach((lockup, index) => {
      const vin = index + 1
      expect(hex.encode(proof.getInput(vin).txid!)).toBe(lockup.txid)
      expect(proof.getInput(vin).index).toBe(lockup.vout)
      const refund = proof.getOutput(vin)
      expect(hex.encode(refund.script!)).toBe(hex.encode(CLIENT_REFUND))
      expect(refund.amount).toBe(BigInt(lockup.value))
    })
    expect(proof.outputsLength).toBe(swept.length + 1)
  })

  it('takes no fee coin and leaves no change when the server prices the intent at zero', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const { ctx, registered } = stack({
      swept,
      floatCoins: [{ txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }],
    })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    const proof = proofOf(registered)
    expect(proof.inputsLength).toBe(2)
    expect(proof.outputsLength).toBe(2)
    expect(ctx.reservations.reserved().size).toBe(0)
  })

  it('appends the fee coin LAST and its change LAST when the server charges per input', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const feeCoin = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, registered } = stack({ swept, inputFee: 'amount * 0.01', floatCoins: [feeCoin] })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    const proof = proofOf(registered)
    expect(proof.inputsLength).toBe(3)
    expect(hex.encode(proof.getInput(2).txid!)).toBe(feeCoin.txid)
    expect(proof.outputsLength).toBe(3)
    const change = proof.getOutput(2)
    expect(change.amount).toBeLessThan(BigInt(feeCoin.value))
    expect(change.amount).toBeGreaterThanOrEqual(330n)
    // What arkd prices: proof inputs minus outputs. 1% of each input here.
    const fee = BigInt(feeCoin.value) + 1976n - (1976n + change.amount!)
    expect(fee).toBeGreaterThanOrEqual(BigInt(Math.floor(50_000 * 0.01)) + BigInt(Math.floor(1976 * 0.01)))
  })

  it('prices the change output at its actual amount', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const feeCoin = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, registered } = stack({ swept, outputFee: 'amount * 0.01', floatCoins: [feeCoin] })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    expect(proofOf(registered).getOutput(2).amount).toBe(49_485n)
  })

  it('prices a swept input using its mint time', async () => {
    const swept: FundedOutput[] = [
      { txid: sourceTx(0, 1976n).id, vout: 0, value: 1976, createdAt: new Date(86_400_000) },
    ]
    const feeCoin = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, registered } = stack({ swept, inputFee: 'birth / 86400.0', floatCoins: [feeCoin] })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    expect(proofOf(registered).getOutput(2).amount).toBe(49_999n)
  })

  it("subscribes to the fee coin's outpoint, the topic arkd routes its connector under", async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const feeCoin = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, topics } = stack({ swept, inputFee: 'amount * 0.01', floatCoins: [feeCoin] })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    expect(topics.at(-1)).toEqual(expect.arrayContaining([`${swept[0]!.txid}:0`, `${feeCoin.txid}:9`]))
  })

  it.each(['claim', 'refund'])('keeps an unresolved withdrawal top-up out of the swept %s fee', async (kind) => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const fee = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, registered } = stack({ swept, inputFee: 'amount * 0.01', floatCoins: [fee] })
    ctx.pendingWithdrawalInputs = async () => new Set([`${fee.txid}:${fee.vout}`])
    const spending =
      kind === 'claim'
        ? claimSweptSwapScript(ctx, swapScript(), swept, new Uint8Array(32).fill(7), 1976)
        : refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)
    await expect(spending).rejects.toThrow('no sats-only float coin')
    expect(registered).toHaveLength(0)
  })

  it('passes over a fee coin a funding pins while the float is being read', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const cheapest = { txid: sourceTx(8, 40_000n).id, vout: 8, value: 40_000 }
    const next = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }
    const { ctx, registered } = stack({
      swept,
      inputFee: 'amount * 0.01',
      floatCoins: [cheapest, next],
      duringFloatRead: (reservations) => void reservations.reserve([cheapest]),
    })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    expect(hex.encode(proofOf(registered).getInput(2).txid!)).toBe(next.txid)
  })

  // Mining past an expiry, or a solver idle that long, leaves the whole float swept.
  it('pays the fee from a swept coin of its own when nothing spendable is left', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const sweptFloat = { txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000, isSwept: true }
    const { ctx, registered } = stack({ swept, inputFee: 'amount * 0.01', floatCoins: [sweptFloat] })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)

    expect(hex.encode(proofOf(registered).getInput(2).txid!)).toBe(sweptFloat.txid)
  })

  describe('the batch handler', () => {
    const SESSION_KEY = key(31)
    const handlerWith = (feeCoinSwept: boolean) => {
      const submitSignedForfeitTxs = vi.fn(async () => {})
      const getInfo = vi.fn(async () => ({}))
      const handler = sweptRefundBatchHandler({
        intentId: 'intent-1',
        arkProvider: { submitSignedForfeitTxs, getInfo, submitTreeNonces: async () => {} } as never,
        identity,
        session: { getPublicKey: async () => SESSION_KEY, init: async () => {}, getNonces: async () => ({}) } as never,
        network: { bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef } as never,
        recipients: [],
        feeCoin: {
          txid: 'f'.repeat(64),
          vout: 0,
          value: 50_000,
          isSwept: feeCoinSwept,
          tapTree: FLOAT_TAPTREE,
          forfeitTapLeafScript: FLOAT_LEAF,
          intentTapLeafScript: FLOAT_LEAF,
        } as never,
      })
      return { handler, submitSignedForfeitTxs, getInfo, commitment: sourceTx(0, 1_000n) }
    }
    const signTree = (handler: ReturnType<typeof handlerWith>['handler'], commitmentB64: string) =>
      handler.onTreeSigningStarted!(
        { cosignersPublicKeys: [hex.encode(SESSION_KEY)], unsignedCommitmentTx: commitmentB64 } as never,
        { leaves: () => [] } as never,
      )

    it('submits no forfeit for a swept fee coin, which arkd does not ask one for', async () => {
      const { handler, submitSignedForfeitTxs, commitment } = handlerWith(true)
      await signTree(handler, commitment.b64)

      await handler.onBatchFinalization!({ commitmentTx: commitment.b64 } as never, undefined as never, undefined)

      expect(submitSignedForfeitTxs).not.toHaveBeenCalled()
    })

    it('refuses to finalize a batch whose tree it never signed, before any forfeit', async () => {
      const { handler, submitSignedForfeitTxs, commitment } = handlerWith(false)

      await expect(
        handler.onBatchFinalization!({ commitmentTx: commitment.b64 } as never, undefined as never, undefined),
      ).rejects.toThrow(/without signing the tree/)
      expect(submitSignedForfeitTxs).not.toHaveBeenCalled()
    })

    it('stays out of a batch that does not name its intent', async () => {
      const { handler, getInfo } = handlerWith(true)
      await expect(handler.onBatchStarted!({ intentIdHashes: ['00'.repeat(32)] } as never)).resolves.toEqual({
        skip: true,
      })
      expect(getInfo).not.toHaveBeenCalled()
    })
  })

  it('refuses a refund destination other than the one the covenant pays', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const { ctx, registered } = stack({ swept })

    await expect(refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, SOLVER_PAYOUT)).rejects.toThrow(
      /not the one this covenant pays out to/,
    )
    expect(registered).toHaveLength(0)
  })

  it('releases the fee coin reservation once the batch is over', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const { ctx } = stack({
      swept,
      inputFee: 'amount * 0.01',
      floatCoins: [{ txid: sourceTx(9, 50_000n).id, vout: 9, value: 50_000 }],
    })

    await refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)
    expect(ctx.reservations.reserved().size).toBe(0)
  })

  it('refuses rather than refunding a swept output that carries an Arkade asset', async () => {
    const swept: FundedOutput[] = [
      { txid: sourceTx(0, 1976n).id, vout: 0, value: 1976, assets: [{ assetId: 'a'.repeat(68), amount: 5n }] },
    ]
    const { ctx } = stack({ swept })

    await expect(refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)).rejects.toThrow(
      /carrying Arkade assets/,
    )
  })

  it('refuses when no float coin can pay the fee and still leave dust', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const { ctx } = stack({
      swept,
      inputFee: 'amount * 0.01',
      floatCoins: [{ txid: sourceTx(9, 340n).id, vout: 9, value: 340 }],
    })

    await expect(refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)).rejects.toThrow(
      /no sats-only float coin can pay the intent fee/,
    )
  })

  it('registers nothing when the emulator answers with a different transaction', async () => {
    const swept: FundedOutput[] = [{ txid: sourceTx(0, 1976n).id, vout: 0, value: 1976 }]
    const { ctx, registered } = stack({ swept })
    // Witnesses cannot change a txid, so any other value is not ours.
    const other = new Transaction({ allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true })
    other.addInput({ txid: 'd'.repeat(64), index: 0, witnessUtxo: { script: CLIENT_REFUND, amount: 10n } })
    other.addOutput({ script: CLIENT_REFUND, amount: 10n })
    submitIntent.mockImplementation(async () => base64.encode(other.toPSBT()))

    await expect(refundSweptSwapScript(ctx, 'http://emulator', swapScript(), swept, CLIENT_REFUND)).rejects.toThrow(
      /emulator returned intent proof/,
    )
    expect(registered).toHaveLength(0)
  })

  it('refuses an empty set rather than registering an intent with no inputs', async () => {
    const { ctx } = stack({ swept: [] })
    await expect(refundSweptSwapScript(ctx, 'http://emulator', swapScript(), [], CLIENT_REFUND)).rejects.toThrow(
      /no swept outputs/,
    )
  })
})
