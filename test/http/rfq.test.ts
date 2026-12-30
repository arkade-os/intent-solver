/**
 * The RFQ family over HTTP, and its contract pinned by exact shape.
 *
 * Same discipline as contract.test.ts: these payloads are the protocol
 * (docs/rfq-protocol.md); a diff here is a protocol change and must be
 * versioned, not slipped.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import {
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_EVM_RECEIVE_V1,
  RFQ_EVM_SEND_V1,
  RFQ_LIGHTNING_RECEIVE_V2,
  RFQ_LIGHTNING_SEND_V2,
  RFQ_ONCHAIN_SEND_V2,
  RFQ_UNIFIED_HTLC_V1,
  RFQ_UNIFIED_HTLC_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { servedContractVersions } from '@arkade-os/solver-app/ops/corridorSet.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { SendSwapService, type ArkadeOps } from '@arkade-os/solver-corridors/send/orchestrator.js'
import { OnchainSendSwapService } from '@arkade-os/solver-corridors/send/onchainOrchestrator.js'
import { CovenantSwapScript } from '@arkade-os/solver-arkade/arkade/covenant.js'
import { SwapStore } from '@arkade-os/solver-corridors/db/swaps.js'
import { covenantScriptFromRow } from '@arkade-os/solver-arkade/arkade/covenantRow.js'
import { QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, RateLimiter } from '@arkade-os/solver-core/core/rateLimit.js'
import { OnchainSendSwapStore } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { ReceiveSwapStore } from '@arkade-os/solver-corridors/db/receiveSwaps.js'
import { FakeOnchainBackend } from '@arkade-os/solver-rails-fake/onchain/fake/backend.js'
import { forgeInvoice } from '@arkade-os/solver-rails-fake/ln/fake/bolt11.js'
import { ROUTE_CLTV_BUDGET_BLOCKS } from '@arkade-os/solver-core/core/send.js'
import type { RelayConnection, RelayEvent } from '@arkade-os/solver-transport/relay/connection.js'
import { buildAppFrom, relayIngressFrom } from '../support/transportFrom.js'

const INVOICE =
  'lnbc21u1pnk8larsp526g88ejh9ac0es9j6juxwenzdzvs6hcrphna5pp3jefpukmtk3hqpp5m206npk0fr6k45u8f90capqw48k3pzymlqhk0j98kyx4mz383pkqdz9235x2gr3w45kx6eqvfex7amwypnx77pqdf6k6urnyphhvetjyp6xsefqd3sh57fqv3hkwxqyp2xqcqz95rzjqv9ruzr6quwpsuwmyshlvenk0xm7djrtt8ugt2ja6cx3dkqtccdgvzzxeyqq28qqqqqqqqqqqqqqq9gq2y9qyysgqvu5k5w9q0xe62envhds058r9h8v5uak09hn3uzlw39sqkcuwh34j44gc53j6x6sg0u6yf6l0durxqqekytupxpf66zc7rc9cpav72ssqpcgv3p'
const PAYMENT_HASH = 'da9fa986cf48f56ad387495f8e840ea9ed10889bf82f67c8a7b10d5d8a27886c'
const INVOICE_TIMESTAMP = 1_734_606_755

const RFQ_ID = 'a1'.repeat(32)
const OTHER_RFQ_ID = 'b2'.repeat(32)
const PAIR = 'arkade:BTC->lightning:BTC'

const keyBytes = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
const key = (fill: number): string => hex.encode(keyBytes(fill))

const CLIENT_REFUND_PUBKEY = key(20)

const REFUND_ADDRESS = new CovenantSwapScript({
  receiver: keyBytes(5),
  server: keyBytes(3),
  preimageHash: new Uint8Array(20).fill(9),
  refundLocktime: 1_800_000_000,
  claimDelay: 4096,
  client: keyBytes(11),
  clientRefundDelay: 1024,
  refundWithoutServerDelay: 2048,
  nonInteractiveParameters: {
    emulatorPubkey: keyBytes(9),
    receiverPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(13)]),
    senderPkScript: Uint8Array.from([0x51, 0x20, ...keyBytes(5)]),
  },
})
  .address('ark', keyBytes(3))
  .encode()

/** A second, distinct mainnet invoice — a different payment hash for conflicts. */
const SECOND_INVOICE = forgeInvoice({
  network: 'bc',
  amountSats: 2_100,
  paymentHash: sha256(new Uint8Array(32).fill(7)),
  timestamp: INVOICE_TIMESTAMP,
  expirySeconds: 86_400,
})

const arkade: ArkadeOps = {
  providerPubkey: key(1),
  serverPubkey: key(3),
  emulatorPubkey: key(9),
  receiverPkScript: hex.encode(Uint8Array.from([0x51, 0x20, ...keyBytes(1)])),
  delays: { unilateralClaimDelay: 4096, unilateralRefundDelay: 4608, unilateralRefundWithoutReceiverDelay: 5120 },
  hrp: 'ark',
  findLockups: async () => [],
  lockupProvablySpent: async () => false,
  lockupSpendEvidence: async () => 'unspent' as const,
  claim: async () => 'claim-txid',
  refund: async () => 'refund-txid',
}

