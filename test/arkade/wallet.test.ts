import { afterEach, describe, it, expect, vi } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { hex, base64 } from '@scure/base'
import {
  ArkAddress,
  buildOffchainTx,
  MnemonicIdentity,
  Transaction,
  CSVMultisigTapscript,
  setArkPsbtField,
  getArkPsbtFields,
  asset,
  ConditionWitness,
  Extension,
  PrevArkTxField,
  ServerResponseMismatchError,
  SingleKey,
} from '@arkade-os/sdk'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import type { ArkadeContext, FundedOutput } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { withTaprootWitnessScript } from '../support/taprootWitnessScript.js'

interface AssetGroupView {
  assetId: { toString(): string }
  outputs: { vout: number; amount: bigint | string }[]
}

// refundSwapScript constructs RestEmulatorProvider itself (not injected), so
// the only way to intercept the submitted PSBTs without changing production
// code is a module mock — scoped to this file only.
const submitTx = vi.fn(async (arkadeTxB64: string, _checkpointsB64: string[]) => ({ signedArkTx: arkadeTxB64 }))
vi.mock('@arkade-os/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arkade-os/sdk')>()
  return {
    ...actual,
    RestEmulatorProvider: vi.fn().mockImplementation(() => ({ submitTx })),
  }
})

// Imported AFTER the mock is declared (vi.mock is hoisted above imports by
// vitest, but the module under test still needs to resolve @arkade-os/sdk's
// mocked RestEmulatorProvider at call time, not at this file's own import
// time) — dynamic import keeps that ordering explicit rather than relying on
// hoisting semantics.
const {
  claimSwapScript,
  claimSwapScriptDetailed,
  finalizePendingClaim,
  finalizePendingRefund,
  refundSwapScript,
  refundWithoutReceiverSwapScript,
  findClaimPreimage,
  findLockups,
  findLockupOutpoints,
  hasCompetingClaim,
  lockupProvablySpent,
  lockupSpendEvidence,
  MAX_LOCKUP_SPEND_INPUTS,
} = await import('@arkade-os/solver-arkade/arkade/wallet.js')

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program])

const RECEIVER_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const receiverIdentity = MnemonicIdentity.fromMnemonic(RECEIVER_MNEMONIC, { isMainnet: false })
const RECEIVER = await receiverIdentity.xOnlyPublicKey()

const SERVER = key(3)
const EMULATOR = key(9)
const CLIENT = key(11)
const DEST = p2tr(key(5))
const RECEIVER_PAYOUT = p2tr(key(13))
const PREIMAGE_HASH = ripemd160(sha256(new Uint8Array(32).fill(7)))
const REFUND_LOCKTIME = 1_800_000_000
const CLAIM_DELAY = 512
const CLIENT_REFUND_DELAY = 6144
const REFUND_WITHOUT_SERVER_DELAY = 5120

/** Renamed from `baseScript`: there is one script shape now, not two. */
const baseScript = () =>
  new CovenantSwapScript({
    receiver: RECEIVER,
    server: SERVER,
    preimageHash: PREIMAGE_HASH,
    refundLocktime: REFUND_LOCKTIME,
    claimDelay: CLAIM_DELAY,
    client: CLIENT,
    clientRefundDelay: CLIENT_REFUND_DELAY,
    refundWithoutServerDelay: REFUND_WITHOUT_SERVER_DELAY,
    nonInteractiveParameters: {
      emulatorPubkey: EMULATOR,
      receiverPkScript: RECEIVER_PAYOUT,
      senderPkScript: DEST,
    },
  })

const extendedScript = () =>
  new CovenantSwapScript({
    receiver: RECEIVER,
    server: SERVER,
    preimageHash: PREIMAGE_HASH,
    refundLocktime: REFUND_LOCKTIME,
    claimDelay: CLAIM_DELAY,
    client: CLIENT,
    clientRefundDelay: CLIENT_REFUND_DELAY,
    refundWithoutServerDelay: REFUND_WITHOUT_SERVER_DELAY,
    nonInteractiveParameters: {
      emulatorPubkey: EMULATOR,
      receiverPkScript: RECEIVER_PAYOUT,
      senderPkScript: DEST,
    },
  })

const buildFundingTx = (
  outputs: { script: Uint8Array; amount: bigint }[],
): { id: string; b64: string; bytes: Uint8Array } => {
  const tx = new Transaction({ allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true })
  tx.addInput({ txid: 'c'.repeat(64), index: 0, witnessUtxo: { script: DEST, amount: 100_000n } })
  for (const output of outputs) tx.addOutput(output)
  return { id: tx.id, b64: base64.encode(tx.toPSBT()), bytes: tx.toBytes(true) }
}

const FUNDING = buildFundingTx([{ script: DEST, amount: 50_000n }])
const FUNDED: FundedOutput[] = [{ txid: FUNDING.id, vout: 0, value: 50_000 }]

// A minimal but real serverUnrollScript — buildOffchainTx only needs a
// well-formed CSVMultisigTapscript, not the actual connected server's.
const serverUnrollScript = CSVMultisigTapscript.encode({
  timelock: { type: 'seconds', value: 512n },
  pubkeys: [SERVER],
})

const serverKey = SingleKey.fromPrivateKey(new Uint8Array(32).fill(3))
const cosign = async (psbt: string) =>
  base64.encode((await serverKey.sign(Transaction.fromPSBT(base64.decode(psbt)))).toPSBT())

/** What an arkd before v0.9.22 returns: each checkpoint rebuilt without our signatures or Ark fields, then cosigned. */
const rebuiltCheckpoint = (psbt: string): Promise<string> => {
  const tx = Transaction.fromPSBT(base64.decode(psbt))
  tx.updateInput(0, { tapScriptSig: undefined, unknown: undefined }, true)
  return cosign(base64.encode(tx.toPSBT()))
}

const signerKeys = (tx: Transaction): string[] =>
  (tx.getInput(0).tapScriptSig ?? []).map(([sigKey]) => hex.encode(sigKey.pubKey))

const arkdSigning = (signer: Uint8Array) => ({
  getInfo: async () => ({ network: 'regtest', signerPubkey: hex.encode(signer), deprecatedSigners: [] }),
})

const ctx = (virtualTxs: Record<string, string> = { [FUNDING.id]: FUNDING.b64 }): ArkadeContext =>
  ({
    identity: receiverIdentity,
    wallet: {
      serverUnrollScript,
      arkProvider: arkdSigning(SERVER),
      indexerProvider: {
        getVirtualTxs: vi.fn(async (txids: string[]) => ({
          txs: txids.map((id) => virtualTxs[id]).filter((tx): tx is string => tx !== undefined),
        })),
      },
    } as unknown as ArkadeContext['wallet'],
  }) as ArkadeContext

