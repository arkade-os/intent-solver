/**
 * The wallet-side echo check the receiver-paid E2E wraps its transport in. Unit-tested
 * here rather than in `test/e2e`, which the merge gate does not run.
 */
import { describe, expect, it } from 'vitest'
import type { RfqQuote } from '@arkade-os/swap/protocol'
import { receiverPaidTransport } from '../e2e/support/receiverPaidTransport.js'

const ASSET = `${'aa'.repeat(32)}0100`
const TAXI = { url: 'https://taxi.example', operatorKey: 'dd'.repeat(64 / 2) }

const descriptor = {
  assetId: ASSET,
  senderKey: 'ab'.repeat(32),
  quoteId: 'q-1',
  receiveAddress: 'tark1qreceive',
  physicalSats: 330n,
  loanSats: 330n,
  expiresAt: 1_600,
}

const carrier = (expiresAt: number) => ({
  mode: 'recycle_receiver',
  quote_id: descriptor.quoteId,
  taxi_url: TAXI.url,
  taxi_key: TAXI.operatorKey,
  physical_sats: '330',
  loan_sats: '330',
  receipt_sats: '0',
  service_fare_sats: '0',
  priced_sats: '0',
  expires_at: expiresAt,
})

const quote = (validUntil: number, termsExpireAt: number) =>
  ({
    v: 1,
    type: 'rfq_quote',
    rfq_id: 'a'.repeat(64),
    pair: `arkade:BTC->arkade:${ASSET}`,
    from_amount: '1000',
    to_amount: '10',
    solver_pubkey: 'cc'.repeat(32),
    valid_until: validUntil,
    profile: { carrier: carrier(termsExpireAt) },
  }) as unknown as RfqQuote

const assertQuote = (validUntil: number, termsExpireAt: number) =>
  receiverPaidTransport(
    { status: async () => undefined, close: async () => undefined, requestQuote: async () => quote(0, 0) } as never,
    descriptor as never,
    TAXI,
    { toString: () => ASSET } as never,
    'http://operator.example',
    () => 1_000,
  ).assertQuote(quote(validUntil, termsExpireAt))

describe('the fill margin a receiver-paid quote must leave', () => {
  it('is measured from the carrier terms when they expire before the descriptor', () => {
    expect(() => assertQuote(1_490, 1_500)).toThrow('less than the fill margin')
  })

  it('is measured from the descriptor when it expires first', () => {
    expect(() => assertQuote(1_590, 1_600)).toThrow('less than the fill margin')
  })

  it('accepts a quote that leaves exactly the margin against either expiry', () => {
    expect(assertQuote(1_470, 1_500)).toMatchObject({ expiresAt: 1_500 })
    expect(assertQuote(1_570, 1_600)).toMatchObject({ expiresAt: 1_600 })
  })
})