/** Enough of a lightning-receive quote to persist one; the corridor's own logic lives in its orchestrator tests. */
const receiveQuote = {
  id: 'receive-1',
  paymentHash: 'cc'.repeat(32),
  amountSats: 5_000,
  payoutSats: 4_950,
  invoice: 'lnbcrt50000n1...',
  invoiceExpiresAt: INVOICE_TIMESTAMP + 700,
  payoutAddress: 'tark1payoutexample',
  payoutPkScript: '11'.repeat(34),
  payoutPubkey: '22'.repeat(32),
  claimPacket: 'ZWFsZWQtY2lwaGVydGV4dA==',
  refundLocktime: INVOICE_TIMESTAMP + 7200,
  solverPubkey: '33'.repeat(32),
  serverPubkey: '44'.repeat(32),
  claimDelay: 512,
  refundDelay: 1024,
  refundWithoutReceiverDelay: 1536,
  emulatorPubkey: '55'.repeat(33),
  pkScript: '66'.repeat(34),
  lockupAddress: 'tark1lockupexample',
  solverRefundPkScript: '77'.repeat(34),
  nonInteractiveParameters: true,
}

let clock: number
let store: SwapStore
let service: SendSwapService
let onchainStore: OnchainSendSwapStore
let onchainService: OnchainSendSwapService
let quoteLimiter: RateLimiter
let app: ReturnType<typeof buildAppFrom>

const quoteApp = (versions: readonly string[] | null = null) =>
  buildAppFrom({
    service,
    store,
    onchainService,
    onchainStore,
    network: 'bitcoin',
    rfqContractVersions: servedContractVersions(versions, []),
  })

beforeEach(async () => {
  clock = INVOICE_TIMESTAMP + 100
  quoteLimiter = new RateLimiter(QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, () => clock)
  store = await SwapStore.open(':memory:', () => clock)
  service = new SendSwapService({
    store,
    ln: {
      routeCltvBudgetBlocks: ROUTE_CLTV_BUDGET_BLOCKS,
      enforcesRouteCltv: true,
      getBalance: async () => ({ availableSats: 1_000_000, incomingSats: 0 }),
      payInvoice: async () => ({ id: 'p', status: 'pending' as const }),
      getPayment: async () => ({ id: 'p', status: 'pending' as const }),
    },
    arkade,
    limits: { minSats: 500, maxSats: 10_000 },
    invoicePrefix: 'bc',
    maxExposedSats: 5_000,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
    now: () => clock,
  })
  onchainStore = await OnchainSendSwapStore.open(':memory:', () => clock)
  onchainService = new OnchainSendSwapService({
    store: onchainStore,
    onchain: new FakeOnchainBackend(),
    arkade,
    limits: { minSats: 500, maxSats: 10_000 },
    network: 'bitcoin',
    maxExposedSats: 5_000,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
    quoteLimiter,
    signer: { sign: async (tx) => tx }, // never invoked — no test in this suite drives refunding_onchain
    refundDestinationScript: Uint8Array.from([0x51, 0x20, ...new Uint8Array(32).fill(1)]),
    now: () => clock,
  })
  app = quoteApp()
})
afterEach(async () => {
  await store.close()
  await onchainStore.close()
})

const post = (payload: unknown) =>
  app.request('/v1/swap', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })

const rfqRequest = (over: Record<string, unknown> = {}) => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: RFQ_ID,
  pair: PAIR,
  amount_side: 'to',
  profile: { invoice: INVOICE, refund_address: REFUND_ADDRESS, client_refund_pubkey: CLIENT_REFUND_PUBKEY },
  ...over,
})

const bitcoinRequest = (payoutPkScript: string, version: string = RFQ_UNIFIED_HTLC_V2, maxFee = 500) =>
  rfqRequest({
    pair: 'arkade:BTC->onchain:BTC',
    contract_versions: [version],
    amount: '2100',
    profile: {
      payment_hash: 'dd'.repeat(32),
      payout_pubkey: CLIENT_REFUND_PUBKEY,
      refund_address: REFUND_ADDRESS,
      client_refund_pubkey: CLIENT_REFUND_PUBKEY,
      payout_pk_script: payoutPkScript,
      max_network_fee: String(maxFee),
    },
  })

const shapeOf = (payload: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(payload)
      .map(([k, v]) => [k, v === null ? 'null' : typeof v])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  )