describe('refundSwapScript', () => {
  it('does not throw on the base program leaf, where the receiver is not a signer', async () => {
    submitTx.mockClear()
    await expect(refundSwapScript(ctx(), 'http://emulator.test', baseScript(), FUNDED, DEST)).resolves.toBeTruthy()
    expect(submitTx).toHaveBeenCalledOnce()
  })

  it('signs the checkpoint on the extended leaf, where the receiver IS a signer', async () => {
    submitTx.mockClear()
    await refundSwapScript(ctx(), 'http://emulator.test', extendedScript(), FUNDED, DEST)
    expect(submitTx).toHaveBeenCalledOnce()
    const [, checkpointsB64] = submitTx.mock.calls[0] as [string, string[]]
    const checkpoint = Transaction.fromPSBT(base64.decode(checkpointsB64[0]!))
    const input = checkpoint.getInput(0)
    // A real schnorr signature was attached for the receiver's own leaf —
    // this is the property the checkpoint-signing bug broke: it either threw
    // before reaching here, or (pre-fix, on a broken submit path) left this
    // empty because signing was skipped entirely.
    expect(input.tapScriptSig).toBeDefined()
    expect(input.tapScriptSig!.length).toBeGreaterThan(0)
    const [sigKey, sig] = input.tapScriptSig![0]!
    expect(hex.encode(sigKey.pubKey)).toBe(hex.encode(RECEIVER))
    expect(sig.length).toBeGreaterThanOrEqual(64)
  })

  it('rejects when there is nothing funded to refund', async () => {
    await expect(refundSwapScript(ctx(), 'http://emulator.test', baseScript(), [], DEST)).rejects.toThrow(
      /nothing to refund/,
    )
  })

  it('attaches each input funding virtual tx as a PrevArkTx field, on the input it funds', async () => {
    submitTx.mockClear()
    const script = extendedScript()
    const fundingA = buildFundingTx([{ script: script.pkScript, amount: 50_000n }])
    const fundingB = buildFundingTx([
      { script: DEST, amount: 1_000n },
      { script: script.pkScript, amount: 30_000n },
    ])
    const funded: FundedOutput[] = [
      { txid: fundingA.id, vout: 0, value: 50_000 },
      { txid: fundingB.id, vout: 1, value: 30_000 },
    ]
    await refundSwapScript(
      ctx({ [fundingA.id]: fundingA.b64, [fundingB.id]: fundingB.b64 }),
      'http://emulator.test',
      script,
      funded,
      DEST,
    )
    const [arkadeTxB64] = submitTx.mock.calls[0] as [string, string[]]
    const arkTx = Transaction.fromPSBT(base64.decode(arkadeTxB64))
    const fieldsA = getArkPsbtFields(arkTx, 0, PrevArkTxField)
    const fieldsB = getArkPsbtFields(arkTx, 1, PrevArkTxField)
    expect(fieldsA).toHaveLength(1)
    expect(hex.encode(fieldsA[0]!)).toBe(hex.encode(fundingA.bytes))
    expect(fieldsB).toHaveLength(1)
    expect(hex.encode(fieldsB[0]!)).toBe(hex.encode(fundingB.bytes))
  })

  it('refunds a lockup whose funding tx carries a witnessScript on its taproot input', async () => {
    submitTx.mockClear()
    const script = extendedScript()
    const funding = buildFundingTx([{ script: script.pkScript, amount: 21_080n }])
    const stray = base64.encode(withTaprootWitnessScript(base64.decode(funding.b64), script.refund()[1]))
    await refundSwapScript(
      ctx({ [funding.id]: stray }),
      'http://emulator.test',
      script,
      [{ txid: funding.id, vout: 0, value: 21_080 }],
      DEST,
    )
    const [arkadeTxB64] = submitTx.mock.calls[0] as [string, string[]]
    const [prevArkTx] = getArkPsbtFields(Transaction.fromPSBT(base64.decode(arkadeTxB64)), 0, PrevArkTxField)
    expect(hex.encode(prevArkTx!)).toBe(hex.encode(funding.bytes))
  })

  it('refuses to submit when the indexer cannot produce a funding tx the emulator will demand', async () => {
    submitTx.mockClear()
    await expect(refundSwapScript(ctx({}), 'http://emulator.test', baseScript(), FUNDED, DEST)).rejects.toThrow(
      /virtual tx/,
    )
    expect(submitTx).not.toHaveBeenCalled()
  })

  it('goes to arkd, submit then finalize, when arkd holds the co-signer key, current or deprecated, and to the emulator otherwise', async () => {
    const arkdSubmitTx = vi.fn(async (arkadeTxB64: string, checkpointsB64: string[]) => ({
      arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
      finalArkTx: await cosign(arkadeTxB64),
      signedCheckpointTxs: await Promise.all(checkpointsB64.map(cosign)),
    }))
    const finalizeTx = vi.fn(async (_arkTxid: string, _checkpointsB64: string[]) => undefined)
    const routed = (signer: Uint8Array, deprecated: Uint8Array[] = []): ArkadeContext => {
      const base = ctx()
      const info = {
        network: 'regtest',
        signerPubkey: hex.encode(signer),
        deprecatedSigners: deprecated.map((pubkey) => ({ pubkey: hex.encode(pubkey), cutoffDate: 0n })),
      }
      const arkProvider = { getInfo: async () => info, submitTx: arkdSubmitTx, finalizeTx }
      return { ...base, wallet: { ...base.wallet, arkProvider } } as unknown as ArkadeContext
    }

    submitTx.mockClear()
    const txid = await refundSwapScript(routed(EMULATOR), 'http://emulator.test', extendedScript(), FUNDED, DEST)
    expect(submitTx).not.toHaveBeenCalled()
    const [finalized, checkpointsB64] = finalizeTx.mock.calls[0]!
    expect(finalized).toBe(txid)
    expect(signerKeys(Transaction.fromPSBT(base64.decode(checkpointsB64[0]!)))).toEqual(
      expect.arrayContaining([hex.encode(SERVER), hex.encode(RECEIVER)]),
    )

    finalizeTx.mockClear()
    await refundSwapScript(routed(SERVER, [EMULATOR]), 'http://emulator.test', extendedScript(), FUNDED, DEST)
    expect(submitTx).not.toHaveBeenCalled()
    expect(finalizeTx).toHaveBeenCalledOnce()

    arkdSubmitTx.mockClear()
    await refundSwapScript(routed(SERVER), 'http://emulator.test', extendedScript(), FUNDED, DEST)
    expect(arkdSubmitTx).not.toHaveBeenCalled()
    expect(submitTx).toHaveBeenCalledOnce()
  })
})

