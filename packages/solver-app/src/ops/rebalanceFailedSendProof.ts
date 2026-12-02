import { collectBatchRegistrations, Transaction, type BatchRegistrationRepository } from '@arkade-os/sdk'
import type { SwapNetwork } from '@arkade-os/solver-core/core/networks.js'
import type { RebalanceFailedSendResolution, RebalanceTransfer } from '@arkade-os/solver-core/ports/rebalance.js'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { base64, hex } from '@scure/base'
import { Address, OutScript } from '@scure/btc-signer'

interface FailedSendProofDeps {
  registrations: Pick<BatchRegistrationRepository, 'getBatchRegistrationsPage'>
  network: SwapNetwork
  adminUrl: string
  macaroon: string
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const txid = /^[0-9a-f]{64}$/
const buildFailed =
  /^INTERNAL_ERROR \(0\): failed to create commitment tx: (?:rpc error: code = Unknown desc = )?no coin selection possible$/

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const outpoint = (txid: string, vout: number): string => `${txid}:${vout}`

const matchingProof = (
  proof: string,
  message: string,
  proofTxid: string,
  source: ReadonlyMap<string, bigint>,
  destinationScript: string,
  amount: bigint,
): boolean => {
  const parsed = object(JSON.parse(message))
  const indexes = parsed?.onchain_output_indexes
  if (parsed?.type !== 'register' || !Array.isArray(indexes) || indexes.length !== 1 || indexes[0] !== 0) return false
  const tx = Transaction.fromPSBT(base64.decode(proof))
  if (tx.id !== proofTxid || tx.inputsLength !== source.size + 1 || tx.getInput(0).witnessUtxo?.amount !== 0n)
    return false
  const remaining = new Map(source)
  for (let i = 1; i < tx.inputsLength; i++) {
    const input = tx.getInput(i)
    if (!input.txid || input.index === undefined || !input.witnessUtxo) return false
    const key = outpoint(hex.encode(input.txid), input.index)
    if (remaining.get(key) !== input.witnessUtxo.amount) return false
    remaining.delete(key)
  }
  const output = tx.getOutput(0)
  return output.amount === amount && !!output.script && hex.encode(output.script) === destinationScript
}

const readAdmin = async (base: URL, path: string, macaroon: string): Promise<Record<string, unknown> | undefined> => {
  const response = await fetch(new URL(path, base), {
    headers: { 'X-Macaroon': macaroon },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  })
  return response.ok ? object(await response.json()) : undefined
}

export const proveRebalanceFailedSend = async (
  row: RebalanceTransfer,
  deps: FailedSendProofDeps,
): Promise<Omit<RebalanceFailedSendResolution, 'confirmedAt'> | undefined> => {
  const chargedAt = row.chargedAt
  const reason = row.submissionError ?? row.error
  if (
    row.state !== 'needs_reconciliation' ||
    row.deposit.kind !== 'onchain' ||
    row.fundingTxid !== undefined ||
    row.creditedSats !== undefined ||
    chargedAt === undefined ||
    !Number.isSafeInteger(chargedAt) ||
    chargedAt < 1 ||
    !Number.isSafeInteger(row.expiresAt) ||
    !Number.isSafeInteger(row.updatedAt) ||
    !reason ||
    !buildFailed.test(reason) ||
    !row.inputs.length ||
    !row.inputs.every(
      ({ txid: id, vout, value }) =>
        txid.test(id) &&
        Number.isSafeInteger(vout) &&
        vout >= 0 &&
        vout <= 0xffffffff &&
        Number.isSafeInteger(value) &&
        value > 0,
    ) ||
    !Number.isSafeInteger(row.deposit.amountSats) ||
    row.deposit.amountSats < 1
  )
    return undefined

  try {
    const base = new URL(deps.adminUrl)
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
      return undefined
    if (!/^(?:[0-9a-f]{2})+$/i.test(deps.macaroon)) return undefined
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    const source = new Map(row.inputs.map(({ txid, vout, value }) => [outpoint(txid, vout), BigInt(value)]))
    if (source.size !== row.inputs.length) return undefined
    const coins = row.inputs.map(({ txid, vout }) => ({ txid, vout }))
    const candidates = (await collectBatchRegistrations(deps.registrations, { containingInputs: coins })).filter(
      (registration) =>
        Number.isSafeInteger(registration.createdAt) &&
        registration.createdAt >= chargedAt * 1000 &&
        registration.createdAt < row.expiresAt * 1000 &&
        registration.createdAt < (row.updatedAt + 1) * 1000,
    )
    // Include nonfailed registrations in the ambiguity check. A round failure event may include requeued intents.
    if (candidates.length !== 1) return undefined
    const registration = candidates[0]!
    const { batchId: roundId, registrationId, proofTxId: proofTxid } = registration
    if (
      registration.state !== 'batch_failed' ||
      registration.cancellationReason !== reason ||
      registration.commitmentTransactionId !== undefined ||
      registration.partialForfeits.length !== 0 ||
      !Number.isSafeInteger(registration.updatedAt) ||
      registration.updatedAt < registration.createdAt ||
      registration.updatedAt >= (row.updatedAt + 1) * 1000 ||
      !roundId ||
      !uuid.test(roundId) ||
      !registrationId ||
      !uuid.test(registrationId) ||
      !txid.test(proofTxid)
    )
      return undefined

    const script = hex.encode(OutScript.encode(Address(ONCHAIN_NETWORKS[deps.network]).decode(row.deposit.destination)))
    const amount = BigInt(row.deposit.amountSats)
    const { registerProof, registerProofMessage } = registration
    if (!matchingProof(registerProof, registerProofMessage, proofTxid, source, script, amount)) return undefined

    const path = `v1/admin/round/${roundId}`
    const round = await readAdmin(base, path, deps.macaroon)
    if (
      round?.roundId !== roundId ||
      round.failed !== true ||
      round.ended === true ||
      (round.commitmentTxid !== undefined && round.commitmentTxid !== '') ||
      round.failReason !== reason
    )
      return undefined

    const payload = await readAdmin(base, `${path}/intents`, deps.macaroon)
    if (!Array.isArray(payload?.intents)) return undefined
    const members = payload.intents.map(object).filter((entry) => entry?.id === registrationId)
    if (members.length !== 1) return undefined
    const intent = object(members[0]?.intent)
    // Arkd re-encodes the PSBT. Match the transaction and request rather than the serialized bytes.
    if (
      typeof intent?.proof !== 'string' ||
      intent.message !== registerProofMessage ||
      !matchingProof(intent.proof, intent.message, proofTxid, source, script, amount)
    )
      return undefined

    return { kind: 'arkade-round-failed-before-commitment', roundId, registrationId, proofTxid }
  } catch {
    return undefined
  }
}
