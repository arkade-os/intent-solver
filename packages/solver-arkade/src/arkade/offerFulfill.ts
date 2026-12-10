/**
 * Settle an offer: spend the maker's deposit through its fulfill leaf, paying
 * the maker what the covenant obliges, in one Arkade transaction.
 *
 * Swap Protocol V1 § 4. The covenant is what makes this trustless for the
 * maker: the fulfill leaf's second key is the emulator's, tweaked by a commitment
 * to `FulfillScript`, so the emulator's signature is only obtainable for a
 * transaction whose outputs satisfy that script. A wrong destination or a short
 * value is refused by the emulator — that is the security model working, not an
 * error to route around.
 *
 * **The spend itself is the SDK's `fillOffer`, not ours.** This module used to
 * assemble it — inputs, outputs, prevout proofs, the asset packet, the emulator
 * packet, signing, submission — against the same covenant the SDK targets. Two
 * implementations of one covenant is a standing risk that only shows up as a
 * transaction arkd will not accept, so the assembly is now upstream's.
 *
 * What stays here is what upstream deliberately refuses to do:
 *
 * - **Coin selection.** `fillOffer` requires `fund` explicitly, on the grounds
 *   that only the caller knows which coins are reserved. That is exactly this
 *   solver's problem — `getSpendableVtxos` is gated so `offerInventory` can keep
 *   the escrowed and locked buckets out of the float a fill was admitted against.
 * - **The § 5.1 abort.** Re-checked here rather than trusted from the caller,
 *   because this is the function that spends.
 */
import {
  ArkAddress,
  ArkError,
  MultisigTapscript,
  RestEmulatorProvider,
  Transaction,
  VtxoScript,
  scriptFromTapLeafScript,
  selectVirtualCoins,
  selectCoinsWithAsset,
  type ExtendedVirtualCoin,
} from '@arkade-os/sdk'
import { buildOfferFillPlan, type BuildOfferFillPlanOpts } from '@arkade-os/swap'
import {
  ASSET_CARRIER_SATS,
  ASSET_SWAP_DIRECTED_NONCE_V2,
  bindingFromOffer,
  fillOffer,
  NoSpendableDepositError,
  type FillFunding,
  type Offer,
} from '@arkade-os/swap/protocol'
import { base64, hex } from '@scure/base'
import { type ArkadeContext } from './wallet.js'
import { outpointKey } from './lockupFunding.js'
import { offerIsConsistent } from './offerConsistency.js'
import { depositSpentBy, type DepositSpendProbe } from './depositSpend.js'
import { operatorHolds } from './cosignerKey.js'
import type { DirectFillAttempt, DirectFillParent } from './directFillAttempts.js'
import {
  assertDirectFillResponse,
  deadlined,
  directFillFinalized,
  finalizeDirectFill,
  validateDirectFillGraph,
  type DirectFillGraph,
  type DirectFillOutpoint,
} from './directFillGraph.js'

/**
 * How long a journalled graph's dispatch may run before its outcome is UNKNOWN. Deliberately far
 * above any healthy submit: a slow arkd must not be abandoned, while a hang would otherwise hold
 * this invocation — and so the row the sweep skips while it is active — until the process restarts.
 */
export const DIRECT_FILL_SEND_TIMEOUT_MS = 120_000
/** The indexer read that settles an already-landed fill. Bounded so a stalled body cannot keep the
 * txid from its caller; the sweep proves finality again anyway. */
export const DIRECT_FILL_PROBE_TIMEOUT_MS = 30_000

/** The dust carrier output[0] takes when the maker is paid in an ASSET, not sats.
 * Re-exported from the SDK rather than restated: it is a covenant constant, and a
 * second copy here diverges silently the day upstream changes it. */
export { ASSET_CARRIER_SATS }