describe('refundWithoutReceiverSwapScript', () => {
  // The RECEIVE-leg role assignment, modelled honestly: WE are the covenant's
  // `client` (the solver funds the lockup and is the one owed the refund) and
  // the trader — whose key we do not hold — is `receiver`. That is exactly the
  // shape in which `refundSwapScript`'s leaf is unspendable by us.
  const receiveLegScript = () =>
    new CovenantSwapScript({
      receiver: key(2),
      server: SERVER,
      preimageHash: PREIMAGE_HASH,
      refundLocktime: REFUND_LOCKTIME,
      claimDelay: CLAIM_DELAY,
      client: RECEIVER,
      clientRefundDelay: CLIENT_REFUND_DELAY,
      refundWithoutServerDelay: REFUND_WITHOUT_SERVER_DELAY,
      nonInteractiveParameters: {
        emulatorPubkey: EMULATOR,
        receiverPkScript: RECEIVER_PAYOUT,
        senderPkScript: DEST,
      },
    })

  const arkadeSubmitTx = vi.fn(async (arkadeTxB64: string, checkpointsB64: string[]) => ({
    arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
    finalArkTx: await cosign(arkadeTxB64),
    signedCheckpointTxs: await Promise.all(checkpointsB64.map(cosign)),
  }))
  const arkadeFinalizeTx = vi.fn(async (_arkTxid: string, _checkpointsB64: string[]) => undefined)
  const arkadeCtx = (): ArkadeContext =>
    ({
      identity: receiverIdentity,
      wallet: { serverUnrollScript, arkProvider: { submitTx: arkadeSubmitTx, finalizeTx: arkadeFinalizeTx } },
    }) as unknown as ArkadeContext

  afterEach(() => {
    if (vi.isMockFunction(receiverIdentity.sign)) vi.mocked(receiverIdentity.sign).mockRestore()
  })

  it('spends the refundWithoutReceiver leaf, not the receiver-dependent refund leaf', async () => {
    arkadeSubmitTx.mockClear()
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), FUNDED, DEST)
    const [arkadeTxB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    const leaf = Transaction.fromPSBT(base64.decode(arkadeTxB64)).getInput(0).tapLeafScript!
    // A PSBT's tapLeafScript entry is `script || leafVersion`, so drop the
    // trailing version byte (0xc0) before comparing against the raw script.
    // This is the assertion that fails if the wiring ever falls back to
    // `script.refund()` — it compares the leaf actually committed to.
    const committed = hex.encode(leaf[0]![1])
    expect(committed.slice(-2)).toBe('c0')
    expect(committed.slice(0, -2)).toBe(receiveLegScript().refundWithoutReceiverScript)
  })

  it('never contacts the emulator: this leaf carries no covenant to co-sign', async () => {
    submitTx.mockClear()
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), FUNDED, DEST)
    expect(submitTx).not.toHaveBeenCalled()
  })

  it('sets the transaction locktime to refundLocktime so the CLTV is enforced', async () => {
    arkadeSubmitTx.mockClear()
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), FUNDED, DEST)
    const [arkadeTxB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    expect(Transaction.fromPSBT(base64.decode(arkadeTxB64)).lockTime).toBe(REFUND_LOCKTIME)
  })

  it.each([
    ['mismatched', 'b'.repeat(64)],
    ['missing', undefined],
  ] as const)('rejects a %s Arkade txid before signing returned checkpoints', async (_, arkTxid) => {
    arkadeFinalizeTx.mockClear()
    const sign = vi.spyOn(receiverIdentity, 'sign')
    arkadeSubmitTx.mockImplementationOnce(
      async (_arkadeTxB64, checkpointsB64) =>
        ({
          ...(arkTxid === undefined ? {} : { arkTxid }),
          signedCheckpointTxs: checkpointsB64,
        }) as Awaited<ReturnType<typeof arkadeSubmitTx>>,
    )

    await expect(refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), FUNDED, DEST)).rejects.toThrow(
      /returned ark txid/,
    )
    expect(sign).toHaveBeenCalledTimes(1 + FUNDED.length)
    expect(arkadeFinalizeTx).not.toHaveBeenCalled()
  })

  it('rejects an unknown checkpoint before signing any returned checkpoint', async () => {
    arkadeFinalizeTx.mockClear()
    const sign = vi.spyOn(receiverIdentity, 'sign')
    const funded = [FUNDED[0]!, { ...FUNDED[0]!, vout: 1 }]
    arkadeSubmitTx.mockImplementationOnce(async (arkadeTxB64, checkpointsB64) => {
      const forged = Transaction.fromPSBT(base64.decode(checkpointsB64[1]!))
      forged.updateOutput(0, { script: RECEIVER_PAYOUT }, true)
      return {
        arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
        finalArkTx: await cosign(arkadeTxB64),
        signedCheckpointTxs: [checkpointsB64[0]!, base64.encode(forged.toPSBT())],
      }
    })

    await expect(refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), funded, DEST)).rejects.toThrow(
      /does not match any submitted checkpoint/,
    )
    expect(sign).toHaveBeenCalledTimes(1 + funded.length)
    expect(arkadeFinalizeTx).not.toHaveBeenCalled()
  })

  it('refuses an Arkade transaction the server did not countersign and finalizes nothing', async () => {
    arkadeFinalizeTx.mockClear()
    arkadeSubmitTx.mockImplementationOnce(async (arkadeTxB64, checkpointsB64) => ({
      arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
      finalArkTx: arkadeTxB64,
      signedCheckpointTxs: await Promise.all(checkpointsB64.map(cosign)),
    }))

    await expect(refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), FUNDED, DEST)).rejects.toBeInstanceOf(
      ServerResponseMismatchError,
    )
    expect(arkadeFinalizeTx).not.toHaveBeenCalled()
  })

  it('finalizes within submitTx when arkd keeps our checkpoint signatures', async () => {
    arkadeSubmitTx.mockClear()
    arkadeFinalizeTx.mockClear()
    const result = await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), FUNDED, DEST)

    const [arkadeTxB64, checkpointsB64] = arkadeSubmitTx.mock.calls[0]!
    expect(result).toBe(Transaction.fromPSBT(base64.decode(arkadeTxB64)).id)
    expect(signerKeys(Transaction.fromPSBT(base64.decode(checkpointsB64[0]!)))).toContain(hex.encode(RECEIVER))
    expect(arkadeFinalizeTx).not.toHaveBeenCalled()
  })

  it('finalizes rebuilt checkpoints, carrying our signatures, in the order an arkd without one-shot returned them', async () => {
    arkadeSubmitTx.mockClear()
    arkadeFinalizeTx.mockClear()
    const funded = [FUNDED[0]!, { ...FUNDED[0]!, vout: 1 }]
    arkadeSubmitTx.mockImplementationOnce(async (arkadeTxB64, checkpointsB64) => ({
      arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
      finalArkTx: await cosign(arkadeTxB64),
      signedCheckpointTxs: await Promise.all([...checkpointsB64].reverse().map(rebuiltCheckpoint)),
    }))

    const result = await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), funded, DEST)
    const [arkadeTxB64, checkpointsB64] = arkadeSubmitTx.mock.calls[0]!
    const arkTxid = Transaction.fromPSBT(base64.decode(arkadeTxB64)).id
    expect(result).toBe(arkTxid)
    expect(arkadeFinalizeTx).toHaveBeenCalledOnce()
    const [finalizedTxid, finalCheckpointsB64] = arkadeFinalizeTx.mock.calls[0]!
    expect(finalizedTxid).toBe(arkTxid)
    const finalCheckpoints = finalCheckpointsB64.map((encoded) => Transaction.fromPSBT(base64.decode(encoded)))
    expect(finalCheckpoints.map((checkpoint) => checkpoint.id)).toEqual(
      [...checkpointsB64].reverse().map((encoded) => Transaction.fromPSBT(base64.decode(encoded)).id),
    )
    for (const checkpoint of finalCheckpoints) {
      expect(
        checkpoint.getInput(0).tapScriptSig?.some(([sigKey]) => hex.encode(sigKey.pubKey) === hex.encode(RECEIVER)),
      ).toBe(true)
    }
  })

  it('rejects when there is nothing funded to refund', async () => {
    await expect(refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), [], DEST)).rejects.toThrow(
      /nothing to refund/,
    )
  })

  describe('finalizePendingRefund', () => {
    const ARKADE_TXID = 'a'.repeat(64)
    const LOCKUP_SCRIPT = hex.encode(receiveLegScript().pkScript)
    const rebuilt = () =>
      buildOffchainTx(
        [
          {
            ...FUNDED[0]!,
            tapLeafScript: receiveLegScript().refundWithoutReceiver(),
            tapTree: receiveLegScript().encode(),
          },
        ],
        [{ script: DEST, amount: 50_000n }],
        serverUnrollScript,
      ).checkpoints[0]!
    const ourCheckpointId = rebuilt().id
    const serverKey = SingleKey.fromPrivateKey(new Uint8Array(32).fill(3))
    const pendingCtx = (spentBy: string, served: string[] = []): ArkadeContext =>
      ({
        identity: receiverIdentity,
        wallet: {
          serverUnrollScript,
          arkProvider: { finalizeTx: arkadeFinalizeTx },
          indexerProvider: {
            getVtxos: vi.fn(async () => ({ vtxos: [{ ...FUNDED[0]!, isSpent: true, spentBy, arkTxId: ARKADE_TXID }] })),
            getVirtualTxs: vi.fn(async () => ({ txs: served })),
          },
        },
      }) as unknown as ArkadeContext

    it("finalizes our refund arkd accepted, carrying the server's stored signature beside ours", async () => {
      arkadeFinalizeTx.mockClear()
      const stored = base64.encode((await serverKey.sign(rebuilt())).toPSBT())
      await expect(
        finalizePendingRefund(pendingCtx(ourCheckpointId, [stored]), receiveLegScript(), LOCKUP_SCRIPT),
      ).resolves.toBe(ARKADE_TXID)

      const [arkTxid, checkpointsB64] = arkadeFinalizeTx.mock.calls[0]!
      expect(arkTxid).toBe(ARKADE_TXID)
      const checkpoint = Transaction.fromPSBT(base64.decode(checkpointsB64[0]!))
      expect(checkpoint.id).toBe(ourCheckpointId)
      expect(signerKeys(checkpoint)).toEqual(expect.arrayContaining([hex.encode(RECEIVER), hex.encode(SERVER)]))
    })

    it('leaves a lockup alone when its spend is not our refund', async () => {
      arkadeFinalizeTx.mockClear()
      await expect(
        finalizePendingRefund(pendingCtx('c'.repeat(64)), receiveLegScript(), LOCKUP_SCRIPT),
      ).resolves.toBeNull()
      expect(arkadeFinalizeTx).not.toHaveBeenCalled()
    })
  })
})

describe('a lockup sprayed with outputs anyone could have paid in', () => {
  const receiveLegScript = () =>
    new CovenantSwapScript({
      receiver: key(2),
      server: SERVER,
      preimageHash: PREIMAGE_HASH,
      refundLocktime: REFUND_LOCKTIME,
      claimDelay: CLAIM_DELAY,
      client: RECEIVER,
      clientRefundDelay: CLIENT_REFUND_DELAY,
      refundWithoutServerDelay: REFUND_WITHOUT_SERVER_DELAY,
      nonInteractiveParameters: { emulatorPubkey: EMULATOR, receiverPkScript: RECEIVER_PAYOUT, senderPkScript: DEST },
    })

  // One real 50_000 at vout 0, then 20 dust at vouts 1..20 worth `329 + vout`.
  // The 16 largest are vout 0 and vouts 6..20, together 55_130 sats.
  const SPRAYED: FundedOutput[] = [
    { txid: FUNDING.id, vout: 0, value: 50_000 },
    ...Array.from({ length: 20 }, (_, i) => ({ txid: FUNDING.id, vout: i + 1, value: 330 + i })),
  ]
  const KEPT_TOTAL = 55_130n

  const arkadeSubmitTx = vi.fn(async (arkadeTxB64: string, checkpointsB64: string[]) => ({
    arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
    finalArkTx: await cosign(arkadeTxB64),
    signedCheckpointTxs: await Promise.all(checkpointsB64.map(cosign)),
  }))
  const arkadeCtx = (): ArkadeContext =>
    ({
      identity: receiverIdentity,
      wallet: {
        serverUnrollScript,
        arkProvider: { submitTx: arkadeSubmitTx, finalizeTx: vi.fn(async () => undefined) },
        indexerProvider: { getVirtualTxs: vi.fn(async () => ({ txs: [FUNDING.b64] })) },
      },
    }) as unknown as ArkadeContext

  const CLAIM_DEST = baseScript().address('tark', SERVER).encode()
  const PREIMAGE = new Uint8Array(32).fill(7)

  // The Arkade transaction spends the CHECKPOINTS, one per lockup output and in the same
  // order, so the outputs actually selected are named there and not on it.
  const spentVouts = (checkpointsB64: string[]): number[] =>
    checkpointsB64.map((encoded) => Transaction.fromPSBT(base64.decode(encoded)).getInput(0).index!)

  it('claims at most the cap, taking the most valuable outputs', async () => {
    arkadeSubmitTx.mockClear()
    const result = await claimSwapScriptDetailed(arkadeCtx(), baseScript(), SPRAYED, PREIMAGE, CLAIM_DEST)
    const [arkadeTxB64, checkpointsB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    const vouts = spentVouts(checkpointsB64)

    expect(vouts).toHaveLength(MAX_LOCKUP_SPEND_INPUTS)
    expect(vouts).toContain(0)
    expect(Math.min(...vouts.filter((vout) => vout !== 0))).toBe(6)
    expect(Transaction.fromPSBT(base64.decode(arkadeTxB64)).getOutput(0).amount).toBe(KEPT_TOTAL)
    expect(result.inputsActuallySubmitted.map(({ vout }) => vout)).toEqual(vouts)
    expect(result.txid).toBe(Transaction.fromPSBT(base64.decode(arkadeTxB64)).id)
  })

  it('refunds without the receiver at most the cap, paying only what it spent', async () => {
    arkadeSubmitTx.mockClear()
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), SPRAYED, DEST)
    const [arkadeTxB64, checkpointsB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]

    expect(spentVouts(checkpointsB64)).toHaveLength(MAX_LOCKUP_SPEND_INPUTS)
    expect(Transaction.fromPSBT(base64.decode(arkadeTxB64)).getOutput(0).amount).toBe(KEPT_TOTAL)
  })

  it('keeps the covenant refund index-aligned over the bounded subset', async () => {
    submitTx.mockClear()
    await refundSwapScript(ctx(), 'http://emulator.test', baseScript(), SPRAYED, DEST)
    const [arkadeTxB64, checkpointsB64] = submitTx.mock.calls[0] as [string, string[]]
    const tx = Transaction.fromPSBT(base64.decode(arkadeTxB64))
    const vouts = spentVouts(checkpointsB64)
    const paid = Array.from({ length: MAX_LOCKUP_SPEND_INPUTS }, (_, i) => tx.getOutput(i).amount!)

    expect(vouts).toHaveLength(MAX_LOCKUP_SPEND_INPUTS)
    expect(vouts).toContain(0)
    expect(Math.min(...vouts.filter((vout) => vout !== 0))).toBe(6)
    expect(paid[0]).toBe(50_000n)
    expect(paid.reduce((sum, amount) => sum + amount, 0n)).toBe(KEPT_TOTAL)
  })

  it('skips an output expiring too soon to be relied on, and refuses when every one is', async () => {
    arkadeSubmitTx.mockClear()
    const expiring = { txid: FUNDING.id, vout: 0, value: 50_000, expiresAt: Math.floor(Date.now() / 1000) + 60 }
    const healthy = { txid: FUNDING.id, vout: 1, value: 1_000 }

    const result = await claimSwapScriptDetailed(arkadeCtx(), baseScript(), [expiring, healthy], PREIMAGE, CLAIM_DEST)
    const [arkadeTxB64, checkpointsB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    expect(spentVouts(checkpointsB64)).toEqual([1])
    expect(Transaction.fromPSBT(base64.decode(arkadeTxB64)).getOutput(0).amount).toBe(1_000n)
    expect(result.inputsActuallySubmitted).toEqual([healthy])

    await expect(claimSwapScript(arkadeCtx(), baseScript(), [expiring], PREIMAGE, CLAIM_DEST)).rejects.toThrow(/expir/)
  })
})

