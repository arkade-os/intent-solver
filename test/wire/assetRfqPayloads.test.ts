/**
 * The wire contract for `arkade:<X>->arkade:<Y>` — the atomic class over RFQ,
 * `docs/rfq-protocol.md` § 7.2.
 *
 * Two things here are different from every other corridor's wire, and both are
 * spec text rather than taste:
 *
 * - There is NO `refund_locktime`. § 4.2 makes it "HTLC-class quotes only
 *   (absent for atomic class)", and § 7.2 gives the reason: neither the
 *   `fulfill` nor the `cancel` program carries a timelock, so there is no
 *   deadline to publish. Emitting one would describe a recourse path that does
 *   not exist.
 * - Amounts are § 2.1 canonical decimal STRINGS carried as bigints, not JSON
 *   numbers. An Arkade asset leg is 256-bit, and one whole unit of an
 *   18-decimal asset is a hundred times what a double represents exactly.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { valueImports } from '../support/importScan.js'
import {
  AssetRfqRequest,
  assetRfqCarrierChoice,
  assetRfqQuotePayload,
  assetRfqStatusPayload,
  assetRfqStateFromRow,
  assetRfqPairFor,
} from '@arkade-os/solver-corridors/wire/assetRfqPayloads.js'
import type { AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'

const ASSET_A = `${'aa'.repeat(32)}0100`
const RFQ_ID = 'a'.repeat(64)
const XONLY = 'b'.repeat(64)
const PK_SCRIPT = `5120${'c'.repeat(64)}` // 34 bytes: a P2TR scriptPubKey

const request = (over: Record<string, unknown> = {}, profileOver: Record<string, unknown> = {}) => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: RFQ_ID,
  pair: `arkade:BTC->arkade:${ASSET_A}`,
  amount_side: 'from',
  amount: '100000000',
  profile: { maker_pk_script: PK_SCRIPT, maker_public_key: XONLY, ...profileOver },
  ...over,
})

describe('AssetRfqRequest', () => {
  it('accepts a well-formed exact-in request', () => {
    const parsed = AssetRfqRequest.safeParse(request())
    expect(parsed.success).toBe(true)
    expect(parsed.data?.amount).toBe(100_000_000n)
  })

  it('carries an amount no double could hold, without rounding it', () => {
    const parsed = AssetRfqRequest.safeParse(request({ amount: '1000000000000000001' }))
    expect(parsed.data?.amount).toBe(1000000000000000001n)
  })

  it('accepts the longest pair the protocol admits', () => {
    // § 2: "A pair may therefore be as long as two full asset legs, which
    // implementations must accept." The pair is refused later, on its MEANING
    // (an asset on both legs cannot be an offer packet) — never here, as a
    // length fault, which would be an unreadable refusal.
    const long = `arkade:${ASSET_A}->arkade:${'bb'.repeat(32)}0000`
    expect(AssetRfqRequest.safeParse(request({ pair: long })).success).toBe(true)
  })

  it.each([
    ['a JSON-number amount, which cannot be checked lossless on an asset leg', { amount: 100000000 }],
    ['a missing amount', { amount: undefined }],
    ['an unknown envelope field', { nonce: 1 }],
    ['the wrong version', { v: 2 }],
    ['the wrong type', { type: 'rfq_open' }],
    ['a short rfq_id', { rfq_id: 'a'.repeat(63) }],
  ])('refuses %s', (_why, over) => {
    expect(AssetRfqRequest.safeParse(request(over)).success).toBe(false)
  })

  it.each([
    ['an unknown profile field', { extra: 1 }],
    ['a maker script that is not 34 bytes', { maker_pk_script: `5120${'c'.repeat(62)}` }],
    ['an upper-case maker script', { maker_pk_script: PK_SCRIPT.toUpperCase() }],
    ['a maker key that is not x-only', { maker_public_key: `02${XONLY}` }],
    ['a missing maker key', { maker_public_key: undefined }],
  ])('refuses %s', (_why, over) => {
    expect(AssetRfqRequest.safeParse(request({}, over)).success).toBe(false)
  })

  /**
   * Strictness is the § 1 rule for a DIRECTED request: "a directed request
   * containing unknown fields MUST be rejected with `unsupported_payload`". It
   * matters more here than elsewhere, because the two profile fields pin the
   * covenant — a client that misspells one and is quoted anyway funds an
   * address derived from a field the solver never read.
   */
  it('is strict at both levels, so a misspelled covenant field cannot be ignored', () => {
    expect(AssetRfqRequest.safeParse(request({}, { maker_pubkey: XONLY })).success).toBe(false)
  })

  it('leaves the profile alone when no carrier is named', () => {
    expect(AssetRfqRequest.parse(request()).profile).not.toHaveProperty('carrier')
  })

  it.each([
    [{ mode: 'purchase' }, { mode: 'purchase' }],
    [
      { mode: 'recycle_receiver', quote_id: 'q-1', taxi_url: 'https://taxi.example', taxi_key: XONLY },
      { mode: 'recycle_receiver', quoteId: 'q-1', taxiUrl: 'https://taxi.example', taxiKey: XONLY },
    ],
  ])('accepts the %o carrier and reads it in the internal spelling', (carrier, internal) => {
    const parsed = AssetRfqRequest.parse(request({}, { carrier }))
    expect(assetRfqCarrierChoice(parsed.profile)).toEqual(internal)
  })

  it.each([
    ['an unknown mode', { mode: 'fronted' }],
    ['purchase with a quote id, which authorizes no such quote', { mode: 'purchase', quote_id: 'q-1' }],
    ['the sender-paid recycle this solver no longer serves', { mode: 'recycle', quote_id: 'q-1' }],
    ['an unknown field beside the mode', { mode: 'purchase', price: '1' }],
    ['a bare string in place of the union', 'purchase'],
    ['recycle_receiver naming no taxi url', { mode: 'recycle_receiver', quote_id: 'q-1', taxi_key: XONLY }],
    [
      'recycle_receiver naming no quote',
      { mode: 'recycle_receiver', taxi_url: 'https://taxi.example', taxi_key: XONLY },
    ],
    [
      'recycle_receiver naming an empty quote',
      { mode: 'recycle_receiver', quote_id: '', taxi_url: 'https://taxi.example', taxi_key: XONLY },
    ],
    [
      'recycle_receiver naming an over-long quote',
      { mode: 'recycle_receiver', quote_id: 'q'.repeat(129), taxi_url: 'https://taxi.example', taxi_key: XONLY },
    ],
    [
      'recycle_receiver naming an upper-case taxi key',
      { mode: 'recycle_receiver', quote_id: 'q-1', taxi_url: 'https://taxi.example', taxi_key: XONLY.toUpperCase() },
    ],
  ])('refuses %s', (_why, carrier) => {
    expect(AssetRfqRequest.safeParse(request({}, { carrier })).success).toBe(false)
  })
})

