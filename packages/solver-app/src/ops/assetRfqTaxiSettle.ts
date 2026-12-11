/** Persist before external effects; CAS against this caller's envelope and settle only on chain evidence. */

import { hex } from '@scure/base'
import { signJointGraphForOwner, TaxiError, type TaxiClient, type VerifiedReceiveQuote } from '@arkade-taxi/client'
import { MultisigTapscript, scriptFromTapLeafScript, Transaction, type Identity } from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import { OFFER_FILL_TEMPLATE, verifyOfferFillPlan, type JointGraph } from '@arkade-os/swap'
import type { ReleaseReservation } from '@arkade-os/solver-arkade/arkade/reservations.js'
import type { AssetLeg } from '@arkade-os/solver-core/core/assetRfq.js'
import { RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 } from '@arkade-os/solver-core/core/rfqContract.js'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import type { AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import type { CarrierAttempt, JsonObject } from '@arkade-os/solver-corridors/db/carrierAttempt.js'
import {
  CARRIER_FILL_MARGIN_SECONDS,
  receiveCarrierTaxiOf,
  type ReceiveCarrierQuotes,
  type ReceiveCarrierSettleOutcome,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import {
  carrierTaprootEvidence,
  clearsFloor,
  encodeCarrierAttemptInputs,
  type CarrierCoin,
  type CarrierOutpoint,
  type CarrierPin,
  type CarrierPinLedger,
  type CarrierTaprootEvidence,
} from './assetRfqTaxi.js'
import { refuseNeverSubmitted } from './assetRfqTaxiProof.js'
import { outpointKey, usableSatsOf } from '@arkade-os/solver-arkade/arkade/lockupFunding.js'

type Locktime = Readonly<{ kind: 'height' | 'time'; value: bigint }>

type FillRequest = Parameters<TaxiClient['submitFill']>[0]

export interface CarrierAttemptStore {
  readCarrierAttempt(id: string): Promise<CarrierAttempt | null>
  prepareCarrierAttempt(id: string, snapshot: JsonObject): Promise<boolean>
  bindCarrierAttempt(id: string, expected: CarrierAttempt, binding: JsonObject): Promise<boolean>
  markCarrierAttemptSubmitting(id: string, expected: CarrierAttempt): Promise<boolean>
  refuseNeverSubmittedCarrierAttempt(id: string, expected: CarrierAttempt, reason: string): Promise<boolean>
  refuseExpiredCarrierAttempt(id: string, expected: CarrierAttempt, reason: string): Promise<boolean>
  refuseUnattemptedCarrierFill(id: string, reason: string): Promise<boolean>
}

export interface CarrierFillRebuildRequest {
  row: AssetRfqSwapRow
  offerHex: string
  inputs: readonly CarrierCoin[]
  proceedsScript: Uint8Array
  /** Rebuild from authorised economics and reject differently priced quotes. */
  physicalSats: bigint
  contributionSats: bigint
  maxFareSats: bigint
  quote: VerifiedReceiveQuote
}

/** Derive the graph locally and sign only solver-owned inputs. */
export interface CarrierFillSeams {
  rebuild: (request: CarrierFillRebuildRequest) => Promise<JointGraph>
  sign: (expected: JointGraph) => Promise<JointGraph>
}

export interface CarrierTaxi {
  /** The guard's normalised form for a Taxi the row named; `TAXI_URL` verbatim otherwise. */
  provider: string
  /** Only a Taxi the row named carries one: the key its quote was verified against. */
  providerKey?: string
  fills: Pick<TaxiClient, 'submitFill'>
}

export interface TaxiCarrierSettleDeps {
  store: CarrierAttemptStore
  taxiFor: (row: AssetRfqSwapRow) => CarrierTaxi
  resolve: ReceiveCarrierQuotes['resolve']
  receiveQuote: (request: Parameters<ReceiveCarrierQuotes['resolve']>[0]) => Promise<VerifiedReceiveQuote>
  coins: () => Promise<readonly CarrierCoin[]>
  reserved: () => ReadonlySet<string>
  reserve: (outpoints: readonly CarrierOutpoint[]) => ReleaseReservation
  pins: CarrierPinLedger
  dustSats: bigint
  offerHex: (row: AssetRfqSwapRow) => string
  proceedsScript: Uint8Array
  solverKeys: readonly string[]
  /** Resolve collaborative signer keys on demand so rotations take effect. */
  serverKey: () => Uint8Array
  fill: CarrierFillSeams
  now: () => number
  /** Rows whose POST was sent and never answered, for reconciliation to replay once. */
  unanswered?: Set<string>
}

/** Both spellings of the Taxi's explicit outcome-unknown reply: the older `/v1/fills` and the newer one. */
const AMBIGUOUS_FILL_CODES: ReadonlySet<string> = new Set([
  'fill_submission_ambiguous',
  'swap_fill_submission_ambiguous',
])

const answeredAmbiguous = (error: unknown): boolean =>
  error instanceof TaxiError && AMBIGUOUS_FILL_CODES.has(error.code)

const contributionOf = (coin: CarrierCoin, leg: AssetLeg, dustSats: bigint): bigint => {
  if (leg === null) return BigInt(Math.max(usableSatsOf(coin, Number(dustSats)), 0))
  return (coin.assets ?? [])
    .filter((held) => held.assetId === leg)
    .reduce((total, held) => total + BigInt(held.amount), 0n)
}

export interface CarrierSelectedInput {
  coin: CarrierCoin
  evidence: CarrierTaprootEvidence
}

/** Sort by outpoint so reconciliation reproduces selection after a restart. */
export const selectCarrierInputs = (args: {
  coins: readonly CarrierCoin[]
  reserved: ReadonlySet<string>
  floor: Locktime
  dustSats: bigint
  leg: AssetLeg
  amount: bigint
  solverKeys: readonly string[]
  serverKey: Uint8Array
}): readonly CarrierSelectedInput[] => {
  const eligible = args.coins
    .filter((coin) => !args.reserved.has(outpointKey(coin.txid, coin.vout)))
    .filter((coin) => clearsFloor(coin, args.floor))
    .map((coin) => ({ coin, evidence: carrierTaprootEvidence(coin, args.solverKeys, args.serverKey) }))
    .filter((entry): entry is CarrierSelectedInput => entry.evidence !== undefined)
    .filter((entry) => contributionOf(entry.coin, args.leg, args.dustSats) > 0n)
    .sort((a, b) => outpointKey(a.coin.txid, a.coin.vout).localeCompare(outpointKey(b.coin.txid, b.coin.vout)))
  const picked: CarrierSelectedInput[] = []
  let total = 0n
  for (const entry of eligible) {
    picked.push(entry)
    total += contributionOf(entry.coin, args.leg, args.dustSats)
    if (total >= args.amount) return picked
  }
  throw new Error(`carrier fill inventory holds ${total} of the ${args.amount} it must pay on ${args.leg ?? 'sats'}`)
}

const locktimeJson = (floor: Locktime): JsonObject => ({ kind: floor.kind, value: floor.value.toString() })

const sameLocktime = (a: Locktime, b: Locktime): boolean => a.kind === b.kind && a.value === b.value

const carrierAttemptSnapshotFor = (parts: {
  row: AssetRfqSwapRow
  quoteId: string
  quoteExpiresAt: number
  floor: Locktime
  inputs: readonly CarrierOutpoint[]
  deposit: CarrierOutpoint
  offerHex: string
  taxi: CarrierTaxi
  proceedsScript: Uint8Array
  physicalSats: bigint
  contributionSats: bigint
  maxFareSats: bigint
  validUntil: number
}): JsonObject => ({
  ...encodeCarrierAttemptInputs(parts.inputs),
  operation: parts.row.id,
  provider: parts.taxi.provider,
  ...(parts.taxi.providerKey === undefined ? {} : { provider_key: parts.taxi.providerKey }),
  offer: parts.offerHex,
  deposit: { txid: parts.deposit.txid, vout: parts.deposit.vout },
  quote: { id: parts.quoteId, expires_at: parts.quoteExpiresAt },
  input_expiry_floor: locktimeJson(parts.floor),
  proceeds_script: hex.encode(parts.proceedsScript),
  physical_sats: parts.physicalSats.toString(),
  contribution_sats: parts.contributionSats.toString(),
  max_fare_sats: parts.maxFareSats.toString(),
  valid_until: parts.validUntil,
})

const psbt = (raw: string): Transaction => Transaction.fromPSBT(base64.decode(raw))

/**
 * Signer bindings come from the locally built graph, preventing owner relabelling. The directed
 * deposit at input 0 is arkd's to gate, but its fulfill leaf names the taker, so its arkTx input
 * and checkpoint are signed here first; Taxi #43 carries exactly that pre-signature through.
 */
export const carrierFillSigner =
  (identity: Identity) =>
  async (expected: JointGraph): Promise<JointGraph> => {
    const owned = expected.inputOwners.flatMap((owner, inputIndex) => (owner === 'solver' ? [inputIndex] : []))
    if (owned.length === 0) throw new Error('carrier fill assigns no input to this solver')
    if (expected.inputOwners[0] !== null) throw new Error('carrier fill puts no unowned deposit at input 0')
    const ark = psbt(expected.arkTx)
    const leaf = ark.getInput(0).tapLeafScript
    const taker = hex.encode(await identity.xOnlyPublicKey())
    if (
      leaf?.length !== 1 ||
      !MultisigTapscript.decode(scriptFromTapLeafScript(leaf[0]!)).params.pubkeys.some(
        (key) => hex.encode(key) === taker,
      )
    ) {
      throw new Error('carrier fill deposit leaf does not name this solver as its taker')
    }
    const [signedArk, signedDeposit] = await Promise.all([
      identity.sign(ark, [0]),
      identity.sign(psbt(expected.checkpoints[0]!), [0]),
    ])
    return signJointGraphForOwner({
      expected: {
        ...expected,
        arkTx: base64.encode(signedArk.toPSBT()),
        checkpoints: [base64.encode(signedDeposit.toPSBT()), ...expected.checkpoints.slice(1)],
      },
      owner: 'solver',
      template: OFFER_FILL_TEMPLATE,
      bindings: owned.map((inputIndex) => ({ inputIndex, identity })),
    })
  }

export const createTaxiReceiveCarrierSettler = (deps: TaxiCarrierSettleDeps): Pick<ReceiveCarrierQuotes, 'settle'> => {
  const settleOnce = async (row: AssetRfqSwapRow): Promise<ReceiveCarrierSettleOutcome> => {
    const terms = row.carrierTerms
    if ((terms?.mode !== 'recycle' && terms?.mode !== 'recycle_receiver') || terms.quoteId === undefined) {
      throw new Error(`asset rfq swap ${row.id} is not a recycle, so it has no carrier fill to settle`)
    }
    if (row.toAssetId === null) throw new Error(`carrier fill ${row.id} pays no asset leg to recycle a carrier for`)
    if (row.contractVersion !== RFQ_ASSET_SWAP_DIRECTED_NONCE_V2) {
      throw new Error(
        `carrier fill ${row.id} was quoted on ${row.contractVersion ?? 'the baseline contract'}, and the Taxi fills ${RFQ_ASSET_SWAP_DIRECTED_NONCE_V2} only`,
      )
    }
    if (row.depositTxid === null || row.depositVout === null) {
      throw new Error(`carrier fill ${row.id} records no deposit outpoint to spend`)
    }
    if ((await deps.store.readCarrierAttempt(row.id)) !== null) {
      throw new Error(`carrier fill ${row.id} already has an attempt; reconciliation owns it, never a second submit`)
    }
    const taxi = deps.taxiFor(row)

    const request = {
      quoteId: terms.quoteId,
      makerPkScript: row.makerPkScript,
      makerPublicKey: row.makerPublicKey,
      assetId: row.toAssetId,
      now: deps.now(),
      admission: false,
      ...receiveCarrierTaxiOf(terms),
    }
    const quote = await deps.receiveQuote(request)
    const floor = { kind: quote.quote.inputExpiryFloor.kind, value: BigInt(quote.quote.inputExpiryFloor.value) }
    const coins = await deps.coins()
    const serverKey = deps.serverKey()
    const inputs = selectCarrierInputs({
      coins,
      reserved: deps.reserved(),
      floor,
      dustSats: deps.dustSats,
      leg: row.toAssetId,
      amount: row.toAmount,
      solverKeys: deps.solverKeys,
      serverKey,
    })

    const outpoints = inputs.map(({ coin }) => ({ txid: coin.txid, vout: coin.vout }))
    const deposit = { txid: row.depositTxid, vout: row.depositVout }
    // Not `row.validUntil`: that bounds the decision to fill, and the quote stopped short of this to leave time to
    // act. Adding that margin back bounds a Taxi whose own expiry runs past the window this row was quoted for.
    const validUntil = Math.min(
      terms.expiresAt,
      quote.descriptor.expiresAt,
      row.validUntil + CARRIER_FILL_MARGIN_SECONDS,
    )
    const offerHex = deps.offerHex(row)
    const snapshot = carrierAttemptSnapshotFor({
      row,
      quoteId: terms.quoteId,
      quoteExpiresAt: terms.expiresAt,
      floor,
      inputs: outpoints,
      deposit,
      offerHex,
      taxi,
      proceedsScript: deps.proceedsScript,
      physicalSats: terms.physicalSats,
      contributionSats: terms.loanSats,
      maxFareSats: terms.serviceFareSats,
      validUntil,
    })

    // Pin after synchronous refusals but before the durable input write. Nothing has awaited since `reserved()`
    // was read, so no other settle can have taken these coins.
    const pin = deps.pins.adopt(row.id, deps.reserve(outpoints))

    const prepared: CarrierAttempt = { phase: 'prepared', snapshot }
    let mayHaveWritten = false
    let liable = false
    /** Latched but never posted, so there is no reply to wait for and nothing to replay. */
    let expired = false
    let latched: CarrierAttempt | undefined
    try {
      mayHaveWritten = true
      if (!(await deps.store.prepareCarrierAttempt(row.id, snapshot))) {
        // Losing the prepare CAS releases only this caller's pin.
        mayHaveWritten = false
        pin.release()
        throw new Error(`carrier fill ${row.id} could not prepare its attempt; the operator was asked nothing`)
      }
      const expected = await deps.fill.rebuild({
        row,
        offerHex,
        inputs: inputs.map(({ coin }) => coin),
        proceedsScript: deps.proceedsScript,
        physicalSats: terms.physicalSats,
        contributionSats: terms.loanSats,
        maxFareSats: terms.serviceFareSats,
        quote,
      })
      if (!verifyOfferFillPlan(expected)) throw new Error(`carrier fill ${row.id} rebuilt a graph off its own template`)
      const taxiInputIndexes = expected.inputOwners.flatMap((owner, index) => (owner === 'sponsor' ? [index] : []))
      if (taxiInputIndexes.length === 0) throw new Error(`carrier fill ${row.id} names no Taxi input`)

      // Signed BEFORE the bind, and the signed bytes are what is bound: the Taxi hashes the PSBT text it
      // is posted into the operation's terms, so a retry must replay these exact bytes, never a re-sign.
      const signed = await deps.fill.sign(expected)
      const binding: JsonObject = {
        operation_id: row.id,
        quote_id: terms.quoteId,
        expires_at: validUntil,
        graph: {
          id: expected.graphId,
          ark_tx: signed.arkTx,
          checkpoints: [...signed.checkpoints],
          input_owners: [...expected.inputOwners],
        },
      }
      if (!(await deps.store.bindCarrierAttempt(row.id, prepared, binding))) {
        throw new Error(`carrier fill ${row.id} could not bind its graph; nothing has been sent`)
      }

      // Recheck the admitted operator authority after signing.
      const current = await deps.resolve({ ...request, now: deps.now() })
      if (!sameLocktime(current.inputExpiryFloor, floor)) {
        throw new Error(
          `carrier fill ${row.id} pinned an input expiry floor of ${floor.value} and the operator now serves ${current.inputExpiryFloor.value}`,
        )
      }
      // The covenant is derived from `params` alone, so the SAME quote re-served with a SHORTER
      // expiry still verifies against the same script and floor. Never latch past that new grant.
      if (current.expiresAt < validUntil) {
        throw new Error(
          `carrier fill ${row.id} is bound until ${validUntil} and the Taxi now serves ${current.expiresAt}`,
        )
      }
      // Recheck current coin state, not the pre-boundary selection.
      const live = new Map((await deps.coins()).map((coin) => [outpointKey(coin.txid, coin.vout), coin]))
      for (const { coin } of inputs) {
        const fresh = live.get(outpointKey(coin.txid, coin.vout))
        if (fresh === undefined) throw new Error(`carrier fill ${row.id} no longer holds ${coin.txid}:${coin.vout}`)
        if (!clearsFloor(fresh, floor)) {
          throw new Error(`carrier fill ${row.id} input ${coin.txid}:${coin.vout} no longer clears its floor`)
        }
      }

      // The Taxi refuses an expired fill at submit, and by then this attempt would be liable.
      if (deps.now() >= validUntil) {
        throw new Error(`carrier fill ${row.id} expired before it was sent, at ${validUntil}`)
      }
      const bound: CarrierAttempt = { phase: 'quoted', snapshot, binding }
      // Before the CAS that compares these bytes: no fallible read between liability and sending.
      const submission = storedFillRequest(row, bound)
      if (!(await deps.store.markCarrierAttemptSubmitting(row.id, bound))) {
        throw new Error(`carrier fill ${row.id} could not mark itself submitting; nothing has been sent`)
      }
      liable = true
      latched = { ...bound, phase: 'submitting' }
      // Again, on the PERSISTED deadline: the latch write can outlast the check above.
      if (deps.now() >= submission.validUntil) {
        expired = true
        throw new Error(`carrier fill ${row.id} expired before it was sent, at ${submission.validUntil}`)
      }
      await taxi.fills.submitFill(submission)
    } catch (error) {
      if (mayHaveWritten && !liable) {
        // Cleanup that cannot finish proves nothing either way, so the pin keeps its inputs and the
        // failure that brought us here is still the one the caller has to act on.
        const cleanup = await releaseIfProvenNeverSubmitted(deps, pin, messageOf(error)).then(
          () => null,
          (failure: unknown) => ({ failure }),
        )
        if (cleanup) {
          throw new AggregateError(
            [error, cleanup.failure],
            `${messageOf(error)}; its cleanup also failed: ${messageOf(cleanup.failure)}`,
          )
        }
      }
      if (expired && latched) await resolveExpiredNeverSent(deps, pin, latched, messageOf(error))
      if (liable && !expired && !answeredAmbiguous(error)) deps.unanswered?.add(row.id)
      throw error
    }
    return { status: 'submitted' }
  }
  return {
    settle: async (row) => {
      try {
        return await settleOnce(row)
      } catch (error) {
        const refused = await deps.store
          .refuseUnattemptedCarrierFill(row.id, `not filled: ${messageOf(error)}`)
          .catch(() => false)
        if (refused) for (const pin of deps.pins.heldFor(row.id)) pin.release()
        throw error
      }
    },
  }
}

/**
 * Expired between the latch and the POST. Both callers of `submitFill` refuse an expired request, so
 * nothing was sent and the row need not wait out the conflict bound for its coins. A refusal that
 * cannot commit leaves the attempt as it was, for reconciliation to decide from the chain.
 */
const resolveExpiredNeverSent = async (
  deps: TaxiCarrierSettleDeps,
  pin: CarrierPin,
  latched: CarrierAttempt,
  reason: string,
): Promise<void> => {
  try {
    if (await deps.store.refuseExpiredCarrierAttempt(pin.id, latched, `not filled: ${reason}`)) pin.release()
  } catch {
    /* empty */
  }
}

/** Read durable phase: a failed checkpoint write may still have landed. */
const releaseIfProvenNeverSubmitted = async (
  deps: TaxiCarrierSettleDeps,
  pin: CarrierPin,
  reason: string,
): Promise<void> => {
  const current = await deps.store.readCarrierAttempt(pin.id)
  // No attempt means the write that precedes the first POST never landed.
  if (current === null) return pin.release()
  // not_submitted is durable proof of a terminal CAS from prepared or quoted.
  if (current.phase === 'not_submitted') return pin.release()
  // Anything past `quoted` may have been submitted, so its pin waits for the observer's proof.
  if (current.phase !== 'prepared' && current.phase !== 'quoted') return
  // Only the caller that WINS the terminal CAS may release, and only its own.
  await refuseNeverSubmitted(deps.store, pin.id, current, `not filled: ${reason}`, () => pin.release())
}

/** The fill request a bound attempt was posted with, rebuilt from what the store holds so a retry replays it. */
export const storedFillRequest = (
  row: AssetRfqSwapRow,
  attempt: CarrierAttempt | null,
): FillRequest & { validUntil: number } => {
  const binding = attempt?.binding
  const graph = binding?.graph as { ark_tx?: unknown; checkpoints?: unknown; input_owners?: unknown } | undefined
  const checkpoints = graph?.checkpoints
  const owners = graph?.input_owners
  if (
    typeof binding?.quote_id !== 'string' ||
    typeof binding.expires_at !== 'number' ||
    typeof graph?.ark_tx !== 'string' ||
    !Array.isArray(checkpoints) ||
    !checkpoints.every((checkpoint) => typeof checkpoint === 'string') ||
    !Array.isArray(owners)
  ) {
    throw new Error(`carrier fill ${row.id} has no bound graph to send`)
  }
  return {
    operationId: row.id,
    quoteId: binding.quote_id,
    arkTx: graph.ark_tx,
    checkpoints: checkpoints as string[],
    taxiInputIndexes: owners.flatMap((owner, index) => (owner === 'sponsor' ? [index] : [])),
    covenantOutputIndex: 0,
    assetUnits: row.toAmount,
    validUntil: binding.expires_at,
  }
}