/**
 * A fill refusal that provably submitted nothing, so a caller holding the row in
 * `filling` may walk it back. Raised only ABOVE `fillOffer` — the call that
 * builds AND submits — at the taker check, the two coin-selection refusals below, the journal
 * write and at each settle adapter's deposit-liveness guard. The other guards stay plain on
 * purpose: they mean the row disagrees with the chain, which needs a human.
 * @see FundNotSubmittedError, the same boundary on receive.
 */
export class OfferNotSubmittedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'OfferNotSubmittedError'
  }
}

/** A fill that provably reached no chain from BELOW the latch — arkd refusing it, or the SDK
 * refusing to build it. `depositSpent` is the stronger claim on top: arkd NAMED the deposit as
 * already spent. NOT a subclass of {@link OfferNotSubmittedError}, whose walk-back no-ops here,
 * so the callers' existing arms would catch it and stick the row. */
export class OfferSubmitRejectedError extends Error {
  /** Named by a probe, never by arkd's refusal. The row's owner rules out our own
   * fill before ending the row on it. @see depositSpentBy */
  readonly spentBy?: string
  constructor(
    message: string,
    readonly spentOutpoints: readonly string[],
    readonly depositSpent: boolean,
    options?: { cause?: unknown; spentBy?: string },
  ) {
    super(message, options)
    this.name = 'OfferSubmitRejectedError'
    this.spentBy = options?.spentBy
  }
}

/** Names no culprit (another taker, the maker's `cancel`, our other watcher): the RFQ
 * path publishes it to the client verbatim. */
export const DEPOSIT_SPENT_REASON = 'the deposit was already spent by another transaction; this fill sent nothing'

const SUBMIT_FAILURE_PREFIX = 'Failed to submit tx to emulator: '

/** arkd flattens metadata through `fmt.Sprintf("%v", …)`, so `vtxo_outpoints` arrives as a
 * Go slice, `[txid:0 txid:1]`, unquoted. A JSON array parses too. */
const outpointsIn = (metadata: Record<string, unknown> | undefined): string[] => {
  const many = metadata?.vtxo_outpoints
  const listed = Array.isArray(many)
    ? many.map((entry) => String(entry))
    : typeof many === 'string'
      ? many.replace(/^\[|\]$/g, '').split(/[\s,]+/)
      : []
  const cleaned = listed.map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== '')
  if (cleaned.length > 0) return cleaned
  const one = metadata?.vtxo_outpoint
  return typeof one === 'string' && one.trim() !== '' ? [one.trim().toLowerCase()] : []
}

/** Null for anything but a parsed `VTXO_ALREADY_SPENT` entry: it is read off the structured
 * detail, never the prose, which is a format string in arkd. */
const spentOutpointsIn = (error: unknown): string[] | null => {
  if (error instanceof ArkError) return spentIn([error])
  if (!(error instanceof Error) || !error.message.startsWith(SUBMIT_FAILURE_PREFIX)) return null
  let body: unknown
  try {
    body = JSON.parse(error.message.slice(SUBMIT_FAILURE_PREFIX.length))
  } catch {
    return null
  }
  const details = (body as { details?: unknown } | null)?.details
  return Array.isArray(details) ? spentIn(details) : null
}

const spentIn = (details: readonly unknown[]): string[] | null => {
  for (const detail of details) {
    const entry = detail as { code?: unknown; name?: unknown; metadata?: Record<string, unknown> } | null
    // BOTH: arkd sets the two off one registry entry, and codes 4, 7, 8 and 9
    // carry this very metadata shape for entirely different facts.
    if (entry?.name !== 'VTXO_ALREADY_SPENT' || Number(entry?.code) !== 6) continue
    const outpoints = outpointsIn(entry?.metadata)
    if (outpoints.length > 0) return outpoints
  }
  return null
}

export interface FulfillOptions {
  minAssetOutputSats?: bigint
  /** Overrides the wallet's own indexer for the spend probe. @see depositSpentBy */
  probe?: DepositSpendProbe
  /**
   * Claimed immediately before the submission: `false` means another attempt
   * holds the row and nothing may be sent. A throw is left untyped — a failed
   * write cannot say whether the latch landed. @see OfferFillStore.markSubmitting
   */
  markSubmitting?: () => Promise<boolean>
  /** The row the direct-fill journal records this fill under. Absent journals it by the deposit. */
  parent?: DirectFillParent
}