const row = (over: Partial<AssetRfqSwapRow> = {}): AssetRfqSwapRow => ({
  id: 'swap-1',
  state: 'quoted',
  fillPhase: null,
  createdAt: 1_000,
  updatedAt: 1_000,
  rfqId: RFQ_ID,
  pair: `arkade:BTC->arkade:${ASSET_A}`,
  fromAssetId: null,
  fromAmount: 100_000_000n,
  fromDecimals: 8,
  fromFlatFee: 0n,
  toAssetId: ASSET_A,
  toAmount: 99_500_000_000n,
  toDecimals: 6,
  toSpread: 500_000_000n,
  makerPkScript: PK_SCRIPT,
  makerPublicKey: XONLY,
  offerPkScript: `5120${'d'.repeat(64)}`,
  offerAddress: 'ark1qoffer',
  solverPubkey: XONLY,
  validUntil: 2_000,
  depositTxid: null,
  depositVout: null,
  fillTxid: null,
  failureReason: null,
  // The market mark. Null here: this fixture is about the WIRE payload, which
  // carries none of it.
  quoteImpliedMantissa: null,
  quoteImpliedScale: null,
  quoteGivesBase: null,
  fillPriceMantissa: null,
  fillPriceScale: null,
  carrierTerms: null,
  contractVersion: null,
  emulatorPubkey: null,
  ...over,
})

