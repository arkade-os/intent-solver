/** Require locally committed transaction bytes; ambiguous evidence retains liability and pins. */

import { base64, hex } from '@scure/base'
import { Extension, getArkPsbtFields, Transaction, VtxoTaprootTree } from '@arkade-os/sdk'
import { verifyOfferFillPlan } from '@arkade-os/swap'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import { sameVtxoTaprootTrees } from '@arkade-os/solver-arkade/arkade/directFillGraph.js'
import {
  assertAssetPayouts,
  assertSolverSatsFloor,
  solverSatsFlow,
  type CarrierAuthorisedSats,
} from './assetRfqTaxiRebuild.js'
import type { AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import type { CarrierAttempt, JsonObject, JsonValue } from '@arkade-os/solver-corridors/db/carrierAttempt.js'
import type {
  ReceiveCarrierQuotes,
  ReceiveCarrierReconcileOutcome,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import {
  canonicalDecimal,
  decodeCarrierAttemptInputs,
  type CarrierOutpoint,
  type CarrierPinLedger,
} from './assetRfqTaxi.js'

/** spentBy usually names a checkpoint; arkTxId names the final transaction. */
export interface CarrierSpentVtxo {
  txid: string
  vout: number
  spentBy?: string
  arkTxId?: string
  settledBy?: string
  /** The wire contract permits either flag with no spender named at all. */
  isSpent?: boolean
  isSwept?: boolean
}

export interface CarrierChainReader {
  getVtxos(opts: { outpoints: { txid: string; vout: number }[] }): Promise<{ vtxos: readonly CarrierSpentVtxo[] }>
  getVirtualTxs(txids: string[]): Promise<{ txs: readonly string[] }>
}

/** Reconciliation cannot prepare or submit new attempts. */
export interface CarrierProofStore {
  readCarrierAttempt(id: string): Promise<CarrierAttempt | null>
  settleCarrierAttempt(id: string, expected: CarrierAttempt, fillTxid: string): Promise<boolean>
  refuseNeverSubmittedCarrierAttempt(id: string, expected: CarrierAttempt, reason: string): Promise<boolean>
  refuseUnattemptedCarrierFill(id: string, reason: string): Promise<boolean>
}

export interface TaxiCarrierProofDeps {
  store: CarrierProofStore
  chain: CarrierChainReader
  pins: CarrierPinLedger
  cancel: (row: AssetRfqSwapRow, attempt: CarrierAttempt) => Promise<ReceiveCarrierReconcileOutcome>
  /** Posts the bound bytes again: the Taxi answers a repeated operation idempotently. */
  resubmit?: (row: AssetRfqSwapRow, attempt: CarrierAttempt) => Promise<void>
  /** Shared with the settle: only a POST it saw go unanswered is replayed. */
  unanswered?: Set<string>
}

export interface CarrierFillProof {
  txid: string
  depositCheckpointTxid: string
}

const CANONICAL_TXID = /^[0-9a-f]{64}$/

const outpointOf = (value: JsonValue | undefined, label: string): CarrierOutpoint => {
  const raw = value as { txid?: unknown; vout?: unknown } | undefined
  if (typeof raw?.txid !== 'string' || !CANONICAL_TXID.test(raw.txid)) throw new Error(`${label}: no canonical txid`)
  if (!Number.isInteger(raw.vout) || (raw.vout as number) < 0) throw new Error(`${label}: no canonical vout`)
  return { txid: raw.txid, vout: raw.vout as number }
}

export const stringField = (value: JsonValue | undefined, label: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is not recorded`)
  return value
}

const satsField = (value: JsonValue | undefined, label: string): bigint =>
  canonicalDecimal(stringField(value, label), label)

interface BoundGraph {
  arkTx: string
  checkpoints: string[]
  graphId: string
  inputOwners: (string | null)[]
}

const boundGraphOf = (attempt: CarrierAttempt, label: string): BoundGraph => {
  const raw = attempt.binding?.graph as JsonObject | undefined
  if (raw === undefined) throw new Error(`${label} has no bound graph to reconcile against`)
  const checkpoints = raw.checkpoints
  const owners = raw.input_owners
  if (!Array.isArray(checkpoints) || !Array.isArray(owners)) throw new Error(`${label} bound graph is malformed`)
  const graph: BoundGraph = {
    arkTx: stringField(raw.ark_tx, `${label} bound graph transaction`),
    checkpoints: checkpoints.map((entry, i) => stringField(entry, `${label} bound graph checkpoint ${i}`)),
    graphId: stringField(raw.id, `${label} bound graph id`),
    inputOwners: owners.map((owner) => (owner === null ? null : stringField(owner, `${label} bound graph owner`))),
  }
  // Rehash stored bytes; persistence alone does not prove their integrity.
  if (!verifyOfferFillPlan(graph)) throw new Error(`${label} bound graph does not hash to the id beside it`)
  return graph
}

/** Derive fill ids from verified bytes before classifying pinned input spends. */
export const carrierFillIds = (attempt: CarrierAttempt, label: string): ReadonlySet<string> => {
  const graph = boundGraphOf(attempt, label)
  return new Set([graph.arkTx, ...graph.checkpoints].map((psbt) => Transaction.fromPSBT(base64.decode(psbt)).id))
}

/** A contradiction between the stored row and checkpoint is an error, not missing chain evidence. */
const reconstruct = (row: AssetRfqSwapRow, attempt: CarrierAttempt, label: string) => {
  const graph = boundGraphOf(attempt, label)
  const finalTx = Transaction.fromPSBT(base64.decode(graph.arkTx))
  const checkpoints = graph.checkpoints.map((psbt) => Transaction.fromPSBT(base64.decode(psbt)))
  const checkpointTxids = checkpoints.map((tx) => tx.id)

  if (finalTx.inputsLength !== checkpoints.length) {
    throw new Error(`${label} spends ${finalTx.inputsLength} inputs over ${checkpoints.length} checkpoints`)
  }
  checkpointTxids.forEach((txid, i) => {
    const spent = finalTx.getInput(i)
    if (spent.txid === undefined || hex.encode(spent.txid) !== txid || spent.index !== 0) {
      throw new Error(`${label} input ${i} does not spend checkpoint ${txid}:0`)
    }
  })

  const spends = checkpoints.map((tx) => {
    const input = tx.getInput(0)
    return `${input.txid === undefined ? '' : hex.encode(input.txid)}:${String(input.index)}`
  })
  const deposit = outpointOf(attempt.snapshot.deposit, `${label} snapshot deposit`)
  const depositIndex = spends.indexOf(`${deposit.txid}:${deposit.vout}`)
  if (depositIndex < 0 || graph.inputOwners[depositIndex] !== null) {
    throw new Error(`${label} bound graph spends no offer deposit at ${deposit.txid}:${deposit.vout}`)
  }
  const selected = decodeCarrierAttemptInputs(attempt.snapshot, row.id).map((coin) => `${coin.txid}:${coin.vout}`)
  const owned = graph.inputOwners.flatMap((owner, i) => (owner === 'solver' ? [spends[i]!] : []))
  if (owned.join(',') !== selected.join(',')) {
    throw new Error(
      `${label} bound graph spends solver inputs ${owned.join(',')}, not the ${selected.join(',')} it pinned`,
    )
  }

  const authorised: CarrierAuthorisedSats = {
    physicalSats: satsField(attempt.snapshot.physical_sats, `${label} snapshot physical sats`),
    contributionSats: satsField(attempt.snapshot.contribution_sats, `${label} snapshot contribution sats`),
    maxFareSats: satsField(attempt.snapshot.max_fare_sats, `${label} snapshot max fare sats`),
  }
  const receiver = finalTx.getOutput(0)
  if (receiver?.script === undefined || hex.encode(receiver.script) !== row.makerPkScript.toLowerCase()) {
    throw new Error(`${label} bound graph output 0 does not pay the maker the row named`)
  }
  if (receiver.amount !== authorised.physicalSats) {
    throw new Error(
      `${label} bound graph carries the maker ${receiver.amount} sats, not the authorised ${authorised.physicalSats}`,
    )
  }
  const proceeds = stringField(attempt.snapshot.proceeds_script, `${label} snapshot proceeds script`).toLowerCase()
  const outputs = Array.from({ length: finalTx.outputsLength }, (_, i) => finalTx.getOutput(i))
  if (!outputs.some((output) => output?.script !== undefined && hex.encode(output.script) === proceeds)) {
    throw new Error(`${label} bound graph pays the solver proceeds nowhere`)
  }
  assertSolverSatsFloor(
    solverSatsFlow(finalTx, checkpoints, graph.inputOwners, depositIndex, hex.decode(proceeds), `${label} bound graph`),
    authorised,
    `${label} bound graph`,
  )
  // Missing the required asset leg contradicts a prepared recycle attempt.
  if (row.toAssetId === null) throw new Error(`${label} reconciles a recycle row that names no asset leg`)
  assertAssetPayouts(finalTx, proceeds, row, `${label} bound graph`)

  return { finalTx, txid: finalTx.id, checkpoints, checkpointTxids, depositIndex, deposit }
}

/** Null means insufficient evidence, not a proof of non-settlement. */
const proveCarrierFill = async (
  row: AssetRfqSwapRow,
  attempt: CarrierAttempt,
  chain: CarrierChainReader,
): Promise<CarrierFillProof | null> => {
  const label = `carrier fill ${row.id}`
  const built = reconstruct(row, attempt, label)
  const depositCheckpointTxid = built.checkpointTxids[built.depositIndex]!

  const { vtxos } = await chain.getVtxos({ outpoints: [{ txid: built.deposit.txid, vout: built.deposit.vout }] })
  const funded = vtxos.find((vtxo) => vtxo.txid === built.deposit.txid && vtxo.vout === built.deposit.vout)
  // Truthiness, never presence: the wire spells "unspent" as an empty string.
  const spends = [funded?.spentBy, funded?.arkTxId, funded?.settledBy].filter((id): id is string => !!id)
  if (spends.length === 0) return null
  // The deposit spender must be an id derived from this graph.
  if (!spends.some((id) => id === depositCheckpointTxid || id === built.txid)) return null

  const wanted = [depositCheckpointTxid, built.txid]
  const { txs } = await chain.getVirtualTxs([...wanted])
  const served = new Map<string, Transaction>()
  for (const raw of txs) {
    try {
      const tx = Transaction.fromPSBT(base64.decode(raw))
      served.set(tx.id, tx)
    } catch {
      // An unparseable answer is one fewer piece of evidence, not a verdict.
    }
  }
  const expected = new Map<string, Transaction>([
    [depositCheckpointTxid, built.checkpoints[built.depositIndex]!],
    [built.txid, built.finalTx],
  ])
  for (const id of wanted) {
    const onChain = served.get(id)
    // Missing transactions are ordinary; mismatched bytes under a served id are a contradiction.
    if (onChain === undefined) return null
    assertSameSpendCommitment(onChain, expected.get(id)!, `${label} transaction ${id}`)
  }
  // Delivery is the maker's own output, indexed: a carrier that accepts the graph and stops before
  // finalizing it satisfies every read above while the covenant output does not yet exist.
  const { vtxos: paid } = await chain.getVtxos({ outpoints: [{ txid: built.txid, vout: 0 }] })
  if (!paid.some((vtxo) => vtxo.txid === built.txid && vtxo.vout === 0)) return null
  return { txid: built.txid, depositCheckpointTxid }
}

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a === undefined || b === undefined ? a === b : hex.encode(a) === hex.encode(b)

const tapLeavesOf = (tx: Transaction, at: number): readonly string[] =>
  (tx.getInput(at).tapLeafScript ?? [])
    .map(
      ([control, script]) =>
        `${control.version}:${hex.encode(control.internalKey)}:${control.merklePath.map(hex.encode).join('/')}:${hex.encode(script)}`,
    )
    .sort()

/** Evidence may omit tap metadata, never witnessUtxo. */
const sameOrAbsent = (got: readonly string[], want: readonly string[]): boolean =>
  got.length === 0 || got.join(',') === want.join(',')

/** Compare fields absent from txid, including the live witnessUtxo script. */
const assertSameSpendCommitment = (candidate: Transaction, trusted: Transaction, label: string): void => {
  const differs = (what: string): never => {
    throw new Error(`${label} is served with a different ${what} than the one this solver signed`)
  }
  if (candidate.id !== trusted.id) differs('transaction')
  for (let i = 0; i < trusted.inputsLength; i += 1) {
    const got = candidate.getInput(i)
    const want = trusted.getInput(i)
    // Require fields retained by finalization; tolerate only those it removes.
    if (!sameBytes(got.witnessUtxo?.script, want.witnessUtxo?.script)) differs(`input ${i} prevout script`)
    if (got.witnessUtxo?.amount !== want.witnessUtxo?.amount) differs(`input ${i} prevout value`)
    if (!sameOrAbsent(tapLeavesOf(candidate, i), tapLeavesOf(trusted, i))) differs(`input ${i} tap leaves`)
    const trees = (of: Transaction): readonly Uint8Array[] => getArkPsbtFields(of, i, VtxoTaprootTree)
    const observed = trees(candidate)
    if (observed.length > 0 && !sameVtxoTaprootTrees(observed, trees(trusted))) differs(`input ${i} taptree`)
  }
}

const releaseEveryPin = (pins: CarrierPinLedger, id: string): void => {
  for (const pin of pins.heldFor(id)) pin.release()
}

/** The refusal commits before its event row, so a throw can follow a refusal that landed. */
export const refuseNeverSubmitted = async (
  store: Pick<CarrierProofStore, 'readCarrierAttempt' | 'refuseNeverSubmittedCarrierAttempt'>,
  id: string,
  attempt: CarrierAttempt,
  reason: string,
  release: () => void,
): Promise<void> => {
  try {
    if (await store.refuseNeverSubmittedCarrierAttempt(id, attempt, reason)) release()
  } catch (error) {
    if ((await store.readCarrierAttempt(id).catch(() => null))?.phase === 'not_submitted') release()
    throw error
  }
}

/** A replay a guard refused BEFORE the POST: nothing was sent, so the row keeps its one replay. */
export class CarrierReplayUnsentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CarrierReplayUnsentError'
  }
}

export const createTaxiReceiveCarrierObserver = (
  deps: TaxiCarrierProofDeps,
): Pick<ReceiveCarrierQuotes, 'reconcile'> => ({ reconcile: observeWith(deps, new Map<string, string>()) })

/** Raise each contradiction once per unbroken run of it, per row, while retaining the pins. */
const observeWith =
  (deps: TaxiCarrierProofDeps, raised: Map<string, string>) =>
  async (row: AssetRfqSwapRow): Promise<ReceiveCarrierReconcileOutcome> => {
    const forget = (): void => {
      deps.unanswered?.delete(row.id)
      raised.delete(row.id)
    }
    const attempt = await deps.store.readCarrierAttempt(row.id)
    if (attempt === null) {
      const reason = 'not filled: receive-carrier settlement stopped before preparing an attempt'
      // The CAS requires no attempt and leaves the row refused, so nothing can still prepare or post.
      if (await deps.store.refuseUnattemptedCarrierFill(row.id, reason)) releaseEveryPin(deps.pins, row.id)
      forget()
      return { status: 'pending' }
    }
    if (attempt.phase === 'settled') {
      const txid = attempt.fillTxid
      if (txid === undefined) throw new Error(`carrier fill ${row.id} is settled against no transaction`)
      releaseEveryPin(deps.pins, row.id)
      forget()
      return { status: 'settled', txid }
    }
    // not_submitted proves no submission; cancelled proves the conflict landed.
    if (attempt.phase === 'not_submitted' || attempt.phase === 'cancelled') {
      releaseEveryPin(deps.pins, row.id)
      forget()
      return { status: 'pending' }
    }
    if (attempt.phase !== 'submitting' && attempt.phase !== 'cancelling') {
      // The durable submitting marker precedes the POST.
      const reason = `not filled: reconciliation found the attempt still '${attempt.phase}', so it never submitted`
      await refuseNeverSubmitted(deps.store, row.id, attempt, reason, () => releaseEveryPin(deps.pins, row.id))
      forget()
      return { status: 'pending' }
    }

    let proof: CarrierFillProof | null
    try {
      proof = await proveCarrierFill(row, attempt, deps.chain)
    } catch (error) {
      const message = messageOf(error)
      if (raised.get(row.id) === message) return { status: 'pending' }
      raised.set(row.id, message)
      throw error
    }
    raised.delete(row.id)
    if (proof === null) {
      // A lost reply may have left the Taxi without the fill: replay it once before any conflict.
      if (attempt.phase === 'submitting' && deps.resubmit && deps.unanswered?.has(row.id)) {
        try {
          await deps.resubmit(row, attempt)
        } catch (error) {
          // Only a pre-POST refusal proves nothing was sent; an error from the POST is outcome-unknown.
          if (!(error instanceof CarrierReplayUnsentError)) deps.unanswered.delete(row.id)
          throw error
        }
        deps.unanswered.delete(row.id)
        return { status: 'pending' }
      }
      return deps.cancel(row, attempt)
    }
    if (!(await deps.store.settleCarrierAttempt(row.id, attempt, proof.txid))) return { status: 'pending' }
    // Release only after proving the spend of these reserved coins.
    releaseEveryPin(deps.pins, row.id)
    forget()
    return { status: 'settled', txid: proof.txid }
  }