const ASSET_A = 'ab'.repeat(32) + '0100'
const ASSET_B = 'cd'.repeat(32) + '0000'

const packetOn = (arkadeTxB64: string) => {
  const tx = Transaction.fromPSBT(base64.decode(arkadeTxB64))
  return Extension.fromTx(tx).getPacketByType(asset.Packet.PACKET_TYPE)
}

/** Every group's `(assetId, output index, amount)`. */
const allocations = (packet: ReturnType<typeof packetOn>) =>
  (packet as unknown as { groups: AssetGroupView[] }).groups.flatMap((group) =>
    group.outputs.map((entry) => ({
      assetId: group.assetId.toString(),
      vout: entry.vout,
      amount: BigInt(entry.amount),
    })),
  )

describe('claimSwapScript', () => {
  const PREIMAGE = new Uint8Array(32).fill(7)
  const DESTINATION = new ArkAddress(SERVER, key(5), 'tark').encode()
  const honestServer = async (arkadeTxB64: string, checkpointsB64: string[]) => ({
    arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
    finalArkTx: await cosign(arkadeTxB64),
    signedCheckpointTxs: await Promise.all(checkpointsB64.map(cosign)),
  })
  const finalizeTx = vi.fn(async (_arkTxid: string, _checkpointsB64: string[]) => undefined)
  const claimCtx = (respond: typeof honestServer): ArkadeContext =>
    ({
      identity: receiverIdentity,
      wallet: { serverUnrollScript, arkProvider: { submitTx: respond, finalizeTx } },
    }) as unknown as ArkadeContext
  const funded = [FUNDED[0]!, { ...FUNDED[0]!, vout: 1 }]

  it('submits every input signed and revealing the preimage, and skips finalizeTx when arkd keeps them', async () => {
    finalizeTx.mockClear()
    const serverSubmit = vi.fn(honestServer)
    const txid = await claimSwapScript(claimCtx(serverSubmit), baseScript(), funded, PREIMAGE, DESTINATION)

    const [arkadeTxB64, checkpointsB64] = serverSubmit.mock.calls[0]!
    expect(txid).toBe(Transaction.fromPSBT(base64.decode(arkadeTxB64)).id)
    expect(checkpointsB64).toHaveLength(funded.length)
    for (const tx of [arkadeTxB64, ...checkpointsB64].map((psbt) => Transaction.fromPSBT(base64.decode(psbt)))) {
      for (let i = 0; i < tx.inputsLength; i++) {
        expect(getArkPsbtFields(tx, i, ConditionWitness)).toEqual([[PREIMAGE]])
        expect(tx.getInput(i).tapScriptSig?.map(([sig]) => hex.encode(sig.pubKey))).toContain(hex.encode(RECEIVER))
      }
    }
    expect(finalizeTx).not.toHaveBeenCalled()
  })

  it('can dispatch the saved claim when the ordinary input selection margin has passed', async () => {
    const started = Date.now()
    const soon = { ...funded[0]!, expiresAt: Math.floor(started / 1000) + 360 }
    const inputs = [soon, funded[1]!]
    const serverSubmit = vi.fn(honestServer)
    const wallet = claimCtx(serverSubmit)
    const prepare = vi.fn<NonNullable<Parameters<typeof claimSwapScriptDetailed>[5]>>()
    prepare.mockRejectedValueOnce(new Error('dispatch interrupted'))
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await expect(
        claimSwapScriptDetailed(wallet, baseScript(), inputs, PREIMAGE, DESTINATION, prepare),
      ).rejects.toThrow('dispatch interrupted')
      expect(serverSubmit).not.toHaveBeenCalled()
      const saved = prepare.mock.calls[0]![0]
      vi.setSystemTime(started + 120_000)
      await expect(
        claimSwapScriptDetailed(wallet, baseScript(), inputs, PREIMAGE, DESTINATION, undefined, saved),
      ).resolves.toEqual({
        txid: saved.txid,
        inputsActuallySubmitted: inputs,
      })
      await expect(
        claimSwapScriptDetailed(wallet, baseScript(), inputs, PREIMAGE, DESTINATION, undefined, {
          ...saved,
          txid: 'b'.repeat(64),
        }),
      ).rejects.toThrow('differs from the recorded attempt')
      expect(serverSubmit).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('finalizes the rebuilt checkpoints, signed and revealing the preimage, on an arkd without one-shot', async () => {
    finalizeTx.mockClear()
    const rebuilding = async (arkTx: string, checkpoints: string[]) => ({
      ...(await honestServer(arkTx, [])),
      signedCheckpointTxs: await Promise.all(checkpoints.map(rebuiltCheckpoint)),
    })
    const txid = await claimSwapScript(claimCtx(rebuilding), baseScript(), funded, PREIMAGE, DESTINATION)

    const [finalizedTxid, checkpointsB64] = finalizeTx.mock.calls[0]!
    expect(finalizedTxid).toBe(txid)
    expect(checkpointsB64).toHaveLength(funded.length)
    for (const checkpoint of checkpointsB64.map((psbt) => Transaction.fromPSBT(base64.decode(psbt)))) {
      expect(getArkPsbtFields(checkpoint, 0, ConditionWitness)).toEqual([[PREIMAGE]])
      expect(signerKeys(checkpoint)).toEqual(expect.arrayContaining([hex.encode(RECEIVER), hex.encode(SERVER)]))
    }
  })

  it.each<[string, typeof honestServer]>([
    [
      'an Arkade transaction the server did not countersign',
      async (arkTx, checkpoints) => ({ ...(await honestServer(arkTx, checkpoints)), finalArkTx: arkTx }),
    ],
    [
      'another Arkade txid',
      async (arkTx, checkpoints) => ({ ...(await honestServer(arkTx, checkpoints)), arkTxid: 'b'.repeat(64) }),
    ],
    [
      'no final Arkade transaction',
      async (arkTx, checkpoints) =>
        ({ ...(await honestServer(arkTx, checkpoints)), finalArkTx: undefined }) as unknown as Awaited<
          ReturnType<typeof honestServer>
        >,
    ],
  ])('refuses %s and finalizes nothing', async (_, respond) => {
    finalizeTx.mockClear()
    await expect(
      claimSwapScript(claimCtx(respond), baseScript(), funded, PREIMAGE, DESTINATION),
    ).rejects.toBeInstanceOf(ServerResponseMismatchError)
    expect(finalizeTx).not.toHaveBeenCalled()
  })

  it('moves every asset the lockup carries onto the claim output', async () => {
    finalizeTx.mockClear()
    const serverSubmit = vi.fn(honestServer)
    const carrying: FundedOutput[] = [
      {
        ...funded[0]!,
        assets: [
          { assetId: ASSET_A, amount: 500n },
          { assetId: ASSET_B, amount: 7n },
        ],
      },
      { ...funded[1]!, assets: [{ assetId: ASSET_A, amount: 250n }] },
    ]
    await claimSwapScript(claimCtx(serverSubmit), baseScript(), carrying, PREIMAGE, DESTINATION)

    const [arkadeTxB64] = serverSubmit.mock.calls[0]!
    expect(allocations(packetOn(arkadeTxB64))).toEqual([
      { assetId: ASSET_A, vout: 0, amount: 750n },
      { assetId: ASSET_B, vout: 0, amount: 7n },
    ])
  })
})

describe('finalizePendingClaim', () => {
  const PREIMAGE = new Uint8Array(32).fill(7)
  const ARKADE_TXID = 'a'.repeat(64)
  const LOCKUP_SCRIPT = hex.encode(baseScript().pkScript)
  const rebuilt = () =>
    buildOffchainTx(
      [{ ...FUNDED[0]!, tapLeafScript: baseScript().claim(), tapTree: baseScript().encode() }],
      [{ script: DEST, amount: 50_000n }],
      serverUnrollScript,
    ).checkpoints[0]!
  const ourCheckpointId = rebuilt().id
  const serverKey = SingleKey.fromPrivateKey(new Uint8Array(32).fill(3))
  const finalizeTx = vi.fn(async (_arkTxid: string, _checkpointsB64: string[]) => undefined)
  const pendingCtx = (spentBy: string, served: string[] = []): ArkadeContext =>
    ({
      identity: receiverIdentity,
      wallet: {
        serverUnrollScript,
        arkProvider: { finalizeTx },
        indexerProvider: {
          getVtxos: vi.fn(async () => ({
            vtxos: [{ ...FUNDED[0]!, isSpent: true, spentBy, arkTxId: ARKADE_TXID }],
          })),
          getVirtualTxs: vi.fn(async () => ({ txs: served })),
        },
      },
    }) as unknown as ArkadeContext

  it("finalizes the claim arkd accepted, carrying the server's stored signature beside ours", async () => {
    finalizeTx.mockClear()
    const stored = base64.encode((await serverKey.sign(rebuilt())).toPSBT())
    await expect(
      finalizePendingClaim(pendingCtx(ourCheckpointId, [stored]), baseScript(), LOCKUP_SCRIPT, PREIMAGE),
    ).resolves.toBe(ARKADE_TXID)

    const [arkTxid, checkpointsB64] = finalizeTx.mock.calls[0]!
    expect(arkTxid).toBe(ARKADE_TXID)
    const checkpoint = Transaction.fromPSBT(base64.decode(checkpointsB64[0]!))
    expect(checkpoint.id).toBe(ourCheckpointId)
    expect(getArkPsbtFields(checkpoint, 0, ConditionWitness)).toEqual([[PREIMAGE]])
    const keys = checkpoint.getInput(0).tapScriptSig?.map(([sig]) => hex.encode(sig.pubKey))
    expect(keys).toEqual(expect.arrayContaining([hex.encode(RECEIVER), hex.encode(SERVER)]))
  })

  it("finalizes nothing until the indexer serves the server's checkpoint", async () => {
    finalizeTx.mockClear()
    await expect(
      finalizePendingClaim(pendingCtx(ourCheckpointId), baseScript(), LOCKUP_SCRIPT, PREIMAGE),
    ).rejects.toThrow(/served no checkpoint/)
    expect(finalizeTx).not.toHaveBeenCalled()
  })

  it('leaves a lockup alone when its spend is not our claim', async () => {
    finalizeTx.mockClear()
    await expect(
      finalizePendingClaim(pendingCtx('c'.repeat(64)), baseScript(), LOCKUP_SCRIPT, PREIMAGE),
    ).resolves.toBeNull()
    expect(finalizeTx).not.toHaveBeenCalled()
  })
})

describe('hasCompetingClaim', () => {
  const input = FUNDED[0]!
  const expected = { txid: 'a'.repeat(64), inputs: [input] }
  const conflict = { ...input, isSpent: true, spentBy: 'b'.repeat(64), arkTxId: 'c'.repeat(64) }
  const probe = (vtxos: unknown[]) => {
    const getVtxos = vi.fn(async () => ({ vtxos }))
    const ctx = { wallet: { indexerProvider: { getVtxos } } } as unknown as ArkadeContext
    return { ctx, getVtxos }
  }

  it('only looks up the saved inputs and recognizes another spender', async () => {
    const { ctx, getVtxos } = probe([conflict])
    await expect(hasCompetingClaim(ctx, expected)).resolves.toBe(true)
    expect(getVtxos).toHaveBeenCalledWith(
      expect.objectContaining({ outpoints: [{ txid: input.txid, vout: input.vout }] }),
    )
  })

  it('keeps the existing claim when the indexer read fails', async () => {
    const { ctx, getVtxos } = probe([])
    getVtxos.mockRejectedValueOnce(new Error('index unavailable'))
    await expect(hasCompetingClaim(ctx, expected)).resolves.toBe(false)
  })

  it('keeps the existing claim when different inputs disagree about its spender', async () => {
    const second = { ...input, vout: input.vout + 1 }
    const { ctx } = probe([conflict, { ...conflict, ...second, arkTxId: expected.txid }])
    await expect(hasCompetingClaim(ctx, { ...expected, inputs: [input, second] })).resolves.toBe(false)
  })

  it.each(
    [
      [],
      [input],
      [{ ...conflict, value: input.value + 1 }],
      [{ ...conflict, vout: input.vout + 1 }],
      [{ ...conflict, arkTxId: expected.txid.toUpperCase() }],
      [{ ...conflict, spentBy: '' }],
      [{ ...conflict, arkTxId: 'unknown' }],
      [conflict, { ...conflict, arkTxId: expected.txid }],
    ].map((vtxos) => [vtxos]),
  )('keeps the existing claim when evidence is incomplete or ambiguous (%j)', async (vtxos) => {
    await expect(hasCompetingClaim(probe(vtxos!).ctx, expected)).resolves.toBe(false)
  })
})

/** Refunding an ASSET-carrying lockup. `buildOffchainTx` outputs are sats alone,
 *  so nothing in a sats-only test notices a missing packet. */
describe('refunding an asset-carrying lockup', () => {
  const receiveLegScript = () =>
    new CovenantSwapScript({
      receiver: key(2),
      server: SERVER,
      preimageHash: PREIMAGE_HASH,
      refundLocktime: REFUND_LOCKTIME,
      claimDelay: CLAIM_DELAY,
      client: RECEIVER,
      clientRefundDelay: CLIENT_REFUND_DELAY,
      refundWithoutServerDelay: REFUND_WITHOUT_SERVER_DELAY,
      nonInteractiveParameters: {
        emulatorPubkey: EMULATOR,
        receiverPkScript: RECEIVER_PAYOUT,
        senderPkScript: DEST,
      },
      asset: asset.AssetId.fromString(ASSET_A),
    })

  const arkadeSubmitTx = vi.fn(async (arkadeTxB64: string, checkpointsB64: string[]) => ({
    arkTxid: Transaction.fromPSBT(base64.decode(arkadeTxB64)).id,
    finalArkTx: await cosign(arkadeTxB64),
    signedCheckpointTxs: await Promise.all(checkpointsB64.map(cosign)),
  }))
  const arkadeCtx = (): ArkadeContext =>
    ({
      identity: receiverIdentity,
      wallet: {
        serverUnrollScript,
        arkProvider: { submitTx: arkadeSubmitTx, finalizeTx: vi.fn(async () => undefined) },
        indexerProvider: {
          getVirtualTxs: vi.fn(async (txids: string[]) => ({ txs: txids.map(() => FUNDING.b64) })),
        },
      },
    }) as unknown as ArkadeContext

  it('routes the whole carried amount to the refund destination', async () => {
    arkadeSubmitTx.mockClear()
    const funded: FundedOutput[] = [{ ...FUNDED[0]!, assets: [{ assetId: ASSET_A, amount: 500n }] }]
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), funded, DEST)
    const [arkadeTxB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    expect(allocations(packetOn(arkadeTxB64))).toEqual([{ assetId: ASSET_A, vout: 0, amount: 500n }])
  })

  it('sums a lockup funded by more than one payment onto the single aggregate output', async () => {
    arkadeSubmitTx.mockClear()
    const funded: FundedOutput[] = [
      { ...FUNDED[0]!, assets: [{ assetId: ASSET_A, amount: 500n }] },
      { txid: FUNDING.id, vout: 1, value: 1_000, assets: [{ assetId: ASSET_A, amount: 250n }] },
    ]
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), funded, DEST)
    const [arkadeTxB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    expect(allocations(packetOn(arkadeTxB64))).toEqual([{ assetId: ASSET_A, vout: 0, amount: 750n }])
  })

  it('declares EVERY asset the lockup carries, not only the one it is denominated in', async () => {
    // An undeclared stray is answered with ASSET_NOT_FOUND, taking the refund down.
    arkadeSubmitTx.mockClear()
    const funded: FundedOutput[] = [
      {
        ...FUNDED[0]!,
        assets: [
          { assetId: ASSET_A, amount: 500n },
          { assetId: ASSET_B, amount: 7n },
        ],
      },
    ]
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), funded, DEST)
    const [arkadeTxB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    expect(allocations(packetOn(arkadeTxB64))).toEqual(
      expect.arrayContaining([
        { assetId: ASSET_A, vout: 0, amount: 500n },
        { assetId: ASSET_B, vout: 0, amount: 7n },
      ]),
    )
  })

  it('attaches no packet at all when the lockup carries no asset', async () => {
    arkadeSubmitTx.mockClear()
    await refundWithoutReceiverSwapScript(arkadeCtx(), receiveLegScript(), FUNDED, DEST)
    const [arkadeTxB64] = arkadeSubmitTx.mock.calls[0] as [string, string[]]
    expect(() => Extension.fromTx(Transaction.fromPSBT(base64.decode(arkadeTxB64)))).toThrow()
  })

  it('keeps the covenant refund index-aligned: input i’s asset lands on output i', async () => {
    submitTx.mockClear()
    const script = receiveLegScript()
    const funded: FundedOutput[] = [
      { txid: FUNDING.id, vout: 0, value: 50_000, assets: [{ assetId: ASSET_A, amount: 500n }] },
      { txid: FUNDING.id, vout: 1, value: 30_000, assets: [{ assetId: ASSET_A, amount: 250n }] },
    ]
    await refundSwapScript(ctx(), 'http://emulator.test', script, funded, DEST)
    const [arkadeTxB64] = submitTx.mock.calls[0] as [string, string[]]
    expect(allocations(packetOn(arkadeTxB64))).toEqual([
      { assetId: ASSET_A, vout: 0, amount: 500n },
      { assetId: ASSET_A, vout: 1, amount: 250n },
    ])
  })

  it('holds that alignment when only ONE of the inputs carries an asset', async () => {
    // A sats-only input still owns an output: if the positional counter did not
    // advance across it, input 1's asset would land on output 0.
    const carrying = (vout: number): FundedOutput => ({
      txid: FUNDING.id,
      vout,
      value: 50_000,
      assets: [{ assetId: ASSET_A, amount: 500n }],
    })
    const satsOnly = (vout: number): FundedOutput => ({ txid: FUNDING.id, vout, value: 30_000 })
    const arrangements: [FundedOutput[], number][] = [
      [[carrying(0), satsOnly(1)], 0],
      [[satsOnly(0), carrying(1)], 1],
    ]
    for (const [funded, vout] of arrangements) {
      submitTx.mockClear()
      await refundSwapScript(ctx(), 'http://emulator.test', receiveLegScript(), funded, DEST)
      const [arkadeTxB64] = submitTx.mock.calls[0] as [string, string[]]
      expect(allocations(packetOn(arkadeTxB64))).toEqual([{ assetId: ASSET_A, vout, amount: 500n }])
    }
  })

  it('refuses an index-aligned refund of an input carrying two assets', async () => {
    // Unsatisfiable, and the emulator would report only `OP_VERIFY failed`.
    const funded: FundedOutput[] = [
      {
        ...FUNDED[0]!,
        assets: [
          { assetId: ASSET_A, amount: 500n },
          { assetId: ASSET_B, amount: 7n },
        ],
      },
    ]
    await expect(refundSwapScript(ctx(), 'http://emulator.test', receiveLegScript(), funded, DEST)).rejects.toThrow(
      /exactly one asset/,
    )
  })
})