describe('POST /v1/swap with rfq_request', () => {
  it('persists and restores a unified HTLC send', async () => {
    const request = rfqRequest({ contract_versions: [RFQ_UNIFIED_HTLC_V1] })
    const response = await post(request)
    expect(response.status).toBe(201)
    const quote = (await response.json()) as { profile: { lockup_address: string } }
    expect(quote).toMatchObject({ contract_version: RFQ_UNIFIED_HTLC_V1, profile: { amount: '2100' } })
    expect(quote.profile).not.toHaveProperty('emulator_pubkey')
    const row = await store.findByRfqId(RFQ_ID)
    expect(row).toMatchObject({ contractVersion: RFQ_UNIFIED_HTLC_V1, emulatorPubkey: null })
    const lockup = covenantScriptFromRow(row!)
    expect(lockup.address('ark', keyBytes(3)).encode()).toEqual(quote.profile.lockup_address)
    expect(lockup.arkadeTweaks('claim')).toHaveLength(2)
    expect(await (await post(request)).json()).toEqual(quote)
    expect(await (await post(rfqRequest())).json()).toMatchObject({
      type: 'rfq_refusal',
      reason: 'quote_conflict',
    })
  })

  it('does not substitute a baseline lockup when the request opts into UnifiedHTLC on the same invoice', async () => {
    expect((await post(rfqRequest())).status).toBe(201)
    const response = await post(rfqRequest({ contract_versions: [RFQ_UNIFIED_HTLC_V1] }))
    expect(await response.json()).toMatchObject({ type: 'rfq_refusal', reason: 'quote_conflict' })
  })

  it('refuses a wrong amount side or an emulator key on UnifiedHTLC', async () => {
    const request = rfqRequest({ contract_versions: [RFQ_UNIFIED_HTLC_V1] })
    const wrongSide = await post({ ...request, amount_side: 'from' })
    expect(wrongSide.status).toBe(400)
    expect(await wrongSide.json()).toMatchObject({
      reason: 'unsupported_payload',
      error_code: 'amount_side_unsupported',
      field: 'amount_side',
    })
    const emulator = await post({ ...request, profile: { ...request.profile, emulator_pubkey: key(9) } })
    expect(emulator.status).toBe(422)
    expect(await emulator.json()).toMatchObject({
      reason: 'unsupported_payload',
      error_code: 'unsupported_emulator_pubkey',
      field: 'profile.emulator_pubkey',
    })
    expect(await store.findByRfqId(RFQ_ID)).toBeNull()
  })

  it('quotes onchain UnifiedHTLC and still quotes the baseline', async () => {
    const profile = {
      payment_hash: 'dd'.repeat(32),
      payout_pubkey: CLIENT_REFUND_PUBKEY,
      refund_address: REFUND_ADDRESS,
      client_refund_pubkey: CLIENT_REFUND_PUBKEY,
    }
    const request = rfqRequest({
      pair: 'arkade:BTC->onchain:BTC',
      amount_side: 'from',
      amount: '2100',
      profile,
    })
    const l1 = { payout_pk_script: `5120${CLIENT_REFUND_PUBKEY}`, max_network_fee: '300' }
    const unversioned = await post({ ...request, profile: { ...profile, ...l1 } })
    expect(unversioned.status).toBe(400)
    const unified = await post({
      ...request,
      contract_versions: [RFQ_UNIFIED_HTLC_V1],
      profile: { ...profile, ...l1 },
    })
    const served = (await unified.json()) as { profile: { htlc_refund_delay: number; htlc_claim_delay: number } }
    expect(served).not.toHaveProperty('reason')
    expect(served).toMatchObject({
      contract_version: RFQ_UNIFIED_HTLC_V1,
      profile: { amount: '2100', max_network_fee: '300', htlc_refund_pk_script: expect.stringMatching(/^5120/) },
    })
    expect(served.profile.htlc_claim_delay).toBeGreaterThan(served.profile.htlc_refund_delay)
    expect(served.profile.htlc_refund_delay % 512).toBe(0)
    expect(await onchainStore.findByRfqId(RFQ_ID)).toMatchObject({
      emulatorPubkey: null,
      htlcRefundDelay: served.profile.htlc_refund_delay,
    })
    const response = await post({
      ...request,
      rfq_id: OTHER_RFQ_ID,
      profile: { ...profile, payment_hash: 'de'.repeat(32) },
    })
    expect(response.status).toBe(201)
    const quote = await response.json()
    expect(quote).toMatchObject({
      rfq_id: OTHER_RFQ_ID,
      from_amount: 2100,
      profile: { htlc_pubkey: expect.any(String), htlc_address: expect.any(String) },
    })
    expect(quote).not.toHaveProperty('contract_version')
    expect(quote).not.toHaveProperty('profile.amount')
  })

  it.each([
    ['P2WPKH', '0014' + 'ab'.repeat(20), 330],
    ['P2WSH', '0020' + key(8), 330],
    ['P2TR', '5120' + key(8), 330],
    ['P2PKH', '76a914' + 'ab'.repeat(20) + '88ac', 546],
    ['P2SH', 'a914' + 'ab'.repeat(20) + '87', 540],
  ])('quotes an external %s payout only at or above the v2 dust floor', async (_, script, floor) => {
    const maxFee = 2100 - floor
    const below = await post(bitcoinRequest(script, RFQ_UNIFIED_HTLC_V2, maxFee + 1))
    expect(below.status).toBe(422)
    expect(await below.json()).toMatchObject({ reason: 'pricing_unavailable' })
    expect(await onchainStore.findByRfqId(RFQ_ID)).toBeNull()
    const response = await post(bitcoinRequest(script, RFQ_UNIFIED_HTLC_V2, maxFee))
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      contract_version: 'unified-htlc-v2',
      profile: { max_network_fee: String(maxFee) },
    })
    expect(await onchainStore.findByRfqId(RFQ_ID)).toMatchObject({
      contractVersion: 'unified-htlc-v2',
      unifiedHtlc: { payoutPkScript: script, maxNetworkFeeSats: maxFee },
    })
  })

  it.each([RFQ_UNIFIED_HTLC_V1, RFQ_UNIFIED_HTLC_V2])(
    're-emits a live %s Bitcoin quote without extending it or accepting changed terms',
    async (version) => {
      const request = bitcoinRequest(
        version === RFQ_UNIFIED_HTLC_V1 ? '5120' + key(8) : '0014' + 'ab'.repeat(20),
        version,
      )
      const quoted = (await (await post(request)).json()) as { type: string; valid_until: number }
      expect(quoted.type).toBe('rfq_quote')
      clock += 30
      const retry = await post(request)
      expect(retry.status).toBe(201)
      expect(await retry.json()).toEqual(quoted)
      for (const change of [
        { amount: '2200' },
        { amount_side: 'from' },
        { profile: { ...request.profile, payout_pubkey: key(6) } },
        { profile: { ...request.profile, client_refund_pubkey: key(7) } },
        { profile: { ...request.profile, refund_address: 'invalid' } },
      ]) {
        expect(await (await post({ ...request, ...change })).json()).toMatchObject({ reason: 'quote_conflict' })
      }
      clock = quoted.valid_until
      expect(await (await post(request)).json()).toMatchObject({ reason: 'quote_conflict' })
    },
  )

  it('keeps a pre-upgrade Bitcoin quote intact when it lacks the original side and deadline', async () => {
    const insert = onchainStore.insertQuote.bind(onchainStore)
    vi.spyOn(onchainStore, 'insertQuote').mockImplementationOnce((record) => {
      if (record.unifiedHtlc) delete record.unifiedHtlc.quote
      return insert(record)
    })
    const request = bitcoinRequest('5120' + key(8), RFQ_UNIFIED_HTLC_V1)
    expect((await post(request)).status).toBe(201)
    const saved = await onchainStore.findByRfqId(RFQ_ID)
    expect(saved).toMatchObject({ state: 'quoted', contractVersion: RFQ_UNIFIED_HTLC_V1 })
    expect(saved!.unifiedHtlc).not.toHaveProperty('quote')

    clock += 30
    const freshId = { ...request, rfq_id: OTHER_RFQ_ID }
    for (const retry of [request, freshId]) {
      const response = await post(retry)
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ type: 'rfq_refusal', reason: 'quote_conflict' })
    }
    expect(await onchainStore.findByRfqId(RFQ_ID)).toEqual(saved)
    expect(await onchainStore.findByRfqId(OTHER_RFQ_ID)).toBeNull()

    const fresh = { ...freshId, profile: { ...request.profile, payment_hash: 'ee'.repeat(32) } }
    expect((await post(fresh)).status).toBe(201)
  })

  it('refuses to re-emit a funded Bitcoin quote', async () => {
    const request = bitcoinRequest('0014' + 'ab'.repeat(20))
    expect((await post(request)).status).toBe(201)
    const row = await onchainStore.findByRfqId(RFQ_ID)
    await onchainStore.transition(row!.id, 'quoted', 'funded', {})
    expect(await (await post(request)).json()).toMatchObject({ reason: 'quote_conflict' })
  })

  it('refuses a change of recipient, fee or contract version on the same onchain RFQ', async () => {
    const script = '5120' + key(8)
    expect((await post(bitcoinRequest(script))).status).toBe(201)
    for (const changed of [
      bitcoinRequest('0020' + key(8)),
      bitcoinRequest(script, RFQ_UNIFIED_HTLC_V2, 501),
      bitcoinRequest(script, RFQ_UNIFIED_HTLC_V1),
    ]) {
      expect(await (await post(changed)).json()).toMatchObject({ reason: 'quote_conflict' })
    }
  })

  it.each([RFQ_UNIFIED_HTLC_V1, RFQ_UNIFIED_HTLC_V2])(
    'rejects malformed %s scripts without suggesting another version or reserving the RFQ',
    async (version) => {
      const response = await post(bitcoinRequest('0014' + key(8), version))
      expect(response.status).toBe(400)
      const refusal = await response.json()
      expect(refusal).toMatchObject({ reason: 'unsupported_payload' })
      expect(refusal).not.toHaveProperty('error_code', 'payout_not_taproot')
      expect(await onchainStore.findByRfqId(RFQ_ID)).toBeNull()
    },
  )

  it('keeps Bitcoin payout v2 out of Lightning and respects a v1-only configuration', async () => {
    const unsupported = { reason: 'unsupported_payload', error_code: 'contract_version_unsupported' }
    expect(await (await post(rfqRequest({ contract_versions: [RFQ_UNIFIED_HTLC_V2] }))).json()).toMatchObject(
      unsupported,
    )
    app = quoteApp([RFQ_UNIFIED_HTLC_V1])
    const script = '0014' + 'aa'.repeat(20)
    expect(await (await post(bitcoinRequest(script))).json()).toMatchObject(unsupported)
    expect(await (await post(bitcoinRequest(script, RFQ_UNIFIED_HTLC_V1))).json()).toMatchObject({
      reason: 'unsupported_payload',
      error_code: 'payout_not_taproot',
      field: 'profile.payout_pk_script',
    })
    expect(await onchainStore.findByRfqId(RFQ_ID)).toBeNull()
  })

  it('disables new legacy quotes while retaining unified quotes and funded swap status', async () => {
    const baselineRequest = rfqRequest()
    const newRequest = {
      ...baselineRequest,
      rfq_id: OTHER_RFQ_ID,
      profile: { ...baselineRequest.profile, invoice: SECOND_INVOICE },
    }
    const onchainRequest = rfqRequest({
      pair: 'arkade:BTC->onchain:BTC',
      amount_side: 'from',
      amount: '2100',
      profile: {
        payment_hash: 'dd'.repeat(32),
        payout_pubkey: CLIENT_REFUND_PUBKEY,
        refund_address: REFUND_ADDRESS,
        client_refund_pubkey: CLIENT_REFUND_PUBKEY,
      },
    })

    for (const [request, version] of [
      [baselineRequest, RFQ_LIGHTNING_SEND_V2],
      [onchainRequest, RFQ_ONCHAIN_SEND_V2],
    ] as const) {
      const response = await post({ ...request, contract_versions: [version] })
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({ contract_version: version })
    }

    const legacySend = (await store.findByRfqId(RFQ_ID))!
    await store.transition(legacySend.id, 'quoted', 'funded', { lockup_value: 2100 })
    app = quoteApp([
      RFQ_UNIFIED_HTLC_V1,
      RFQ_ASSET_SWAP_DIRECTED_NONCE,
      RFQ_ASSET_SWAP_DIRECTED,
      RFQ_EVM_SEND_V1,
      RFQ_EVM_RECEIVE_V1,
    ])

    for (const [request, version] of [
      [newRequest, RFQ_LIGHTNING_SEND_V2],
      [{ ...onchainRequest, rfq_id: OTHER_RFQ_ID }, RFQ_ONCHAIN_SEND_V2],
    ] as const) {
      expect(await (await post(request)).json()).toMatchObject({ reason: 'unsupported_pair' })
      expect(await (await post({ ...request, contract_versions: [version] })).json()).toMatchObject({
        reason: 'unsupported_payload',
        error_code: 'contract_version_unsupported',
        field: 'contract_versions',
      })
    }
    expect(await store.findByRfqId(OTHER_RFQ_ID)).toBeNull()
    expect(await onchainStore.findByRfqId(OTHER_RFQ_ID)).toBeNull()
    expect(await (await app.request(`/v1/rfq/${RFQ_ID}`)).json()).toMatchObject({
      type: 'rfq_status',
      state: 'funded',
    })

    const unified = await post({ ...newRequest, contract_versions: [RFQ_UNIFIED_HTLC_V1] })
    expect(unified.status).toBe(201)
    expect(await unified.json()).toMatchObject({ contract_version: RFQ_UNIFIED_HTLC_V1 })
  })

  it('disables implicit and explicit legacy Lightning receive quotes', async () => {
    const request = rfqRequest({
      pair: 'lightning:BTC->arkade:BTC',
      amount: '4950',
      profile: {
        payment_hash: receiveQuote.paymentHash,
        payout_address: receiveQuote.payoutAddress,
        payout_pubkey: receiveQuote.payoutPubkey,
        claim_packet: receiveQuote.claimPacket,
      },
    })
    const receive = vi.fn().mockResolvedValue({
      accepted: true,
      validUntil: INVOICE_TIMESTAMP + 500,
      swap: receiveQuote,
    })
    const receiveStore = await ReceiveSwapStore.open(':memory:', () => clock)
    const receiveApp = (versions: readonly string[] | null) =>
      buildAppFrom({
        store,
        onchainStore,
        receiveStore,
        receiveService: { quote: receive } as never,
        network: 'bitcoin',
        rfqContractVersions: servedContractVersions(versions, []),
      })
    const explicit = { ...request, contract_versions: [RFQ_LIGHTNING_RECEIVE_V2] }
    try {
      app = receiveApp(null)
      const implicit = await post(request)
      expect(implicit.status).toBe(201)
      expect(await implicit.json()).not.toHaveProperty('contract_version')
      expect(await (await post(explicit)).json()).toMatchObject({ contract_version: RFQ_LIGHTNING_RECEIVE_V2 })

      app = receiveApp([RFQ_UNIFIED_HTLC_V1])
      expect(await (await post(request)).json()).toMatchObject({ reason: 'unsupported_pair' })
      expect(await (await post(explicit)).json()).toMatchObject({
        reason: 'unsupported_payload',
        error_code: 'contract_version_unsupported',
        field: 'contract_versions',
      })
      expect(receive).toHaveBeenCalledTimes(2)
    } finally {
      await receiveStore.close()
    }
  })

  it('quotes: binding fields top-level, compare-only fields in profile, exact key set', async () => {
    const res = await post(rfqRequest())
    expect(res.status).toBe(201)
    const quote = (await res.json()) as Record<string, unknown>
    expect(quote.type).toBe('rfq_quote')
    expect(quote.rfq_id).toBe(RFQ_ID)
    expect(quote.pair).toBe(PAIR)
    expect(quote.from_amount).toBe(2100)
    expect(quote.to_amount).toBe(2100)
    expect(quote.solver_pubkey).toBe(key(1))
    expect(typeof quote.refund_locktime).toBe('number')
    expect(typeof quote.valid_until).toBe('number')
    const profile = quote.profile as Record<string, unknown>
    expect(profile.payment_hash).toBe(PAYMENT_HASH)
    expect(profile.lockup_address).toMatch(/^ark1/)
    // Pinned: any new field is a protocol change.
    expect(shapeOf(quote)).toEqual({
      from_amount: 'number',
      pair: 'string',
      profile: 'object',
      refund_locktime: 'number',
      rfq_id: 'string',
      solver_pubkey: 'string',
      to_amount: 'number',
      type: 'string',
      v: 'number',
      valid_until: 'number',
    })
    expect(shapeOf(profile)).toEqual({
      lockup_address: 'string',
      payment_hash: 'string',
      receiver_pk_script: 'string',
      refund_without_receiver_delay: 'number',
    })
    // The row carries the correlation id.
    expect((await store.findByPaymentHash(PAYMENT_HASH))!.rfqId).toBe(RFQ_ID)
  })

  it('quotes a v: 1 request that names its pair with CAIP-19 ids, in the same spelling', async () => {
    const pair = 'arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0'
    const res = await post(rfqRequest({ pair }))
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ v: 1, type: 'rfq_quote', pair })
  })

  it('rejects unknown fields anywhere — envelope and profile — as unsupported_payload', async () => {
    for (const bad of [
      rfqRequest({ extra: true }),
      rfqRequest({ profile: { invoice: INVOICE, refund_address: REFUND_ADDRESS, extra: true } }),
      rfqRequest({ rfq_id: 'not-hex' }),
      rfqRequest({ v: 2 }),
    ]) {
      const res = await post(bad)
      expect(res.status).toBe(400)
      const refusal = (await res.json()) as Record<string, unknown>
      expect(refusal.type).toBe('rfq_refusal')
      expect(refusal.reason).toBe('unsupported_payload')
    }
  })

  it('refuses a pair it does not serve with unsupported_pair', async () => {
    const res = await post(rfqRequest({ pair: 'lightning:BTC->arkade:BTC' }))
    expect(res.status).toBe(400)
    expect(((await res.json()) as Record<string, unknown>).reason).toBe('unsupported_pair')
  })

  it('forces exact-out for the BOLT11 profile and cross-checks a supplied amount', async () => {
    const exactIn = await post(rfqRequest({ amount_side: 'from' }))
    expect(((await exactIn.json()) as Record<string, unknown>).reason).toBe('unsupported_payload')

    const mismatched = await post(rfqRequest({ amount: 2101 }))
    expect(((await mismatched.json()) as Record<string, unknown>).reason).toBe('unsupported_payload')

    const matched = await post(rfqRequest({ amount: 2100 }))
    expect(matched.status).toBe(201)
  })

  it('maps internal refusal reasons onto the closed RFQ set', async () => {
    // invoice_expires_too_soon → invoice_expired: jump the clock near expiry.
    clock = INVOICE_TIMESTAMP + 86_400 - 60
    const res = await post(rfqRequest())
    expect(res.status).toBe(422)
    expect(((await res.json()) as Record<string, unknown>).reason).toBe('invoice_expired')
  })

  it('re-emits the identical quote for a duplicate request — same rfq_id, same content', async () => {
    const first = (await (await post(rfqRequest())).json()) as Record<string, unknown>
    const again = await post(rfqRequest())
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual(first)
  })

  it('refuses a same-invoice retry carrying a DIFFERENT client_refund_pubkey as quote_conflict, not a stale re-emit', async () => {
    // The reference trader library generates a fresh client_refund_pubkey per
    // attempt (examples/lib/swap-client.mjs) — this is the ordinary shape of
    // a retry, not a contrived one. Re-emitting the first attempt's quote here
    // would hand the second attempt a lockup_address baked around a covenant
    // key it never supplied and cannot spend from.
    await post(rfqRequest())
    const res = await post(
      rfqRequest({
        rfq_id: OTHER_RFQ_ID,
        profile: { invoice: INVOICE, refund_address: REFUND_ADDRESS, client_refund_pubkey: key(21) },
      }),
    )
    expect(res.status).toBe(422)
    expect(((await res.json()) as Record<string, unknown>).reason).toBe('quote_conflict')
  })

  // REMOVED with the base three-leaf script: this covered a live row quoted
  // WITHOUT a client refund pubkey, which `rfqQuotePayload` could not re-emit
  // because it omits `receiver_pk_script` for such a row. No code path can
  // create one any more — the RFQ schema requires the key and the CLI
  // self-tests now generate one — so the fixture is unconstructable and the
  // test could only be made to "pass" by giving the row a key, which is the
  // opposite of what it asserted.

  it('refuses an rfq_id reused with different content as quote_conflict', async () => {
    await post(rfqRequest())
    const res = await post(
      rfqRequest({
        profile: {
          invoice: SECOND_INVOICE,
          refund_address: REFUND_ADDRESS,
          client_refund_pubkey: CLIENT_REFUND_PUBKEY,
        },
      }),
    )
    expect(res.status).toBe(422)
    expect(((await res.json()) as Record<string, unknown>).reason).toBe('quote_conflict')
  })

  it('refuses a duplicate for a funded swap — never a fundable-looking payload for a driven script', async () => {
    await post(rfqRequest())
    const row = (await store.findByPaymentHash(PAYMENT_HASH))!
    await store.transition(row.id, 'quoted', 'funded', { lockup_value: 2100 })
    const res = await post(rfqRequest())
    expect(res.status).toBe(422)
    expect(((await res.json()) as Record<string, unknown>).reason).toBe('quote_conflict')
  })

  it('never leaks a non-spec reason string onto the RFQ wire', async () => {
    const res = await post(
      rfqRequest({
        profile: {
          invoice: 'lnbc1notvalid',
          refund_address: REFUND_ADDRESS,
          client_refund_pubkey: CLIENT_REFUND_PUBKEY,
        },
      }),
    )
    expect(res.status).toBe(400)
    // The decoder's own reason ('malformed') stays internal; RFQ closes over it.
    expect(((await res.json()) as Record<string, unknown>).reason).toBe('unsupported_payload')
  })
})