/** Generic and live only: a recoverable coin needs a batch, and a contract coin a leaf of its own. */
const FILL_FUNDING_FILTER = { withRecoverable: false, genericallySpendableOnly: true } as const

export interface OfferDepositOutpoint {
  txid: string
  vout: number
  value: number
  /**
   * How much of the offer's asset this deposit holds, OBSERVED at the script.
   *
   * NOT read by the fill any more — `fillOffer` reads the deposit's assets off
   * chain itself, which is the better source. It stays because `offerSettle`
   * computes it to refuse a deposit holding less than the intent was priced
   * against, and that guard runs before this is ever called.
   */
  assetAmount?: bigint
}

/**
 * Fulfil one offer and return the settled Arkade txid.
 *
 * Both directions: an asset-wanting maker is paid through the asset packet with
 * a 330-sat carrier at output[0], and an asset DEPOSIT is routed to us the same
 * way. Exactly one leg names an asset (§ 2.1), and both being set is refused.
 */
export const fulfillOffer = async (
  ctx: ArkadeContext,
  emulatorUrl: string,
  offer: Offer,
  deposit: OfferDepositOutpoint,
  options?: FulfillOptions,
): Promise<string> => {
  const serverPubkey = ctx.wallet.arkServerPublicKey
  if (!offerIsConsistent(offer, serverPubkey)) {
    // § 5.1: a taker MUST abort on mismatch. Checked again here rather than
    // trusted from the caller, because this is the function that spends.
    throw new Error('offer inconsistency: the script does not encode the stated terms')
  }
  if (offer.wantAsset !== undefined && offer.offerAsset !== undefined) {
    throw new Error('an offer names an asset on exactly one leg, not both')
  }
  // A directed deposit's `fulfill` needs this wallet's signature. Under the latch the SDK
  // refuses a foreign taker with an untyped throw, which sticks the row for a fill never sent.
  if (offer.taker !== undefined) {
    const ours = hex.encode(await ctx.wallet.identity.xOnlyPublicKey())
    if (hex.encode(offer.taker) !== ours) {
      throw new OfferNotSubmittedError(
        `${deposit.txid}:${deposit.vout} was quoted for taker ${hex.encode(offer.taker)}, not this wallet's ${ours}; nothing was submitted`,
      )
    }
  }
  // Checked against `swapPkScript` HERE: `fillOffer` compares a binding with nothing.
  const binding = bindingFromOffer(offer, serverPubkey)
  // The SDK's own routing: a leaf naming arkd's key, tweaked, goes to arkd, past any emulator.
  const viaOperator =
    binding.version === ASSET_SWAP_DIRECTED_NONCE_V2 ||
    operatorHolds(
      hex.encode(binding.emulatorPublicKey),
      await ctx.wallet.arkProvider.getInfo().catch((error: unknown) => {
        throw new OfferNotSubmittedError(`arkd's signer keys could not be read; nothing was submitted`, {
          cause: error,
        })
      }),
    )

  // What the covenant obliges output[0] to carry, and the whole reason the
  // emulator will co-sign.
  const wantAmount = offer.wantAmount

  // Our own coins fund the maker payment; the deposit itself comes back to us.
  const wantedAssetId = offer.wantAsset?.toString()
  // GATED, as `fundLockup` reads it: `getVtxos` carries the escrowed and locked buckets
  // `offerInventory.ts` keeps out of the float this fill was admitted against.
  const spendable = (await ctx.wallet.getSpendableVtxos(FILL_FUNDING_FILTER)) as ExtendedVirtualCoin[]
  // The gate hides escrow but not the solver's own in-flight spends. Drop what a
  // funding or renewal has pinned, then reserve our pick below in the same turn, so
  // neither side takes the other's coins. @see arkade/reservations.ts
  const free = unreserved(ctx, spendable)

  // What output[0] must carry in SATS. An asset-wanting maker is paid through
  // the asset packet, so its BTC leg is only this server's own dust (§ 4.1).
  const changeFloor = options?.minAssetOutputSats
  const carrierSats = changeFloor ?? ctx.dustSats
  const makerSats = wantedAssetId === undefined ? wantAmount : carrierSats

  // Coins that carry the wanted ASSET when there is one, otherwise coins that
  // carry enough sats. Either way this is what funds the maker.
  let funding: ExtendedVirtualCoin[]
  try {
    if (wantedAssetId === undefined) {
      funding = selectVirtualCoins(free, Number(makerSats)).inputs ?? []
    } else {
      // Only the coins are taken from the helper. The surplus it gathered above
      // `wantAmount` is ours, and `fillOffer` routes it back by deriving the
      // taker's side from what the declared inputs carry — a subtraction here
      // would duplicate a job already discharged there.
      funding = selectCoinsWithAsset(free, wantedAssetId, wantAmount).selected
      if (changeFloor !== undefined) {
        const inputsSats = funding.reduce((total, coin) => total + BigInt(coin.value), BigInt(deposit.value))
        // The maker payout and solver change each carry assets and need the same sats minimum.
        const missingSats = makerSats + changeFloor - inputsSats
        if (missingSats > 0n) {
          const used = new Set(funding.map((coin) => outpointKey(coin.txid, coin.vout)))
          const rest = free.filter((coin) => !used.has(outpointKey(coin.txid, coin.vout)))
          funding = [...funding, ...selectVirtualCoins(rest, assertSafeAmount(missingSats)).inputs]
        }
      }
    }
  } catch (error) {
    const held = free.reduce((total, coin) => total + BigInt(coin.value), 0n)
    throw new OfferNotSubmittedError(
      `no spendable coins to pay the maker ${wantAmount} ${wantedAssetId ?? 'sats'} (holding ${held} sats): ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    )
  }
  if (funding.length === 0) throw new OfferNotSubmittedError(`no spendable coins to pay the maker ${wantAmount} sats`)

  const release = ctx.reservations.reserve(funding)
  const outpoint = outpointKey(deposit.txid, deposit.vout)
  let attempt: DirectFillAttempt | undefined
  let entered = false
  let accepted = false
  // The journal holds the exact graph before arkd sees it, so a lost reply stays recoverable.
  const journalled: Journalled = async (graph, send) => {
    if (attempt?.phase !== 'prepared') throw new Error(`direct fill of ${outpoint} has no prepared journal row`)
    const prepared = attempt
    validateDirectFillGraph(graph, [prepared.deposit, ...prepared.funding])
    const submitting: DirectFillAttempt = { ...prepared, phase: 'submitting', graph }
    const committed = await ctx.directFills.change(prepared, submitting).catch(async (error: unknown) => {
      // A throw cannot say whether the UPDATE landed; only these read-backs of the exact row can.
      // Already `submitting` means the write committed and only its read-back failed, so this may send.
      if (await landed(ctx, submitting)) return true
      if (!(await landed(ctx, prepared))) throw error
      // Still `prepared`: nothing was sent, and the parent is latched by now — so it needs the
      // walk-back that `submitting` has, not `selecting`'s, which would match no row.
      throw new OfferSubmitRejectedError(
        `the fill of ${outpoint} could not be journalled; nothing was submitted`,
        [],
        false,
        { cause: error },
      )
    })
    if (!committed) {
      throw new OfferSubmitRejectedError(
        `direct fill ${prepared.key} was closed before it was sent; nothing was submitted`,
        [],
        false,
      )
    }
    attempt = submitting
    entered = true
    const reply = await deadlined(DIRECT_FILL_SEND_TIMEOUT_MS, `the dispatch of the fill of ${outpoint}`, send())
    accepted = true
    return reply
  }
  const emulator = new RestEmulatorProvider(emulatorUrl)
  const submitTx = emulator.submitTx.bind(emulator)
  emulator.submitTx = (arkTx, checkpoints) =>
    journalled({ arkTx, checkpoints }, async () => {
      const response = await submitTx(arkTx, checkpoints)
      assertDirectFillResponse({ arkTx, checkpoints }, response)
      return response
    })
  try {
    attempt = await ctx.directFills
      .prepare({
        parent: options?.parent ?? { kind: 'standalone', id: outpoint },
        deposit: { txid: deposit.txid, vout: deposit.vout },
        funding: funding.map((coin) => ({
          txid: coin.txid,
          vout: coin.vout,
          value: coin.value,
          script: hex.encode(VtxoScript.decode(coin.tapTree).pkScript),
          assets: assetsOn(coin).map(({ assetId, amount }) => ({ assetId, amount: amount.toString() })),
        })),
        offerPkScript: hex.encode(offer.swapPkScript),
        proceedsScript: hex.encode(ArkAddress.decode(await ctx.wallet.getAddress()).pkScript),
      })
      .catch((error: unknown) => {
        throw new OfferNotSubmittedError(`the fill of ${outpoint} could not be journalled; nothing was submitted`, {
          cause: error,
        })
      })
    // The journal pins the funding from here, across a restart as well.
    release()
    // The last await here before `fillOffer`; its own awaits up to the submission are what the journal row covers.
    if (options?.markSubmitting && !(await options.markSubmitting())) {
      throw new OfferNotSubmittedError(
        `another attempt already holds the fill for ${deposit.txid}:${deposit.vout}; nothing was submitted`,
      )
    }
    const fill = {
      // Inputs 1..n, in this order. Every asset a coin carries is declared, not
      // just the two the swap is about: arkd refuses with ASSET_NOT_FOUND when an
      // input owns an asset the packet does not mention, and selection picks for
      // sats or for the wanted asset — whatever else rides along comes too.
      fund: funding.map((coin): FillFunding => ({
        txid: coin.txid,
        vout: coin.vout,
        value: coin.value,
        tapLeafScript: coin.forfeitTapLeafScript,
        tapTree: coin.tapTree,
        assets: assetsOn(coin),
      })),
      fundingOutpoint: { txid: deposit.txid, vout: deposit.vout },
      assetCarrierSats: carrierSats,
    }
    const txid = await (
      viaOperator
        ? fillViaOperator(ctx, binding, fill, journalled, attempt.funding)
        : fillOffer(ctx.wallet, ctx.operatorUrl, binding, {
            ...fill,
            emulator,
            // No `emulatorPubkey`: that override is 33-byte COMPRESSED and an offer
            // carries the x-only 32, which cannot be widened — the parity bit is not in
            // it. It only ever names the client's own key anyway; the covenant here is
            // rebuilt from the offer's, and a mismatch fails loudly against
            // `swapPkScript` rather than silently.
          })
    ).catch(async (error: unknown) => {
      // `resolveDeposit`, inside `fillOffer` nine lines above its only `send()`: nothing was
      // built, let alone sent. Absence is no proof, so ask the indexer; uncertainty leaves
      // `depositSpent` false and the caller walks the row back.
      if (error instanceof NoSpendableDepositError) {
        const spentBy = await depositSpentBy(options?.probe ?? ctx.wallet?.indexerProvider, deposit)
        throw new OfferSubmitRejectedError(
          spentBy === null
            ? `the deposit ${outpoint} was not spendable when the fill was built; nothing was submitted`
            : `the deposit ${outpoint} was spent by ${spentBy}; nothing was submitted`,
          spentBy === null ? [] : [outpoint],
          spentBy !== null,
          { cause: error, ...(spentBy === null ? {} : { spentBy }) },
        )
      }
      // Once arkd has answered the submit it holds the graph, so a later ArkError (finalize) refuses nothing.
      const spent = accepted ? null : spentOutpointsIn(error)
      // Rethrown as it was: unclassified keeps meaning "outcome unknown".
      if (spent === null) throw error
      const depositSpent = spent.includes(outpointKey(deposit.txid, deposit.vout).toLowerCase())
      // THE SHAPE THAT PROVES NOTHING: arkd lists every already-spent input, so
      // the deposit named BESIDE a coin of ours is also what a fill of ours that
      // landed looks like. @see spec/tla OfferFill_RejectedProof.cfg
      const oursToo = funding.some((coin) => spent.includes(outpointKey(coin.txid, coin.vout).toLowerCase()))
      if (depositSpent && oursToo) throw error
      // Any other shape sent nothing, whichever input it named; only a named deposit ends the row.
      const rejected = new OfferSubmitRejectedError(
        `arkd refused the fill: ${spent.join(', ')} already spent; nothing was submitted`,
        spent,
        depositSpent,
        { cause: error },
      )
      // The row may retry only once the journal agrees this graph can never land.
      if (entered && !(await closeRejected(ctx, attempt!).catch(() => false))) throw error
      throw rejected
    })
    await settleIfFinal(ctx, attempt.key, txid)
    return txid
  } catch (error) {
    // Left `prepared` if this fails too: the sweep abandons it once this invocation ends.
    if (attempt && !entered) await abandonUnsent(ctx, attempt.key).catch(() => {})
    throw error
  } finally {
    if (attempt) ctx.directFills.finishInvocation(attempt.key)
    else release()
  }
}

type Journalled = <T>(graph: DirectFillGraph, send: () => Promise<T>) => Promise<T>

/** `fillOffer`'s arkd submission, rebuilt so the journal records the signed graph before arkd sees it. */
const fillViaOperator = async (
  ctx: ArkadeContext,
  binding: ReturnType<typeof bindingFromOffer>,
  fill: BuildOfferFillPlanOpts,
  journalled: Journalled,
  owned: readonly DirectFillOutpoint[],
): Promise<string> => {
  const plan = await buildOfferFillPlan(ctx.wallet, ctx.operatorUrl, binding, fill)
  const unsigned = Transaction.fromPSBT(base64.decode(plan.arkTx))
  const solverKey = hex.encode(await ctx.wallet.identity.xOnlyPublicKey())
  const ours = Array.from({ length: unsigned.inputsLength }, (_, i) => i).filter((i) => {
    const leaf = unsigned.getInput(i).tapLeafScript?.at(0)
    if (!leaf)
      throw new OfferNotSubmittedError(`the fill plan's input ${i} carries no tapscript leaf; nothing was submitted`)
    return MultisigTapscript.decode(scriptFromTapLeafScript(leaf)).params.pubkeys.some(
      (key) => hex.encode(key) === solverKey,
    )
  })
  const signed = await ctx.wallet.identity.sign(unsigned, ours)
  const graph = { arkTx: base64.encode(signed.toPSBT()), checkpoints: [...plan.checkpoints] }
  const ark = ctx.wallet.arkProvider
  const response = await journalled(graph, () => ark.submitTx(graph.arkTx, graph.checkpoints))
  const deps = { ark, signer: ctx.wallet.identity, serverKey: ctx.wallet.arkServerPublicKey, solverKeys: [solverKey] }
  await finalizeDirectFill(deps, graph, response, owned)
  return response.arkTxid
}