describe('findLockups', () => {
  const lockupCtx = (vtxos: unknown[]): ArkadeContext =>
    ({
      wallet: {
        indexerProvider: { getVtxos: vi.fn(async () => ({ vtxos, page: { current: 1, next: 1, total: 1 } })) },
      },
    }) as unknown as ArkadeContext

  it('reports the assets an output carries, as bigints', async () => {
    const found = await findLockups(
      lockupCtx([{ txid: 'd'.repeat(64), vout: 0, value: '50000', assets: [{ assetId: 'ab', amount: '500' }] }]),
      'aa',
    )
    expect(found).toEqual([{ txid: 'd'.repeat(64), vout: 0, value: 50_000, assets: [{ assetId: 'ab', amount: 500n }] }])
  })

  it('carries an amount larger than a double can hold, without rounding it', async () => {
    // Through a `number` this comes back as ...992 and the refund under-declares.
    const huge = '9007199254740993'
    const found = await findLockups(
      lockupCtx([{ txid: 'd'.repeat(64), vout: 0, value: '330', assets: [{ assetId: 'ab', amount: huge }] }]),
      'aa',
    )
    expect(found[0]!.assets![0]!.amount).toBe(BigInt(huge))
  })

  it('leaves a sats-only output with no assets field', async () => {
    const found = await findLockups(lockupCtx([{ txid: 'd'.repeat(64), vout: 0, value: '50000' }]), 'aa')
    expect(found[0]!.assets).toBeUndefined()
  })
})

