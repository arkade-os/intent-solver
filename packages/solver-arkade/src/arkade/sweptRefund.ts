/**
 * Refunding a SWEPT send-leg lockup, through a batch.
 *
 * `refundSwapScript` is OFFCHAIN and arkd refuses a swept input offchain, so
 * the same `nonInteractiveRefund` leaf is spent as a BATCH INTENT. Three traps
 * shape the baseline layout, each confirmed where it is enforced:
 *
 *  - vin k is refunded by OUTPUT k: the proof puts a BIP-322 `toSpend` copy at
 *    input 0 and the coins from input 1 (ts-sdk `craftToSignTx`), the emulator
 *    runs each covenant at the PROOF's input index (`emulator/.../intent.go`),
 *    and the covenant inspects `output[PUSHCURRENTINPUTINDEX]`.
 *  - The extension OP_RETURN goes at output 0: arkd takes it at any index with
 *    value 0 and skips it as a receiver (`arkd .../application/service.go`).
 *  - A swept input needs no forfeit (`domain.Vtxo.RequiresForfeit`), so the only
 *    forfeit signed is the fee coin's. That rules out
 *    `arkade.createArkadeBatchHandler`, which submits forfeits unconditionally
 *    (arkd rejects an empty pair) through the emulator, which drops any it did
 *    not sign itself.
 *
 * `UnifiedHTLC` differs: its covenant accepts a proof only at vin 1, paying
 * output 0, so each swept output takes its own intent and the extension goes last.
 *
 * A FEE COIN IS NEEDED because the covenant forces every refund output to be at
 * least its own input, so a lockup contributes nothing to the fee arkd prices.
 * Mainnet prices these at zero, where no coin is taken.
 */
import {
  ArkAddress,
  assertFinalCommitmentMatchesValidated,
  assertValidBatchExpiry,
  Batch,
  buildForfeitTx,
  CSVMultisigTapscript,
  EmulatorPacket,
  Estimator,
  Extension,
  getNetwork,
  Intent,
  resolveBatchExpiryPolicy,
  RestEmulatorProvider,
  toXOnly,
  Transaction,
  TxTree,
  validateBatchRecipients,
  validateConnectorsTxGraph,
  validateVtxoTxGraph,
  VtxoScript,
  withPrevTxs,
  type ArkProvider,
  type ExtendedVirtualCoin,
  type Identity,
  type NetworkName,
  type Recipient,
  type SignerSession,
  type TapLeafScript,
} from '@arkade-os/sdk'
import { Address, OutScript, SigHash } from '@scure/btc-signer'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64, hex } from '@scure/base'
import type { CovenantSwapScript } from './covenant.js'
import { operatorHolds } from './cosignerKey.js'
import { offchainInputFeeParams } from './vtxoLifecycle.js'
import { EMPTY_RAW_WITNESS, type ArkadeContext, type FundedOutput } from './wallet.js'
import { unclaimedSpendableVtxos } from './reservations.js'

export const SWEPT_REFUND_BATCH_TIMEOUT_MS = 4 * 60_000

// Swept coins too: a solver idle long enough to strand a lockup has had its float swept with it,
// and recovery stays blocked until the lockup is refunded.
const FEE_COIN_FILTER = { withRecoverable: true, genericallySpendableOnly: true } as const

interface FeePlan {
  coin?: ExtendedVirtualCoin
  change: bigint
  release: () => void
}

const priceIntent = (
  estimator: Estimator,
  swept: readonly FundedOutput[],
  refundPkScript: Uint8Array,
  changePkScript: Uint8Array,
  feeCoin?: { value: number; createdAt: Date; isSwept?: boolean },
): bigint => {
  const inputFee = (params: Parameters<Estimator['evalOffchainInput']>[0]): bigint =>
    BigInt(estimator.evalOffchainInput(params).satoshis)
  const outputFee = (amount: bigint, script: Uint8Array): bigint =>
    BigInt(estimator.evalOffchainOutput({ amount, script: hex.encode(script) }).satoshis)

  const base = swept.reduce((sum, output) => {
    if (/\bbirth\b/.test(estimator.config.offchainInput ?? '') && !output.createdAt) {
      throw new Error(`swept input ${output.txid}:${output.vout} has no creation time for fee pricing`)
    }
    return (
      sum +
      inputFee({
        amount: BigInt(output.value),
        type: 'recoverable',
        weight: 0,
        birth: output.createdAt,
        ...(output.expiresAt ? { expiry: new Date(output.expiresAt * 1000) } : {}),
      }) +
      outputFee(BigInt(output.value), refundPkScript)
    )
  }, 0n)
  if (!feeCoin) return base
  const fixed = base + inputFee(offchainInputFeeParams(feeCoin))
  const gross = BigInt(feeCoin.value)
  let fee = fixed + outputFee(gross, changePkScript)
  const seen = new Set<bigint>()
  let highest = fee
  for (let i = 0; i < 64 && fee >= 0n && fee < gross; i++) {
    const next = fixed + outputFee(gross - fee, changePkScript)
    if (next === fee) return fee
    if (next > highest) highest = next
    if (seen.has(next)) {
      if (highest < gross && fixed + outputFee(gross - highest, changePkScript) <= highest) return highest
      break
    }
    seen.add(fee)
    fee = next
  }
  if (fee >= gross) return fee
  throw new Error('swept refund intent fee did not converge')
}

