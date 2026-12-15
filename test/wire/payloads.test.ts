/**
 * `src/wire/payloads.ts` — what this service actually puts on the wire, and
 * what it deliberately leaves off.
 *
 * Both suites here exist for the same reason: the wire is the one surface a
 * client reads, and on both of these the type system has nothing to say. An
 * optional field is absent or present, and a `Record<string, …>` lookup misses
 * silently — neither fails to compile when it drifts.
 */

import { describe, it, expect } from 'vitest'
import {
  rfqBidPayload,
  RFQ_PAIR_SEND,
  RFQ_REFUSAL_REASONS,
  RFQ_REFUSAL_ERROR_CODE_VALUES,
  isRfqRefusalErrorCode,
  rfqRefusalPayload,
  toRfqReason,
} from '@arkade-os/solver-corridors/wire/payloads.js'
import type { QuoteRefusal as SendQuoteRefusal } from '@arkade-os/solver-corridors/send/orchestrator.js'
import type { QuoteRefusal as ReceiveQuoteRefusal } from '@arkade-os/solver-corridors/receive/orchestrator.js'
import type { QuoteRefusal as OnchainSendQuoteRefusal } from '@arkade-os/solver-corridors/send/onchainOrchestrator.js'
import type { EvmSendQuoteRefusal } from '@arkade-os/solver-corridors-evm/send/evmOrchestrator.js'
import type { EvmReceiveQuoteRefusal } from '@arkade-os/solver-corridors-evm/receive/evmOrchestrator.js'
import type { AssetRfqQuoteRefusal } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import type { RfqOpenPayload } from '@arkade-os/solver-core/core/rfqProtocol.js'
import { buildSolverCard } from '@arkade-os/solver-core/core/registryCard.js'

const OPEN_ID = 'b'.repeat(64)

describe('client-safe refusal details', () => {
  it('adds a stable code for a safe internal failure while retaining the coarse reason', () => {
    expect(rfqRefusalPayload(OPEN_ID, 'invalid_refund_address')).toEqual({
      v: 1,
      type: 'rfq_refusal',
      rfq_id: OPEN_ID,
      reason: 'unsupported_payload',
      error_code: 'invalid_refund_address',
      field: 'profile.refund_address',
    })
  })

  it('carries structured numeric context without free-form text', () => {
    expect(
      rfqRefusalPayload(OPEN_ID, 'unsupported_payload', {
        error_code: 'invoice_cltv_too_large',
        field: 'profile.invoice',
        actual: 624,
        limit: 288,
        unit: 'blocks',
      }),
    ).toMatchObject({ error_code: 'invoice_cltv_too_large', actual: 624, limit: 288, unit: 'blocks' })
  })

  it('keeps error codes closed and recognises every advertised member', () => {
    expect(new Set(RFQ_REFUSAL_ERROR_CODE_VALUES).size).toBe(RFQ_REFUSAL_ERROR_CODE_VALUES.length)
    for (const code of RFQ_REFUSAL_ERROR_CODE_VALUES) expect(isRfqRefusalErrorCode(code)).toBe(true)
    expect(isRfqRefusalErrorCode('backend_exception')).toBe(false)
  })

  it('treats a wrong-network invoice as a payload fault while retaining its diagnostic', () => {
    expect(rfqRefusalPayload(OPEN_ID, 'wrong_network')).toMatchObject({
      reason: 'unsupported_payload',
      error_code: 'invoice_wrong_network',
      field: 'profile.invoice',
    })
  })
})

/**
 * Every refusal a corridor's `quote()` can hand the ingress, listed once.
 *
 * The drift guard for `RFQ_REFUSAL_REASONS`, built the same way
 * `test/core/refusalReasons.test.ts` guards `REFUSAL_EXPLANATIONS` and for the
 * same reason: the map is `Record<string, …>` on purpose — it also accepts
 * legacy and core-gate names that belong to no corridor union — so the compiler
 * cannot check it against what the orchestrators return. An unmapped reason
 * takes the fallback and silently blames the client's payload.
 *
 * The aliases below are what keep this list honest. They are type-only, so they
 * cost nothing at runtime and fail `pnpm typecheck` the moment any corridor's
 * `QuoteRefusal` grows a member missing from the array — which is precisely how
 * `recourse_window_unservable` and `invalid_payout_address` went unnoticed.
 */