describe('findClaimPreimage', () => {
  const OUTPOINT = { txid: 'a'.repeat(64), vout: 0 }
  const SPEND_TXID = 'b'.repeat(64)
  const PREIMAGE = new Uint8Array(32).fill(9)
  const PAYMENT_HASH = hex.encode(sha256(PREIMAGE))
  const WRONG_PREIMAGE = new Uint8Array(32).fill(0xee)

  /**
   * A spend transaction for OUTPOINT, base64-PSBT-encoded exactly like a real
   * `getVirtualTxs` response.
   *
   * `matchingInputIndex` lets a test put OUR outpoint at a non-zero index,
   * proving the reader searches for the right input rather than assuming 0.
   */
  const buildSpendTxB64 = (opts: {
    spends?: { txid: string; vout: number }
    matchingInputIndex?: number
    conditionWitness?: Uint8Array[]
    finalScriptWitness?: Uint8Array[]
    strayWitnessScript?: Uint8Array
  }): string => {
    const spends = opts.spends ?? OUTPOINT
    const matchingInputIndex = opts.matchingInputIndex ?? 0
    const tx = new Transaction({ allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true })
    for (let i = 0; i <= matchingInputIndex; i++) {
      const txid = i === matchingInputIndex ? spends.txid : 'c'.repeat(64)
      const index = i === matchingInputIndex ? spends.vout : 0
      tx.addInput({
        txid,
        index,
        witnessUtxo: { script: DEST, amount: 50_000n },
      })
    }
    tx.addOutput({ script: DEST, amount: 49_000n })
    if (opts.conditionWitness) setArkPsbtField(tx, matchingInputIndex, ConditionWitness, opts.conditionWitness)
    if (opts.finalScriptWitness) {
      tx.updateInput(matchingInputIndex, { finalScriptWitness: opts.finalScriptWitness }, true)
    }
    const psbt = tx.toPSBT()
    return base64.encode(opts.strayWitnessScript ? withTaprootWitnessScript(psbt, opts.strayWitnessScript) : psbt)
  }

  /** A fake indexerProvider — getVtxos/getVirtualTxs are the only two calls findClaimPreimage makes. */
  const indexerCtx = (opts: {
    spentBy?: string
    virtualTxs?: Record<string, string>
    getVtxos?: ReturnType<typeof vi.fn>
  }): ArkadeContext =>
    ({
      wallet: {
        indexerProvider: {
          getVtxos:
            opts.getVtxos ??
            vi.fn(async () => ({
              vtxos:
                opts.spentBy === undefined
                  ? []
                  : [{ txid: OUTPOINT.txid, vout: OUTPOINT.vout, value: 50_000, status: {}, spentBy: opts.spentBy }],
            })),
          getVirtualTxs: vi.fn(async (txids: string[]) => ({
            txs: txids.map((id) => opts.virtualTxs?.[id]).filter((tx): tx is string => tx !== undefined),
          })),
        },
      } as unknown as ArkadeContext['wallet'],
    }) as ArkadeContext

  it('returns null when the outpoint has not been spent yet', async () => {
    const ctx = indexerCtx({ spentBy: '' })
    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toBeNull()
  })

  it('returns null when the indexer has no record of the outpoint at all', async () => {
    const ctx = indexerCtx({})
    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toBeNull()
  })

  it('reads a spend named only by settledBy, which spentBy alone would miss', async () => {
    // The SDK's own `isVtxoSpent` documents that the wire contract permits
    // `isSpent: true` with an EMPTY `spentBy` — so a reader that consults only
    // that field can look straight past a claim that really landed, and never
    // learn `P` for it. Union both, and this resolves.
    const spendTx = buildSpendTxB64({ conditionWitness: [PREIMAGE] })
    const ctx = {
      wallet: {
        indexerProvider: {
          getVtxos: vi.fn(async () => ({
            vtxos: [
              {
                txid: OUTPOINT.txid,
                vout: OUTPOINT.vout,
                value: 50_000,
                status: {},
                isSpent: true,
                spentBy: '',
                settledBy: SPEND_TXID,
              },
            ],
          })),
          getVirtualTxs: vi.fn(async () => ({ txs: [spendTx] })),
        },
      } as unknown as ArkadeContext['wallet'],
    } as ArkadeContext
    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toEqual(PREIMAGE)
  })

  it('reads the preimage from the ConditionWitness field of the transaction that spent the outpoint', async () => {
    const spendTx = buildSpendTxB64({ conditionWitness: [PREIMAGE] })
    const ctx = indexerCtx({ spentBy: SPEND_TXID, virtualTxs: { [SPEND_TXID]: spendTx } })
    const found = await findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)
    expect(found).toEqual(PREIMAGE)
  })

  it('reads the preimage off the Arkade tx of a claim accepted but never finalized', async () => {
    // arkd before v0.9.24 stores a two-step claim's checkpoint bare; only the Arkade tx carries `P`.
    const ARK_TXID = 'f'.repeat(64)
    const getVtxos = vi.fn(async () => ({
      vtxos: [{ ...OUTPOINT, value: 50_000, status: {}, isSpent: true, spentBy: SPEND_TXID, arkTxId: ARK_TXID }],
    }))
    const ctx = indexerCtx({
      getVtxos,
      virtualTxs: {
        [SPEND_TXID]: buildSpendTxB64({}),
        [ARK_TXID]: buildSpendTxB64({ spends: { txid: SPEND_TXID, vout: 0 }, conditionWitness: [PREIMAGE] }),
      },
    })
    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toEqual(PREIMAGE)
  })

  it('reads the preimage off a claim whose wallet left a witnessScript on the taproot input', async () => {
    const spendTx = buildSpendTxB64({ conditionWitness: [PREIMAGE], strayWitnessScript: new Uint8Array(68).fill(0xac) })
    const ctx = indexerCtx({ spentBy: SPEND_TXID, virtualTxs: { [SPEND_TXID]: spendTx } })
    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toEqual(PREIMAGE)
  })

  it('finds the right input by outpoint, not by assuming index 0', async () => {
    const spendTx = buildSpendTxB64({ matchingInputIndex: 2, conditionWitness: [PREIMAGE] })
    const ctx = indexerCtx({ spentBy: SPEND_TXID, virtualTxs: { [SPEND_TXID]: spendTx } })
    const found = await findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)
    expect(found).toEqual(PREIMAGE)
  })

  it('falls back to the finalized witness stack when there is no ConditionWitness field', async () => {
    // A signature-shaped decoy plus the real preimage, out of order — the
    // reader must not assume a fixed stack position, only verify by hash.
    const decoySignature = new Uint8Array(64).fill(0x42)
    const spendTx = buildSpendTxB64({ finalScriptWitness: [decoySignature, PREIMAGE] })
    const ctx = indexerCtx({ spentBy: SPEND_TXID, virtualTxs: { [SPEND_TXID]: spendTx } })
    const found = await findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)
    expect(found).toEqual(PREIMAGE)
  })

  it('never returns a candidate that does not hash to the expected payment hash', async () => {
    // The spend is real and the field is populated, but with something that
    // is NOT our preimage — must not be trusted just because it was found in
    // the right place.
    const spendTx = buildSpendTxB64({ conditionWitness: [WRONG_PREIMAGE] })
    const ctx = indexerCtx({ spentBy: SPEND_TXID, virtualTxs: { [SPEND_TXID]: spendTx } })
    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toBeNull()
  })

  it('returns null when the spending tx is reported but the indexer cannot produce it', async () => {
    const ctx = indexerCtx({ spentBy: SPEND_TXID, virtualTxs: {} })
    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toBeNull()
  })

  it('checks every outpoint given in one batch, mirroring findLockups checking every output', async () => {
    const other = { txid: 'd'.repeat(64), vout: 1 }
    const spendTxForOther = buildSpendTxB64({ spends: other, conditionWitness: [PREIMAGE] })
    const getVtxos = vi.fn(async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({
      vtxos: outpoints.map((o) =>
        o.txid === other.txid
          ? { txid: o.txid, vout: o.vout, value: 1_000, status: {}, spentBy: SPEND_TXID }
          : { txid: o.txid, vout: o.vout, value: 50_000, status: {}, spentBy: '' },
      ),
    }))
    const ctx = indexerCtx({ getVtxos, virtualTxs: { [SPEND_TXID]: spendTxForOther } })
    const found = await findClaimPreimage(ctx, [OUTPOINT, other], PAYMENT_HASH)
    expect(found).toEqual(PREIMAGE)
    expect(getVtxos).toHaveBeenCalledWith({ outpoints: [OUTPOINT, other], pageIndex: 0, pageSize: 500 })
  })

  it('finds a claim the indexer did not fit on its first page', async () => {
    // Padding a script past `arkd`'s 100-row page ceiling pushes the claimed
    // outpoint onto a later page, leaving `P` unlearnable for a claim that landed.
    const padding = Array.from({ length: 249 }, (_, vout) => ({ txid: 'e'.repeat(64), vout }))
    const claimed = { txid: 'd'.repeat(64), vout: 9 }
    const rows = [...padding, claimed].map((o) => ({
      txid: o.txid,
      vout: o.vout,
      value: 330,
      status: {},
      spentBy: o.txid === claimed.txid ? SPEND_TXID : '',
    }))
    const getVtxos = vi.fn(async ({ pageIndex }: { pageIndex: number }) => {
      const num = Math.max(pageIndex, 1)
      const total = Math.ceil(rows.length / 100)
      return {
        vtxos: rows.slice((num - 1) * 100, num * 100),
        page: { current: num, next: num < total ? num + 1 : total, total },
      }
    })
    const ctx = indexerCtx({
      getVtxos,
      virtualTxs: { [SPEND_TXID]: buildSpendTxB64({ spends: claimed, conditionWitness: [PREIMAGE] }) },
    })
    await expect(findClaimPreimage(ctx, [...padding, claimed], PAYMENT_HASH)).resolves.toEqual(PREIMAGE)
    expect(getVtxos).toHaveBeenCalledTimes(3)
  })

  it('reads every chunk of spending transactions, not just the first', async () => {
    // A padded script puts one claim among many spends, and here it is a late one.
    const CLAIMED = 140
    const spent = Array.from({ length: 150 }, (_, vout) => ({ txid: 'a'.repeat(64), vout }))
    const spentBy = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(64, '0'))
    const spendTx = buildSpendTxB64({ spends: spent[CLAIMED], conditionWitness: [PREIMAGE] })
    const getVtxos = vi.fn(async () => ({
      vtxos: spent.map((o, i) => ({ txid: o.txid, vout: o.vout, value: 330, status: {}, spentBy: spentBy[i] })),
    }))
    // Answers at most 100 and says nothing about the rest — losing a claim silently.
    const getVirtualTxs = vi.fn(async (txids: string[]) => ({
      txs: txids
        .slice(0, 100)
        .filter((id) => id === spentBy[CLAIMED])
        .map(() => spendTx),
    }))
    const ctx = {
      wallet: { indexerProvider: { getVtxos, getVirtualTxs } } as unknown as ArkadeContext['wallet'],
    } as ArkadeContext

    await expect(findClaimPreimage(ctx, spent, PAYMENT_HASH)).resolves.toEqual(PREIMAGE)
    expect(getVirtualTxs.mock.calls.length).toBeGreaterThan(1)
    expect(Math.max(...getVirtualTxs.mock.calls.map(([txids]) => txids.length))).toBeLessThanOrEqual(100)
  })

  it('follows the page metadata when a spending-transaction read is itself paged', async () => {
    const spendTx = buildSpendTxB64({ conditionWitness: [PREIMAGE] })
    const decoy = buildSpendTxB64({ spends: { txid: 'c'.repeat(64), vout: 7 }, conditionWitness: [WRONG_PREIMAGE] })
    const getVtxos = vi.fn(async () => ({
      vtxos: [
        { txid: OUTPOINT.txid, vout: OUTPOINT.vout, value: 50_000, status: {}, spentBy: SPEND_TXID, settledBy: '' },
      ],
    }))
    const getVirtualTxs = vi.fn(async (_txids: string[], opts?: { pageIndex?: number }) =>
      (opts?.pageIndex ?? 0) === 0
        ? { txs: [decoy], page: { current: 1, next: 2, total: 2 } }
        : { txs: [spendTx], page: { current: 2, next: 2, total: 2 } },
    )
    const ctx = {
      wallet: { indexerProvider: { getVtxos, getVirtualTxs } } as unknown as ArkadeContext['wallet'],
    } as ArkadeContext

    await expect(findClaimPreimage(ctx, [OUTPOINT], PAYMENT_HASH)).resolves.toEqual(PREIMAGE)
    expect(getVirtualTxs).toHaveBeenCalledTimes(2)
  })
})