const planFee = async (
  ctx: ArkadeContext,
  estimator: Estimator,
  swept: readonly FundedOutput[],
  refundPkScript: Uint8Array,
  changePkScript: Uint8Array,
): Promise<FeePlan> => {
  if (priceIntent(estimator, swept, refundPkScript, changePkScript) === 0n) return { change: 0n, release: () => {} }

  const candidates = await unclaimedSpendableVtxos(ctx, FEE_COIN_FILTER)
  // Read and pinned with no await between: a funding runs beside this pass.
  const reserved = ctx.reservations.reserved()
  const free = candidates
    .filter((coin) => !reserved.has(`${coin.txid}:${coin.vout}`) && (coin.assets ?? []).length === 0)
    .sort((a, b) => a.value - b.value)
  for (const coin of free) {
    const change = BigInt(coin.value) - priceIntent(estimator, swept, refundPkScript, changePkScript, coin)
    if (change >= ctx.dustSats) return { coin, change, release: ctx.reservations.reserve([coin]) }
  }
  throw new Error(
    `no sats-only float coin can pay the intent fee for a swept refund of ${swept.length} output(s): ` +
      `one is needed worth the fee plus ${ctx.dustSats} sats of change`,
  )
}

const intentCoinsFor = (
  script: CovenantSwapScript,
  swept: readonly FundedOutput[],
  feeCoin?: ExtendedVirtualCoin,
): ExtendedVirtualCoin[] => {
  const leaf: TapLeafScript = script.refund()
  const tapTree = script.encode()
  const lockups = swept.map(
    (output) =>
      ({
        txid: output.txid,
        vout: output.vout,
        value: output.value,
        tapTree,
        forfeitTapLeafScript: leaf,
        intentTapLeafScript: leaf,
        operatorKeyTweaks: script.arkadeTweaks('nonInteractiveRefund'),
      }) as unknown as ExtendedVirtualCoin,
  )
  return feeCoin ? [...lockups, feeCoin] : lockups
}

// arkd's `RequiresForfeit` is `!Swept` for a float coin. Not the SDK's `canRecoverOnchain`: that also
// counts an expired coin not yet swept, which arkd still wants a forfeit for.
const isSweptCoin = (coin: ExtendedVirtualCoin): boolean => coin.isSwept === true

const forfeitInput = (coin: ExtendedVirtualCoin) => ({
  txid: coin.txid,
  index: coin.vout,
  witnessUtxo: { amount: BigInt(coin.value), script: VtxoScript.decode(coin.tapTree).pkScript },
  sighashType: SigHash.DEFAULT,
  tapLeafScript: [coin.forfeitTapLeafScript],
})

const connectorInput = (connectorTree: TxTree | undefined, forWhat: string) => {
  const leaf = connectorTree?.leaves()[0]
  const output = leaf?.getOutput(0)
  if (!leaf || !output?.amount || !output.script) throw new Error(`no connector received for ${forWhat}`)
  return { txid: leaf.id, index: 0, witnessUtxo: { amount: output.amount, script: output.script } }
}