const unreserved = (ctx: ArkadeContext, coins: ExtendedVirtualCoin[]): ExtendedVirtualCoin[] => {
  const reserved = ctx.reservations.reserved()
  return coins.filter((coin) => !reserved.has(outpointKey(coin.txid, coin.vout)))
}

/** A throw from a CAS cannot say whether it landed; only this exact row, read back, can. */
const landed = async (ctx: ArkadeContext, expected: DirectFillAttempt): Promise<boolean> =>
  JSON.stringify(await ctx.directFills.read(expected.key).catch(() => undefined)) === JSON.stringify(expected)

const closeRejected = async (ctx: ArkadeContext, sent: DirectFillAttempt): Promise<boolean> => {
  const rejected: DirectFillAttempt = { ...sent, phase: 'rejected' }
  const committed = await ctx.directFills
    .change(sent, rejected)
    .catch(async (error: unknown) => (await landed(ctx, rejected)) || Promise.reject(error))
  if (!committed) return false
  // A PARENTED row is the only proof that its latch may be handed back, and the caller records
  // that outcome after this returns: closing the row here would strand it if we stop in between.
  // The sweep acknowledges it once the parent has it; `prepare` waits for that. @see settleIfFinal
  if (rejected.parent.kind === 'standalone') await ctx.directFills.acknowledge(rejected).catch(() => {})
  return true
}