describe('findLockupOutpoints', () => {
  const SPENT = { txid: 'a'.repeat(64), vout: 0, value: 50_000, spent: true, unrolled: false }
  const UNSPENT = { txid: 'b'.repeat(64), vout: 3, value: 1_000, spent: false, unrolled: false }

  const ctxReturning = (vtxos: unknown[]): ArkadeContext =>
    ({
      wallet: { indexerProvider: { getVtxos: vi.fn(async () => ({ vtxos })) } } as unknown as ArkadeContext['wallet'],
    }) as ArkadeContext

  it('reports SPENT outpoints too — the whole reason it exists next to findLockups', async () => {
    // findLockups passes spendableOnly and so goes empty the moment a claim
    // lands; this must still hand back the outpoint findClaimPreimage needs in
    // order to look up what did the claiming.
    const ctx = ctxReturning([
      { txid: SPENT.txid, vout: SPENT.vout, value: SPENT.value, isSpent: true, spentBy: 'c'.repeat(64) },
      { txid: UNSPENT.txid, vout: UNSPENT.vout, value: UNSPENT.value, isSpent: false, spentBy: '' },
    ])
    await expect(findLockupOutpoints(ctx, 'aa'.repeat(17))).resolves.toEqual([SPENT, UNSPENT])
  })

  it('carries the VALUE and the spend fact, not just the outpoint', async () => {
    // The Lightning receive leg funds its own lockup and decides whether to
    // fund by comparing this value against the row's payout — an outpoint
    // alone cannot tell its own funding from a stray dust payment to a public
    // address. `spent` is `isVtxoSpent`, so `isSpent: true` with an empty
    // `spentBy` (which the wire contract permits) still reads as spent.
    const ctx = ctxReturning([
      { txid: SPENT.txid, vout: 0, value: 4_900, isSpent: true, spentBy: '', settledBy: '' },
      { txid: UNSPENT.txid, vout: 1, value: 10, isSpent: false, spentBy: '', settledBy: '' },
    ])
    await expect(findLockupOutpoints(ctx, 'aa'.repeat(17))).resolves.toEqual([
      { txid: SPENT.txid, vout: 0, value: 4_900, spent: true, unrolled: false },
      { txid: UNSPENT.txid, vout: 1, value: 10, spent: false, unrolled: false },
    ])
  })

  it('carries isUnrolled, the fact that decides whether a claim is readable offchain at all', async () => {
    // Separate from `spent`: an unrolled output is spent on BITCOIN, where
    // findClaimPreimage's read of virtual transactions cannot follow it.
    const ctx = ctxReturning([
      { txid: SPENT.txid, vout: 0, value: 4_900, isSpent: false, spentBy: '', isUnrolled: true },
    ])
    await expect(findLockupOutpoints(ctx, 'aa'.repeat(17))).resolves.toEqual([
      { txid: SPENT.txid, vout: 0, value: 4_900, spent: false, unrolled: true },
    ])
  })

  it('asks the indexer without the spendable filter', async () => {
    const getVtxos = vi.fn(async () => ({ vtxos: [] }))
    const ctx = { wallet: { indexerProvider: { getVtxos } } as unknown as ArkadeContext['wallet'] } as ArkadeContext
    await findLockupOutpoints(ctx, 'bb'.repeat(17))
    // spendableOnly absent, not merely false: passing it at all would reinstate
    // exactly the filtering this function exists to avoid.
    expect(getVtxos).toHaveBeenCalledWith({ scripts: ['bb'.repeat(17)], pageIndex: 0, pageSize: 500 })
  })

  it('walks every page — a truncated first page would undercount the lockup', async () => {
    // Same reasoning findLockups documents, and now load-bearing here too: the
    // funding decision compares VALUES, so an outpoint stranded on page two is
    // an outpoint this leg would fund a second time.
    const getVtxos = vi.fn(async ({ pageIndex }: { pageIndex: number }) =>
      pageIndex === 0
        ? {
            vtxos: [{ txid: SPENT.txid, vout: 0, value: 4_900, isSpent: true, spentBy: 'c'.repeat(64) }],
            page: { current: 1, next: 2, total: 2 },
          }
        : {
            vtxos: [{ txid: UNSPENT.txid, vout: 1, value: 4_900, isSpent: false, spentBy: '' }],
            page: { current: 2, next: 2, total: 2 },
          },
    )
    const ctx = { wallet: { indexerProvider: { getVtxos } } as unknown as ArkadeContext['wallet'] } as ArkadeContext
    await expect(findLockupOutpoints(ctx, 'dd'.repeat(17))).resolves.toEqual([
      { txid: SPENT.txid, vout: 0, value: 4_900, spent: true, unrolled: false },
      { txid: UNSPENT.txid, vout: 1, value: 4_900, spent: false, unrolled: false },
    ])
    expect(getVtxos).toHaveBeenCalledTimes(2)
  })

  it('returns an empty list for a script the indexer knows nothing about', async () => {
    await expect(findLockupOutpoints(ctxReturning([]), 'cc'.repeat(17))).resolves.toEqual([])
  })
})