const QUOTE_REFUSALS = [
  'amount_out_of_range',
  'claim_window_too_short',
  'client_claim_window_too_short',
  'cltv_too_large',
  'contract_version_unsupported',
  'coupled_deadline_unsafe',
  'coupled_invoice_mismatch',
  'deadlines_cannot_be_ordered',
  'duplicate_swap',
  'evm_lock_expired',
  'evm_timeout_in_past',
  'evm_timeout_too_far_out',
  'exact_out_unsupported',
  'execution_unavailable',
  'fee_consumes_swap',
  'insufficient_float',
  'insufficient_inventory',
  'invalid_claim_packet',
  'invalid_evm_amount',
  'invalid_payout_address',
  'invalid_refund_address',
  'invoice_expired',
  'invoice_expires_too_soon',
  'payable_amount_unmatchable',
  'payout_below_dust',
  'price_unavailable',
  'provider_at_capacity',
  'rate_limited',
  'recourse_after_evm_timeout',
  'recourse_after_refund_deadline',
  'recourse_window_unservable',
  'unsupported_emulator_pubkey',
  'unsupported_pair',
  'unsupported_payload',
  'unsupported_token',
  'wrong_network',
  'zero_amount_invoice',
] as const

type Mapped<T extends (typeof QUOTE_REFUSALS)[number]> = T
type _SendMapped = Mapped<SendQuoteRefusal>
type _ReceiveMapped = Mapped<ReceiveQuoteRefusal>
type _OnchainSendMapped = Mapped<OnchainSendQuoteRefusal>
type _EvmSendMapped = Mapped<EvmSendQuoteRefusal>
type _EvmReceiveMapped = Mapped<EvmReceiveQuoteRefusal>
type _AssetMapped = Mapped<AssetRfqQuoteRefusal>

const open = (overrides: Partial<RfqOpenPayload> = {}): RfqOpenPayload => ({
  v: 1,
  type: 'rfq_open',
  open_id: OPEN_ID,
  pair: 'arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0',
  amount_side: 'to',
  amount: '100000000000000000001',
  bids_until: 1_800_000_005,
  ...overrides,
})

const card = {
  ...buildSolverCard({
    name: 'bidder',
    network: 'bitcoin',
    discoveryPubkey: 'c'.repeat(64),
    relays: ['wss://relay.example'],
    corridors: { [RFQ_PAIR_SEND]: { limits: { minSats: 1000, maxSats: 25_000 }, fee: { bps: 25, flatSats: 0 } } },
  }),
  sig: 'd'.repeat(128),
}

const bid = (overrides: Partial<Parameters<typeof rfqBidPayload>[1]> = {}) => ({
  from_amount: '100250000000000000001',
  to_amount: '100000000000000000001',
  valid_until: 1_800_000_900,
  card,
  ...overrides,
})

describe('rfqBidPayload', () => {
  it('carries the exact request correlation, atomic amounts, expiry and signed card', () => {
    expect(rfqBidPayload(open(), bid())).toEqual({
      v: 1,
      type: 'rfq_bid',
      open_id: OPEN_ID,
      pair: 'arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0',
      amount_side: 'to',
      from_amount: '100250000000000000001',
      to_amount: '100000000000000000001',
      valid_until: 1_800_000_900,
      card,
    })
  })

  it('echoes the selected exact amount side and directional canonical pair', () => {
    const request = open({
      open_id: 'e'.repeat(64),
      pair: 'bolt11:bitcoin/slip44:0->arkade:bitcoin/slip44:0',
      amount_side: 'from',
      amount: '100250000000000000001',
    })
    expect(rfqBidPayload(request, bid())).toMatchObject({
      open_id: request.open_id,
      pair: request.pair,
      amount_side: 'from',
      from_amount: request.amount,
    })
  })

  it('preserves the signed card and exact price strings through JSON serialization', () => {
    const payload = rfqBidPayload(open(), bid())
    expect(payload.card).toBe(card)
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload)
    expect(payload.card.sig).toBe('d'.repeat(128))
  })

  it('omits the old fee schedule, bounds and request-only fields', () => {
    const payload = rfqBidPayload(open(), bid())
    for (const field of ['fee_bps', 'fee_flat', 'min', 'max', 'amount', 'size_bucket', 'bids_until']) {
      expect(Object.hasOwn(payload, field)).toBe(false)
    }
  })

  it('keeps request correlation and allowed fields when a preview carries extra properties', () => {
    const preview = { ...bid(), v: 2, pair: 'unexpected', open_id: 'other', fee_bps: 0 }
    const payload = rfqBidPayload(open(), preview)
    expect(payload).toMatchObject({ v: 1, pair: open().pair, open_id: OPEN_ID })
    expect(Object.hasOwn(payload, 'fee_bps')).toBe(false)
  })
})