const abandonUnsent = async (ctx: ArkadeContext, key: string): Promise<void> => {
  const stored = await ctx.directFills.read(key)
  if (stored?.phase !== 'prepared') return
  const abandoned: DirectFillAttempt = { ...stored, phase: 'abandoned' }
  if ((await ctx.directFills.change(stored, abandoned)) && abandoned.parent.kind === 'standalone') {
    await ctx.directFills.acknowledge(abandoned)
  }
}

/** The emulator's reply returns the txid; the journal settles only on the indexer's word, else the sweep does. */
const settleIfFinal = async (ctx: ArkadeContext, key: string, txid: string): Promise<void> => {
  try {
    const sent = await ctx.directFills.read(key)
    if (sent?.phase !== 'submitting' || sent.graph === undefined) return
    const finalized = await deadlined(
      DIRECT_FILL_PROBE_TIMEOUT_MS,
      `the finality probe for ${key}`,
      directFillFinalized(ctx.wallet.indexerProvider, sent.graph, [sent.deposit, ...sent.funding]),
    )
    if (!finalized) return
    const settled: DirectFillAttempt = { ...sent, phase: 'settled', outcomeTxid: txid }
    if ((await ctx.directFills.change(sent, settled)) && sent.parent.kind === 'standalone') {
      await ctx.directFills.acknowledge(settled)
    }
  } catch {
    // The fill has landed; whatever failed here, the sweep meets again and reports.
  }
}