describe('GET /v1/rfq/:rfqId', () => {
  it('reports the RFQ state vocabulary with receipts only in settled', async () => {
    await post(rfqRequest())
    let status = (await (await app.request(`/v1/rfq/${RFQ_ID}`)).json()) as Record<string, unknown>
    expect(status.type).toBe('rfq_status')
    expect(status.state).toBe('quoted')
    expect(shapeOf(status)).toEqual({
      profile: 'object',
      rfq_id: 'string',
      state: 'string',
      type: 'string',
      updated_at: 'number',
      v: 'number',
    })

    const row = (await store.findByPaymentHash(PAYMENT_HASH))!
    await store.transition(row.id, 'quoted', 'funded', { lockup_value: 2100 })
    await store.transition(row.id, 'funded', 'paying', { idempotency_key: 'k' })
    status = (await (await app.request(`/v1/rfq/${RFQ_ID}`)).json()) as Record<string, unknown>
    expect(status.state).toBe('filling')
    expect((status.profile as Record<string, unknown>).preimage).toBeUndefined()

    await store.transition(row.id, 'paying', 'paid', { payment_id: 'p' })
    await store.transition(row.id, 'paid', 'claiming', { preimage: 'aa'.repeat(32) })
    status = (await (await app.request(`/v1/rfq/${RFQ_ID}`)).json()) as Record<string, unknown>
    expect(status.state).toBe('filled')
    expect((status.profile as Record<string, unknown>).preimage).toBeUndefined()

    await store.transition(row.id, 'claiming', 'claimed', { claim_ark_txid: 'c' })
    status = (await (await app.request(`/v1/rfq/${RFQ_ID}`)).json()) as Record<string, unknown>
    expect(status.state).toBe('settled')
    const profile = status.profile as Record<string, unknown>
    expect(profile.preimage).toBe('aa'.repeat(32))
    expect(profile.claim_txid).toBe('c')
  })

  it('refines refused into expired for a quote that timed out', async () => {
    await post(rfqRequest())
    const row = (await store.findByPaymentHash(PAYMENT_HASH))!
    await store.fail(row.id, 'quoted', 'lockup timeout')
    const status = (await (await app.request(`/v1/rfq/${RFQ_ID}`)).json()) as Record<string, unknown>
    expect(status.state).toBe('expired')
  })

  it('refines refused into refunded once a refund outcome is recorded', async () => {
    await post(rfqRequest())
    const row = (await store.findByPaymentHash(PAYMENT_HASH))!
    await store.fail(row.id, 'quoted', 'lockup timeout with partial 100 sats')
    await store.patch(row.id, { refund_outcome: 'pushed', refund_ark_txid: 'r' })
    const status = (await (await app.request(`/v1/rfq/${RFQ_ID}`)).json()) as Record<string, unknown>
    expect(status.state).toBe('refunded')
    expect((status.profile as Record<string, unknown>).refund_txid).toBe('r')
  })

  it('rejects a malformed id and 404s an unknown one', async () => {
    expect((await app.request('/v1/rfq/nope')).status).toBe(400)
    expect((await app.request(`/v1/rfq/${OTHER_RFQ_ID}`)).status).toBe(404)
  })

  /**
   * The route is read-only, so a receive corridor answers from its STORE alone
   * — no service, which is also what a deployment that has since switched the
   * corridor off looks like.
   */
  it('answers for a lightning receive swap the send stores know nothing about', async () => {
    const receiveStore = await ReceiveSwapStore.open(':memory:', () => clock)
    try {
      await receiveStore.insertQuote({ ...receiveQuote, rfqId: OTHER_RFQ_ID })
      const withReceive = buildAppFrom({ store, onchainStore, receiveStore, network: 'bitcoin' })
      const res = await withReceive.request(`/v1/rfq/${OTHER_RFQ_ID}`)
      expect(res.status).toBe(200)
      const status = (await res.json()) as Record<string, unknown>
      expect(status.type).toBe('rfq_status')
      expect(status.state).toBe('quoted')
      expect((status.profile as Record<string, unknown>).lockup_address).toBe(receiveQuote.lockupAddress)
    } finally {
      await receiveStore.close()
    }
  })

  it('404s the same id when the receive store is not wired in', async () => {
    expect((await app.request(`/v1/rfq/${OTHER_RFQ_ID}`)).status).toBe(404)
  })
})