describe('lockupProvablySpent', () => {
  // The module mock at the top of this file spreads `...actual`, so the
  // `isVtxoSpent` these exercise is the REAL SDK predicate, not a stub.
  // That is the point: this is the SDK boundary, and the whole safety argument
  // for writing a permanent `refund_outcome: 'external'` rests on what that
  // predicate does with the fixtures below.
  const SCRIPT = 'ab'.repeat(17)

  const ctxReturning = (vtxos: unknown[]): ArkadeContext =>
    ({
      wallet: { indexerProvider: { getVtxos: vi.fn(async () => ({ vtxos })) } } as unknown as ArkadeContext['wallet'],
    }) as ArkadeContext

  /** An indexer row in the shape `getVtxos` returns, with every spend fact stated explicitly. */
  const vtxo = (facts: { isSwept?: boolean; isSpent?: boolean; spentBy?: string; settledBy?: string }) => ({
    txid: 'a'.repeat(64),
    vout: 0,
    value: 50_000,
    isSwept: facts.isSwept ?? false,
    isSpent: facts.isSpent ?? false,
    spentBy: facts.spentBy ?? '',
    settledBy: facts.settledBy ?? '',
  })

  it('is FALSE for a swept-but-unspent lockup: a batch sweep is not a refund', async () => {
    // The case this function exists to get right. The server sweeping the batch
    // this lockup sat in empties the spendable view exactly like a real spend
    // does, but nobody took the money — so answering true here would report a
    // refund the client never received, permanently, via a `refund_outcome`
    // write that `findRefundable` then filters out forever.
    //
    // Holds because the SDK keeps the two facts separate: `isVtxoSpent` is
    // `isSpent || spentBy || settledBy` and never consults `isSwept`, which is
    // ORed in explicitly (and only) by `canSpendOffchain`/`canRecoverOnchain`.
    const ctx = ctxReturning([vtxo({ isSwept: true, isSpent: false, spentBy: '', settledBy: '' })])
    await expect(lockupProvablySpent(ctx, SCRIPT)).resolves.toBe(false)
  })

  it('is FALSE when only SOME of the outputs at the script are spent', async () => {
    // A lockup can be more than one output. Part of the money still being
    // spendable means no external party has refunded this row, so `every`
    // rather than `some` is what makes the answer honest.
    const ctx = ctxReturning([
      { ...vtxo({ isSpent: true, spentBy: 'c'.repeat(64) }), vout: 0 },
      { ...vtxo({ isSpent: false }), vout: 1 },
    ])
    await expect(lockupProvablySpent(ctx, SCRIPT)).resolves.toBe(false)
  })

  it('is FALSE for a script the indexer knows nothing about: lag is not proof', async () => {
    // The defect this whole fix is about. An empty read means the indexer has
    // not caught up, NOT that the outputs were spent — `every` on an empty
    // array is vacuously true, so the `all.length > 0` guard is the only thing
    // standing between indexer lag and a permanent wrong outcome.
    await expect(lockupProvablySpent(ctxReturning([]), SCRIPT)).resolves.toBe(false)
  })

  it('is TRUE for isSpent with an empty spentBy, which a bare spentBy check would miss', async () => {
    // The wire contract permits this shape (the SDK documents settlement inputs
    // needing no forfeit as written exactly this way). Reading `spentBy` alone
    // would call a genuinely spent lockup unspent and leave the row retrying a
    // refund forever against money that is already gone.
    const ctx = ctxReturning([vtxo({ isSpent: true, spentBy: '' })])
    await expect(lockupProvablySpent(ctx, SCRIPT)).resolves.toBe(true)
  })

  it('asks the indexer without the spendable filter', async () => {
    // None of the cases above can catch this on their own: the fakes ignore
    // their argument, so a `spendableOnly: true` slipped in here would leave
    // them all green while making the function answer the very question
    // ("what can still be spent") it exists to stop trusting.
    const getVtxos = vi.fn(async () => ({ vtxos: [] }))
    const ctx = { wallet: { indexerProvider: { getVtxos } } as unknown as ArkadeContext['wallet'] } as ArkadeContext
    await lockupProvablySpent(ctx, SCRIPT)
    expect(getVtxos).toHaveBeenCalledWith({ scripts: [SCRIPT], pageIndex: 0, pageSize: 500 })
  })

  // The two answers the boolean folds into `false`; only one is worth waiting on.
  describe('lockupSpendEvidence', () => {
    it('separates a script with no known output from one whose output is unspent', async () => {
      await expect(lockupSpendEvidence(ctxReturning([]), SCRIPT)).resolves.toBe('unknown')
      await expect(lockupSpendEvidence(ctxReturning([vtxo({ isSpent: false })]), SCRIPT)).resolves.toBe('unspent')
    })

    it('calls a swept-but-unspent lockup unspent, never spent', async () => {
      const ctx = ctxReturning([vtxo({ isSwept: true })])
      await expect(lockupSpendEvidence(ctx, SCRIPT)).resolves.toBe('unspent')
    })

    it('is spent only when every known output is terminally spent', async () => {
      await expect(lockupSpendEvidence(ctxReturning([vtxo({ isSpent: true })]), SCRIPT)).resolves.toBe('spent')
      const partial = ctxReturning([
        { ...vtxo({ isSpent: true, spentBy: 'c'.repeat(64) }), vout: 0 },
        { ...vtxo({ isSpent: false }), vout: 1 },
      ])
      await expect(lockupSpendEvidence(partial, SCRIPT)).resolves.toBe('unspent')
    })
  })
})