/**
 * `toRfqReason`, and specifically the claim that internal coupling reasons are
 * free to multiply.
 *
 * The send corridor refuses a coupling three different ways and names each one
 * separately, so a log says which gate fired. That is only harmless while all
 * three still leave the client with the answer they had before the names
 * existed. `RFQ_REFUSAL_REASONS` is a `Record<string, …>` with no
 * exhaustiveness check behind it, and an unmapped reason does not fail to
 * compile — it degrades to `unsupported_payload`, quietly telling the client
 * their payload was malformed when the truth is that the hash is taken.
 *
 * So the mapping is asserted rather than assumed.
 */
describe('toRfqReason', () => {
  it('folds every coupling refusal to the same answer as a plain duplicate', () => {
    // The internal names are ours. On the wire all three are one conflict:
    // the hash is spoken for, or the two legs cannot be served together.
    expect(toRfqReason('coupled_invoice_mismatch')).toBe('quote_conflict')
    expect(toRfqReason('coupled_deadline_unsafe')).toBe('quote_conflict')
    expect(toRfqReason('duplicate_swap')).toBe('quote_conflict')
  })

  it('degrades an unmapped reason rather than leaking it', () => {
    // The reason a missing entry is worth a test: this is silent, and it is
    // wrong in a direction that blames the client.
    expect(toRfqReason('some_future_internal_reason')).toBe('unsupported_payload')
  })

  it('does not blame the client for a corridor the deployment cannot serve', () => {
    // `recourse_window_unservable` is a property of the operator's Arkade exit
    // delay: no invoice can carry a final CLTV delta a stock payer will route.
    // Through the fallback it answered `unsupported_payload`, telling a client
    // with a perfectly good request to go fix its payload — and since the gate
    // fires before the hold invoice is minted, EVERY quote on the corridor got
    // that answer. `pricing_unavailable` is the closed set's nearest true
    // statement: no quote available, and the reason is ours.
    expect(toRfqReason('recourse_window_unservable')).toBe('pricing_unavailable')
  })

  it('answers an undecodable payout address exactly like an undecodable refund address', () => {
    // Same fault on the mirrored leg — the client named a destination we cannot
    // pay — so the two must not diverge just because one was mapped and the
    // other reached the same answer by falling through.
    expect(toRfqReason('invalid_payout_address')).toBe('unsupported_payload')
    expect(toRfqReason('invalid_refund_address')).toBe('unsupported_payload')
  })

  it('reports an invalid claim packet through the existing refusal reason', () => {
    expect(rfqRefusalPayload(undefined, 'invalid_claim_packet')).toEqual({
      v: 1,
      type: 'rfq_refusal',
      reason: 'unsupported_payload',
    })
  })

  it('retains the coarse reason for an invoice this rail cannot contain', () => {
    expect(toRfqReason('cltv_too_large')).toBe('unsupported_payload')
  })

  it('tells a client it may retry when the EVM payout cannot be prepared', () => {
    expect(toRfqReason('execution_unavailable')).toBe('pricing_unavailable')
  })

  it('maps every corridor refusal explicitly, never through the fallback', () => {
    // The fallback makes a missing entry indistinguishable from a deliberate
    // `unsupported_payload` at the call site, so behaviour alone cannot prove
    // the wiring. Assert the ENTRY exists; `QUOTE_REFUSALS` above is held
    // complete by the type aliases below.
    for (const reason of QUOTE_REFUSALS) {
      expect(Object.hasOwn(RFQ_REFUSAL_REASONS, reason), `${reason} has no explicit mapping`).toBe(true)
    }
  })
})
