import { pageResult, Proof, type BatchRegistration } from '@arkade-os/sdk'
import type { RebalanceTransfer } from '@arkade-os/solver-core/ports/rebalance.js'
import { ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { base64, hex } from '@scure/base'
import { p2tr, SigHash } from '@scure/btc-signer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { proveRebalanceFailedSend } from '../../packages/solver-app/src/ops/rebalanceFailedSendProof.js'

const roundId = 'c0bf70c6-33e9-450d-8fe0-f2a31b794c1d'
const registrationId = '652d2345-af0e-42eb-8eec-a79668b8410d'
const otherId = '44194d54-74da-4a05-8cb1-75b974d3d926'
const reason =
  'INTERNAL_ERROR (0): failed to create commitment tx: rpc error: code = Unknown desc = no coin selection possible'
const now = 1_798_500_000
const input = { txid: '053413701cf8984ac80ec4c83b73d4405fb0cab1d0ddab23c6dc790af0834887', vout: 2, value: 110_000 }
const internalKey = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
const privateKey = hex.decode(`${'00'.repeat(31)}01`)
const destination = p2tr(internalKey, undefined, ONCHAIN_NETWORKS.bitcoin)
const deposit = {
  kind: 'onchain' as const,
  destination: destination.address,
  amountSats: 101_000,
  netSats: 100_000,
  feeSats: 1_000,
}
const row: RebalanceTransfer = {
  id: 'refill',
  requestKey: 'key',
  origin: 'manual',
  poolId: 'target',
  netSats: 100_000,
  debitSats: 103_000,
  feeSats: 3_000,
  policyRevision: 'policy',
  createdAt: now - 60,
  chargedAt: now,
  expiresAt: now + 60,
  updatedAt: now + 75,
  state: 'needs_reconciliation',
  deposit,
  inputs: [input],
  submissionError: reason,
}

const message: Proof.RegisterMessage = {
  type: 'register',
  onchain_output_indexes: [0],
  valid_at: 0,
  expire_at: 0,
  cosigners_public_keys: [],
}
const createProof = (source = input, amount = deposit.amountSats) => {
  const tx = Proof.create(
    message,
    [
      {
        txid: hex.decode(source.txid),
        index: source.vout,
        tapInternalKey: internalKey,
        witnessUtxo: { script: destination.script, amount: BigInt(source.value) },
      },
    ],
    [{ script: destination.script, amount: BigInt(amount) }],
  )
  tx.sign(privateKey, [SigHash.ALL])
  return tx
}

const fixture = () => {
  const tx = createProof()
  const registration: BatchRegistration = {
    proofTxId: tx.id,
    registrationId,
    batchId: roundId,
    state: 'batch_failed',
    createdAt: now * 1000 + 500,
    updatedAt: (now + 74) * 1000 + 999,
    registerProof: base64.encode(tx.toPSBT()),
    registerProofMessage: Proof.encodeMessage(message),
    deleteProof: '',
    deleteProofMessage: '',
    cancellationReason: reason,
    partialForfeits: [],
    proofInputs: [{ txid: input.txid, vout: input.vout }],
  }
  const member = {
    id: registrationId,
    intent: { proof: base64.encode(tx.toPSBT(2)), message: registration.registerProofMessage },
  }
  const round = { roundId, failed: true, failReason: reason }
  const fetchMock = vi.fn(async () => Response.json({} as unknown))
  const setResponses = (roundData: unknown = round, intents: unknown = [member]) => {
    fetchMock.mockReset()
    fetchMock.mockResolvedValueOnce(Response.json(roundData)).mockResolvedValueOnce(Response.json({ intents }))
  }
  setResponses()
  vi.stubGlobal('fetch', fetchMock)
  const registrations = vi.fn(async () => pageResult([registration], 25, (r) => r.proofTxId))
  const deps = {
    registrations: { getBatchRegistrationsPage: registrations },
    network: 'bitcoin' as const,
    adminUrl: 'https://arkd-admin.example/arkd',
    macaroon: 'abbacd',
  }
  return { registration, registrations, member, round, fetchMock, setResponses, deps }
}

afterEach(() => vi.unstubAllGlobals())

describe('rebalance failed-send proof', () => {
  it('joins the exact wallet attempt to authenticated confirmed round membership with no commitment', async () => {
    const { deps, registration, member, fetchMock, registrations } = fixture()

    expect(member.intent.proof).not.toBe(registration.registerProof)
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toEqual({
      kind: 'arkade-round-failed-before-commitment',
      proofTxid: registration.proofTxId,
      registrationId,
      roundId,
    })
    expect(registrations).toHaveBeenCalledWith({ containingInputs: registration.proofInputs }, expect.anything())
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL(`https://arkd-admin.example/arkd/v1/admin/round/${roundId}`),
      expect.objectContaining({ headers: { 'X-Macaroon': deps.macaroon }, redirect: 'error' }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL(`https://arkd-admin.example/arkd/v1/admin/round/${roundId}/intents`),
      expect.anything(),
    )
  })

  it.each([
    ['round did not include this intent', { id: otherId }],
    ['round membership is malformed', { intent: {} }],
  ])('refuses when %s', async (_label, patch) => {
    const { deps, member, setResponses } = fixture()
    setResponses(undefined, [{ ...member, ...patch }])
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toBeUndefined()
  })

  it('refuses another proof transaction for the same registration ID and register message', async () => {
    const { deps, member, setResponses } = fixture()
    const proof = base64.encode(createProof(input, 20).toPSBT())
    setResponses(undefined, [{ ...member, intent: { ...member.intent, proof } }])
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toBeUndefined()
  })

  it.each([
    { roundId: otherId },
    { failed: false },
    { commitmentTxid: 'f'.repeat(64) },
    { failReason: 'failed to finalize commitment transaction' },
  ])('refuses an inconclusive round %s', async (patch) => {
    const { deps, round, setResponses, fetchMock } = fixture()
    setResponses({ ...round, ...patch })
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses another overlapping registration regardless of its state', async () => {
    const { deps, registration, registrations, fetchMock } = fixture()
    const extra = { ...registration, state: 'waiting_for_batch' as const, proofTxId: 'e'.repeat(64) }
    registrations.mockResolvedValueOnce(pageResult([registration, extra], 25, (r) => r.proofTxId))
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses registrations begun after the quote expired even if a later status refresh updated the row', async () => {
    const { deps, registration, fetchMock } = fixture()
    registration.createdAt = row.expiresAt * 1000
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a mismatch between the signed input amount and the approved selection', async () => {
    const { deps, fetchMock } = fixture()
    await expect(
      proveRebalanceFailedSend({ ...row, inputs: [{ ...input, value: input.value - 1 }] }, deps),
    ).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the send unresolved if either administrative read fails', async () => {
    const { deps, round, fetchMock } = fixture()
    fetchMock.mockReset().mockResolvedValueOnce(Response.json(round)).mockRejectedValueOnce(new Error('timeout'))
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toBeUndefined()

    fetchMock.mockReset().mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(proveRebalanceFailedSend(row, deps)).resolves.toBeUndefined()
  })
})