describe('quote admission control', () => {
  it('meters per clientKey and emits rate_limited from the closed set once the quota is spent', async () => {
    const keyed = buildAppFrom({
      service: new SendSwapService({
        store,
        ln: {
          routeCltvBudgetBlocks: ROUTE_CLTV_BUDGET_BLOCKS,
          enforcesRouteCltv: true,
          getBalance: async () => ({ availableSats: 1_000_000, incomingSats: 0 }),
          payInvoice: async () => ({ id: 'p', status: 'pending' as const }),
          getPayment: async () => ({ id: 'p', status: 'pending' as const }),
        },
        arkade,
        limits: { minSats: 500, maxSats: 10_000 },
        invoicePrefix: 'bc',
        maxExposedSats: 5_000,
        totalCommitted: () => store.committedSats(),
        admission: new AdmissionControl(),
        quoteLimiter,
        now: () => clock,
      }),
      store,
      onchainStore,
      onchainService,
      network: 'bitcoin',
      clientKey: () => 'ip:one-client',
    })
    // Distinct rfq_id AND payment hash per request — anything shared hits
    // quote_conflict before the quota is what answers. 500-sat invoices keep
    // the exposure cap from answering first either.
    const spamQuote = (n: number) =>
      keyed.request('/v1/swap', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          rfqRequest({
            rfq_id: hex.encode(sha256(new Uint8Array(32).fill(0x40 + n))),
            profile: {
              invoice: forgeInvoice({
                network: 'bc',
                amountSats: 500,
                paymentHash: sha256(new Uint8Array(32).fill(n)),
                timestamp: INVOICE_TIMESTAMP,
                expirySeconds: 86_400,
              }),
              refund_address: REFUND_ADDRESS,
              client_refund_pubkey: CLIENT_REFUND_PUBKEY,
            },
          }),
        ),
      })

    for (let i = 1; i <= QUOTE_RATE_LIMIT; i++) {
      expect((await spamQuote(i)).status).toBe(201)
      if (i === 1) {
        for (let retry = 0; retry < 8; retry++) expect((await spamQuote(1)).status).toBe(201)
      }
    }
    const refused = await spamQuote(QUOTE_RATE_LIMIT + 1)
    expect(refused.status).toBe(422)
    expect(((await refused.json()) as Record<string, unknown>).reason).toBe('rate_limited')
    expect((await spamQuote(1)).status).toBe(201)

    let deliver!: (event: RelayEvent) => void | Promise<void>
    let reply: unknown
    const connection: RelayConnection = {
      subscribe: async (_filter, handler) => {
        deliver = handler
        return { close: async () => {} }
      },
      publish: async (event) => {
        reply = event.payload
      },
      close: async () => {},
      isConnected: () => true,
    }
    const ingress = relayIngressFrom({ connection, providerPubkey: key(1), store, onchainStore, onchainService })
    const event: RelayEvent = {
      id: 'onchain-event',
      author: 'ip:one-client',
      createdAtMs: clock * 1000,
      payload: rfqRequest({
        rfq_id: OTHER_RFQ_ID,
        pair: 'arkade:BTC->onchain:BTC',
        amount_side: 'from',
        amount: 500,
        profile: {
          payment_hash: 'dd'.repeat(32),
          payout_pubkey: CLIENT_REFUND_PUBKEY,
          refund_address: REFUND_ADDRESS,
          client_refund_pubkey: CLIENT_REFUND_PUBKEY,
        },
      }),
    }
    await ingress.start()
    try {
      await deliver(event)
      expect(reply).toMatchObject({ type: 'rfq_refusal', reason: 'rate_limited' })
      await deliver({ ...event, author: 'another-client' })
      expect(reply).toMatchObject({ type: 'rfq_quote', rfq_id: OTHER_RFQ_ID })
    } finally {
      await ingress.stop()
    }
  })
})