export const sweptRefundBatchHandler = (deps: {
  intentId: string
  arkProvider: ArkProvider
  identity: Identity
  session: SignerSession
  network: ReturnType<typeof getNetwork>
  recipients: readonly Recipient[]
  feeCoin?: ExtendedVirtualCoin
  onValidatedCommitment?: (evidence: { commitmentTxid: string; vtxoTree: TxTree }) => Promise<void>
}): Batch.Handler => {
  const { arkProvider, identity, session, network, feeCoin } = deps
  let batchId: string
  let sweepTapTreeRoot: Uint8Array
  let validatedCommitmentTxid: string | undefined

  return {
    onBatchStarted: async (event) => {
      const ours = hex.encode(sha256(new TextEncoder().encode(deps.intentId)))
      if (!event.intentIdHashes.includes(ours)) return { skip: true }
      const info = await arkProvider.getInfo()
      const timelock = assertValidBatchExpiry(
        event.batchExpiry,
        resolveBatchExpiryPolicy(network, { advertisedVtxoTreeExpiry: info.vtxoTreeExpiry }),
      )
      await arkProvider.confirmRegistration(deps.intentId)
      batchId = event.id
      sweepTapTreeRoot = tapLeafHash(
        CSVMultisigTapscript.encode({
          timelock,
          pubkeys: [toXOnly(hex.decode(info.forfeitPubkey), 'forfeit key')],
        }).script,
      )
      return { skip: false }
    },

    onTreeSigningStarted: async (event, vtxoTree) => {
      const ours = hex.encode(toXOnly(await session.getPublicKey(), 'signer key'))
      const cosigners = event.cosignersPublicKeys.map((key) => hex.encode(toXOnly(hex.decode(key), 'cosigner key')))
      if (!cosigners.includes(ours)) return { skip: true }
      const commitmentTx = Transaction.fromPSBT(base64.decode(event.unsignedCommitmentTx))
      validateVtxoTxGraph(vtxoTree, commitmentTx, sweepTapTreeRoot)
      validateBatchRecipients(commitmentTx, vtxoTree.leaves(), [...deps.recipients], network)
      const shared = commitmentTx.getOutput(0)
      if (!shared?.amount) throw new Error('commitment tx has no shared output')
      validatedCommitmentTxid = commitmentTx.id
      await session.init(vtxoTree, sweepTapTreeRoot, shared.amount)
      await deps.onValidatedCommitment?.({ commitmentTxid: commitmentTx.id, vtxoTree })
      await arkProvider.submitTreeNonces(batchId, hex.encode(await session.getPublicKey()), await session.getNonces())
      return { skip: false }
    },

    onTreeNonces: async (event) => {
      const { hasAllNonces } = await session.aggregatedNonces(event.txid, event.nonces)
      if (!hasAllNonces) return { fullySigned: false }
      const signatures = await session.sign()
      await arkProvider.submitTreeSignatures(batchId, hex.encode(await session.getPublicKey()), signatures)
      return { fullySigned: true }
    },

    onBatchFinalization: async (event, _vtxoTree, connectorTree) => {
      // Our outputs are checked only at tree signing: without it, a txid returned from here would
      // record a refund nobody showed paid the client, and a forfeit would sign blind.
      if (validatedCommitmentTxid === undefined) {
        throw new Error('swept refund reached finalization without signing the tree that pays it; refusing')
      }
      if (connectorTree) validateConnectorsTxGraph(event.commitmentTx, connectorTree)
      const commitmentTx = Transaction.fromPSBT(base64.decode(event.commitmentTx))
      assertFinalCommitmentMatchesValidated(commitmentTx, validatedCommitmentTxid, 'swept refund finalization')
      // arkd rejects `submitSignedForfeitTxs` with both arguments empty, and asks none for a swept coin.
      if (!feeCoin || isSweptCoin(feeCoin)) return
      const info = await arkProvider.getInfo()
      const forfeit = await identity.sign(
        buildForfeitTx(
          [forfeitInput(feeCoin), connectorInput(connectorTree, `fee coin ${feeCoin.txid}:${feeCoin.vout}`)],
          OutScript.encode(Address(network).decode(info.forfeitAddress)),
        ),
        [0],
      )
      await arkProvider.submitSignedForfeitTxs([base64.encode(forfeit.toPSBT())])
    },
  }
}

const recipientFor = (ctx: ArkadeContext, pkScript: Uint8Array, amount: bigint): Recipient => ({
  address: new ArkAddress(ctx.wallet.arkServerPublicKey, pkScript.subarray(2), ctx.hrp).encode(),
  amount: Number(amount),
})

