import { ArkAddress } from '@arkade-os/sdk'
import { describe, expect, it } from 'vitest'
import { hashlock } from '@arkade-os/solver/domain/solution/link.js'
import { Solution } from '@arkade-os/solver/domain/solution/solution.js'
import { value } from '@arkade-os/solver/domain/value.js'
import { intentOf, PAIRS, stateOf } from '@arkade-os/solver/interface/rfq/wire.js'
import { HASH, HOUR, SECRET, START } from './world.js'

// light-bolt11-decoder's own test invoice: 2000 sats.
const INVOICE =
  'lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567'
const INVOICE_HASH = 'f5636521e98000697a6700b979c288ddad56cb3995a2eb07550872c466ccc3e5'
const KEY = 'c3'.repeat(32)
const ADDRESS = new ArkAddress(Buffer.alloc(32, 0xaa), Buffer.from(KEY, 'hex'), 'tark').encode()
const pairOf = (pair: string) => PAIRS.find((each) => each.pair === pair)!
const request = (pair: string, profile: object, side = 'from', amount: string | null = '50000') => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: 'ab'.repeat(32),
  pair,
  amount_side: side,
  ...(amount === null ? {} : { amount }),
  profile,
})

describe('a request, as an intent', () => {
  it('pays an invoice exactly, refunding the client at its own Arkade key', () => {
    const send = pairOf('arkade:BTC->lightning:BTC')
    const profile = { invoice: INVOICE, refund_address: ADDRESS, client_refund_pubkey: KEY }
    expect(intentOf(send, request(send.pair, profile, 'to', null))).toMatchObject({
      intent: {
        gives: [value('arkade', 'BTC', 4_000n)],
        wants: [value('lightning', 'BTC', 2_000n)],
        details: { hash: INVOICE_HASH, from: { pubkey: `02${KEY}`, program: KEY }, exactOut: true },
      },
    })
    expect(intentOf(send, request(send.pair, profile, 'from'))).toEqual({ invalid: 'an invoice is exact out' })
    expect(intentOf(send, request(send.pair, profile, 'to', '2001'))).toEqual({
      invalid: 'the amount is the invoice amount',
    })
    expect(intentOf(send, request(send.pair, { ...profile, invoice: 'lnbc1nonsense' }, 'to'))).toEqual({
      invalid: 'not a BOLT11 invoice',
    })
  })

  it('pays out on L1 at the client key, and takes an L1 deposit refundable to it', () => {
    const out = pairOf('arkade:BTC->onchain:BTC')
    const profile = { payment_hash: HASH, payout_pubkey: KEY, refund_address: ADDRESS, client_refund_pubkey: KEY }
    expect(intentOf(out, request(out.pair, profile))).toMatchObject({
      intent: { gives: [value('arkade', 'BTC', 50_000n)], wants: [value('bitcoin', 'BTC', 1n)] },
    })
    const into = pairOf('onchain:BTC->arkade:BTC')
    expect(
      intentOf(
        into,
        request(into.pair, {
          payment_hash: HASH,
          payout_address: ADDRESS,
          payout_pubkey: KEY,
          client_refund_pubkey: KEY,
        }),
      ),
    ).toMatchObject({ intent: { details: { from: { pubkey: `02${KEY}`, program: KEY } } } })
    expect(intentOf(into, request(into.pair, { payment_hash: HASH, extra: 1 }))).toHaveProperty('invalid')
  })
})

describe('a solution, as an RFQ state', () => {
  const legs = [
    {
      id: 'in',
      direction: 'in' as const,
      value: value('lightning', 'BTC', 100n),
      serves: 'i',
      deadline: null,
      collectWindow: HOUR,
      contract: { definition: 't', arguments: { leg: 'in' } },
    },
    {
      id: 'out',
      direction: 'out' as const,
      value: value('arkade', 'BTC', 99n),
      serves: 'i',
      deadline: START + 2 * HOUR,
      contract: { definition: 't', arguments: { leg: 'out' } },
    },
  ]
  const committed = Solution.commit(
    { id: 'i', strategy: 't', intents: ['i'], link: hashlock(HASH), validUntil: START + HOUR, legs },
    START,
  )
  const locked = Solution.record(committed, 'in', { state: 'locked', units: 100n, deadline: START + 6 * HOUR }, START)

  it('follows the lifecycle, and calls a refund, an expiry and a halt by their names', () => {
    expect(stateOf(committed)).toBe('quoted')
    expect(stateOf(Solution.close(committed, 'expired'))).toBe('expired')
    expect(stateOf(locked)).toBe('funded')
    expect(stateOf(Solution.halt(locked, 'look'))).toBe('stuck')
    const refunded = Solution.record(Solution.close(locked, 'too_late'), 'in', { state: 'returned' }, START)
    expect(stateOf(refunded)).toBe('refunded')
    const claimed = Solution.record(
      Solution.record(
        Solution.begin(locked, 'out', 'open', START),
        'out',
        { state: 'released', secret: SECRET },
        START,
      ),
      'in',
      { state: 'released' },
      START,
    )
    expect(stateOf(claimed)).toBe('settled')
  })
})