describe('assetRfqQuotePayload', () => {
  it('resolves both amounts as canonical decimal strings', () => {
    const quote = assetRfqQuotePayload(row(), RFQ_ID, 0n)
    expect(quote).toMatchObject({
      v: 1,
      type: 'rfq_quote',
      rfq_id: RFQ_ID,
      from_amount: '100000000',
      to_amount: '99500000000',
      solver_pubkey: XONLY,
      valid_until: 2_000,
    })
  })

  /**
   * The absence that IS the contract. § 4.2: `refund_locktime` is present on
   * HTLC-class quotes and "absent for atomic class"; § 7.2 explains that
   * neither program carries a timelock, so there is no such deadline to name.
   * A client reading one here would size a recourse window against a number
   * describing nothing.
   */
  it('carries no refund_locktime, because this class has no timelock at all', () => {
    expect(assetRfqQuotePayload(row(), RFQ_ID, 0n)).not.toHaveProperty('refund_locktime')
  })

  it('publishes the offer address and script as the compare-only derivation', () => {
    // § 6: any contract identifier the solver sends is compare-only. The client
    // derives the same covenant from the quote's own amounts plus its own two
    // profile fields, and funds only its own derivation.
    const quote = assetRfqQuotePayload(row(), RFQ_ID, 0n) as { profile: Record<string, unknown> }
    expect(quote.profile).toMatchObject({
      offer_address: 'ark1qoffer',
      offer_pk_script: `5120${'d'.repeat(64)}`,
    })
  })

  it('echoes the pair it was quoted on', () => {
    expect(assetRfqQuotePayload(row(), RFQ_ID, 0n)).toMatchObject({ pair: `arkade:BTC->arkade:${ASSET_A}` })
  })

  it('echoes a carrier as decimal strings, expiring no later than the quote', () => {
    const terms = {
      mode: 'recycle_receiver' as const,
      quoteId: 'q-1',
      physicalSats: 330n,
      loanSats: 330n,
      receiptSats: 0n,
      serviceFareSats: 0n,
      pricedSats: 0n,
      expiresAt: 5_000,
      taxiUrl: 'https://taxi.example',
      taxiKey: XONLY,
    }
    const quote = assetRfqQuotePayload(row({ carrierTerms: terms }), RFQ_ID, 0n) as { profile: Record<string, unknown> }
    expect(quote.profile.carrier).toEqual({
      mode: 'recycle_receiver',
      quote_id: 'q-1',
      physical_sats: '330',
      loan_sats: '330',
      receipt_sats: '0',
      service_fare_sats: '0',
      priced_sats: '0',
      expires_at: 2_000,
      taxi_url: 'https://taxi.example',
      taxi_key: XONLY,
    })
  })

  it('echoes the Taxi expiry when the Taxi quote lapses before the row', () => {
    const terms = {
      mode: 'recycle_receiver' as const,
      quoteId: 'q-1',
      physicalSats: 330n,
      loanSats: 330n,
      receiptSats: 0n,
      serviceFareSats: 0n,
      pricedSats: 0n,
      expiresAt: 1_500,
      taxiUrl: 'https://taxi.example',
      taxiKey: XONLY,
    }
    const quote = assetRfqQuotePayload(row({ carrierTerms: terms }), RFQ_ID, 0n) as {
      profile: { carrier: { expires_at: number } }
    }
    expect(quote.profile.carrier.expires_at).toBe(1_500)
  })

  it('carries no carrier on a legacy quote, so its profile is unchanged', () => {
    const quote = assetRfqQuotePayload(row(), RFQ_ID, 0n) as { profile: Record<string, unknown> }
    expect(Object.keys(quote.profile)).toEqual(['offer_address', 'offer_pk_script'])
  })
})

