// The wallet-side echo check the receiver-paid E2E wraps its transport in; here, not in
// `test/e2e`, which the merge gate does not run.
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
  it("accepts the solver's wire shape, whose carrier expiry equals valid_until", () => {
    expect(assertQuote(1_570, 1_570)).toMatchObject({ expiresAt: 1_570 })
  })

  it('refuses a quote that leaves the Taxi less than the margin before its quote expires', () => {
    expect(() => assertQuote(1_571, 1_571)).toThrow('less than the fill margin')
  })
})