/** What a fill could select right now, per leg, so admission reads the coins selection will. */
export const offerInventoryFor = async (ctx: ArkadeContext): Promise<ReadonlyMap<string | null, bigint>> => {
  const spendable = unreserved(ctx, (await ctx.wallet.getSpendableVtxos(FILL_FUNDING_FILTER)) as ExtendedVirtualCoin[])
  const inventory = new Map<string | null, bigint>([[null, 0n]])
  for (const coin of spendable) {
    inventory.set(null, inventory.get(null)! + BigInt(coin.value))
    for (const { assetId, amount } of assetsOn(coin)) inventory.set(assetId, (inventory.get(assetId) ?? 0n) + amount)
  }
  // An asset riding a selected coin leaves on the taker's own output, which needs its dust.
  if (spendable.some((coin) => assetsOn(coin).length > 0)) {
    const sats = inventory.get(null)! - ctx.dustSats
    inventory.set(null, sats > 0n ? sats : 0n)
  }
  return inventory
}

/** The maker's script, hex, for logging a fill against its offer. */
export const makerScriptHex = (offer: Offer): string => hex.encode(offer.makerPkScript)

const assertSafeAmount = (sats: bigint): number => {
  if (sats > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`required funding of ${sats} sats exceeds a safe integer`)
  return Number(sats)
}

/**
 * Assets a coin carries, normalised.
 *
 * `getVtxos` reports asset amounts as STRINGS while the contract manager
 * reports bigints, and an asset amount is 256-bit — so the string form is the
 * one that must not go near a `number`.
 */
const assetsOn = (coin: ExtendedVirtualCoin): { assetId: string; amount: bigint }[] => {
  const assets = (coin as unknown as { assets?: { assetId: string; amount: bigint | string }[] }).assets ?? []
  return assets
    .map((entry) => ({ assetId: entry.assetId, amount: BigInt(entry.amount) }))
    .filter((entry) => entry.amount > 0n)
}