describe('assetRfqStateFromRow — the § 8 vocabulary', () => {
  it.each([
    ['quoted', 'quoted'],
    ['funded', 'funded'],
    ['filling', 'filling'],
    ['filled', 'settled'],
    ['refused', 'refused'],
    ['stuck', 'stuck'],
  ] as const)('maps %s to %s', (state, expected) => {
    expect(assetRfqStateFromRow(row({ state }))).toBe(expected)
  })

  /**
   * `filled` is `settled`, not `filled`, and that is the one mapping worth
   * arguing. § 7.2's `fulfill` pays the client and takes the deposit in ONE
   * transaction, so there is no interval where the outbound fill has landed and
   * the solver is still collecting — the state § 8 reserves `filled` for. When
   * that transaction confirms, both sides are done.
   */
  it('treats a confirmed fill as settled rather than as collection in progress', () => {
    expect(assetRfqStateFromRow(row({ state: 'filled' }))).toBe('settled')
  })

  it('reports a stuck row that carries a proven fill as settled', () => {
    expect(assetRfqStateFromRow(row({ state: 'stuck', fillTxid: 'ff'.repeat(32) }))).toBe('settled')
  })
})

describe('assetRfqStatusPayload', () => {
  it('reports the state and the offer address', () => {
    expect(assetRfqStatusPayload(row(), RFQ_ID)).toMatchObject({
      v: 1,
      type: 'rfq_status',
      rfq_id: RFQ_ID,
      state: 'quoted',
      updated_at: 1_000,
      profile: { offer_address: 'ark1qoffer' },
    })
  })

  it('publishes the fill txid once there is one — the receipt this class has', () => {
    const status = assetRfqStatusPayload(row({ state: 'filled', fillTxid: 'ff'.repeat(32) }), RFQ_ID) as {
      profile: Record<string, unknown>
    }
    expect(status.profile.fill_txid).toBe('ff'.repeat(32))
  })

  it('omits the fill txid while there is none, rather than sending null', () => {
    const status = assetRfqStatusPayload(row(), RFQ_ID) as { profile: Record<string, unknown> }
    expect(status.profile).not.toHaveProperty('fill_txid')
  })

  it('carries the failure reason on a refused row', () => {
    const status = assetRfqStatusPayload(row({ state: 'refused', failureReason: 'quote expired' }), RFQ_ID) as {
      profile: Record<string, unknown>
    }
    expect(status.profile.failure_reason).toBe('quote expired')
  })

  it('distinguishes a stopped funded fill from an unfunded refusal without interpreting the reason', () => {
    const refused = row({ state: 'refused', failureReason: 'operator stop' })
    const funded = { ...refused, depositTxid: '12'.repeat(32), depositVout: 0 }
    const status = assetRfqStatusPayload(funded, RFQ_ID)
    expect(status).toMatchObject({
      state: 'stuck',
      profile: { recovery: 'check_deposit', failure_reason: refused.failureReason },
    })
    expect(status.profile).not.toHaveProperty('fill_txid')
    const neverFunded = assetRfqStatusPayload(refused, RFQ_ID)
    expect(neverFunded.state).toBe('refused')
    expect(neverFunded.profile).not.toHaveProperty('recovery')
    for (const state of ['funded', 'filling', 'stuck'] as const) {
      expect(assetRfqStatusPayload({ ...funded, state }, RFQ_ID).profile).not.toHaveProperty('recovery')
    }
  })
})

describe('assetRfqPairFor', () => {
  it('spells a BTC leg as the ticker and an asset leg as its id', () => {
    expect(assetRfqPairFor(null, ASSET_A)).toBe(`arkade:BTC->arkade:${ASSET_A}`)
    expect(assetRfqPairFor(ASSET_A, null)).toBe(`arkade:${ASSET_A}->arkade:BTC`)
  })
})

describe('the RFQ wire module', () => {
  const source = (path: string) =>
    readFileSync(fileURLToPath(new URL(`../../packages/solver-corridors/src/${path}`, import.meta.url)), 'utf8')

  it('value-imports no store, so parsing an RFQ loads no SQLite binding', () => {
    const imports = valueImports(source('wire/assetRfqPayloads.ts'))
    const fromDb = imports.filter((specifier) => /^(?:\.\.|@arkade-os\/solver-corridors)\/db\//.test(specifier))
    expect(fromDb).toEqual([])
    expect(imports).toContain('@arkade-taxi/client/fills/storage')
    expect(imports).not.toContain('@arkade-taxi/client/fills')
  })
})