export const refundSweptSwapScript = async (
  ctx: ArkadeContext,
  emulatorUrl: string,
  script: CovenantSwapScript,
  swept: readonly FundedOutput[],
  refundPkScript: Uint8Array,
): Promise<string> => {
  if (swept.length === 0) throw new Error('nothing to refund: no swept outputs')
  if (hex.encode(script.senderPkScript) !== hex.encode(refundPkScript)) {
    throw new Error(`refund destination ${hex.encode(refundPkScript)} is not the one this covenant pays out to`)
  }
  // REFUSED, not carried: an asset packet declares a per-output split this
  // covenant pins one input at a time, and nothing here verifies they agree.
  const withAssets = swept.filter((output) => (output.assets ?? []).length > 0)
  if (withAssets.length > 0) {
    throw new Error(
      `refusing to batch-refund ${withAssets.length} swept output(s) carrying Arkade assets ` +
        `(${withAssets.map((o) => `${o.txid}:${o.vout}`).join(', ')}): the asset packet is unverified on this path`,
    )
  }

  const info = await ctx.wallet.arkProvider.getInfo()
  const estimator = new Estimator(info.fees.intentFee)
  const walletPkScript = ArkAddress.decode(await ctx.wallet.getAddress()).pkScript
  const releases: (() => void)[] = []

  const refundIntent = async (group: readonly FundedOutput[]): Promise<string> => {
    const { coin: feeCoin, change, release } = await planFee(ctx, estimator, group, refundPkScript, walletPkScript)
    // Held until every intent is done: the indexer may still list a spent fee coin.
    releases.push(release)
    const coins = await withPrevTxs(intentCoinsFor(script, group, feeCoin), ctx.wallet.indexerProvider)
    const changePkScript = change > 0n ? walletPkScript : undefined
    const payouts = [
      ...group.map((output) => ({ script: refundPkScript, amount: BigInt(output.value) })),
      ...(changePkScript ? [{ script: changePkScript, amount: change }] : []),
    ]
    const session = ctx.identity.signerSession()
    const cosigner = hex.encode(await session.getPublicKey())
    const message: Intent.RegisterMessage = {
      type: 'register',
      onchain_output_indexes: [],
      // No window, as the SDK's own settle sends. arkd evicts an intent left unconfirmed.
      valid_at: 0,
      expire_at: 0,
      cosigners_public_keys: [cosigner],
    }
    const extension = Extension.create([
      EmulatorPacket.create(
        group.map((_, index) => ({ vin: index + 1, script: script.refundArkadeScript, witness: EMPTY_RAW_WITNESS })),
      ),
    ]).txOut()
    const proof = Intent.create(message, coins, script.unifiedHtlc ? [...payouts, extension] : [extension, ...payouts])
    const signedProof = await ctx.identity.sign(proof)

    const covenantKey = script.emulatorKey
    // arkd introspects an Arkade proof itself once it holds the covenant's co-signer key.
    const introSignedProof =
      script.unifiedHtlc || (covenantKey && operatorHolds(hex.encode(covenantKey), info))
        ? base64.encode(signedProof.toPSBT())
        : await new RestEmulatorProvider(emulatorUrl).submitIntent({
            proof: base64.encode(signedProof.toPSBT()),
            message,
          })
    // `refundSwapScript`'s rule: a witness cannot change a txid, so any other
    // value is a forged or misrouted proof.
    const returned = Transaction.fromPSBT(base64.decode(introSignedProof))
    if (returned.id !== proof.id) {
      throw new Error(`emulator returned intent proof ${returned.id}, expected ${proof.id}`)
    }

    const intentId = await ctx.wallet.arkProvider.registerIntent({ proof: introSignedProof, message })
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), SWEPT_REFUND_BATCH_TIMEOUT_MS)
    try {
      return await Batch.join(
        // The fee coin's outpoint too: arkd tags each connector chunk with the input its forfeit serves.
        ctx.wallet.arkProvider.getEventStream(abort.signal, [
          cosigner,
          ...[...group, ...(feeCoin ? [feeCoin] : [])].map((coin) => `${coin.txid}:${coin.vout}`),
        ]),
        sweptRefundBatchHandler({
          intentId,
          arkProvider: ctx.wallet.arkProvider,
          identity: ctx.identity,
          session,
          network: getNetwork(info.network as NetworkName),
          recipients: payouts.map((payout) => recipientFor(ctx, payout.script, payout.amount)),
          ...(feeCoin ? { feeCoin } : {}),
        }),
        { abortController: abort },
      )
    } finally {
      clearTimeout(timer)
      abort.abort()
    }
  }

  const txids: string[] = []
  const failures: unknown[] = []
  try {
    // One bad output (anyone can add one to a lockup) must not hold back the rest.
    for (const group of script.unifiedHtlc ? swept.map((output) => [output]) : [swept]) {
      try {
        txids.push(await refundIntent(group))
      } catch (error) {
        failures.push(error)
      }
    }
  } finally {
    for (const release of releases) release()
  }
  if (failures.length > 0) throw failures[0]
  return txids.at(-1)!
}
