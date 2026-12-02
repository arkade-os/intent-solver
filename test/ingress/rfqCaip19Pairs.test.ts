import { describe, expect, it } from 'vitest'
import type { CorridorSet } from '@arkade-os/solver-core/core/corridor.js'
import { resolveRfqPair, type RfqPairScope } from '@arkade-os/solver-core/core/rfqPairs.js'
import { respondToRfqRequest } from '@arkade-os/solver-transport/ingress/rfq.js'

const RFQ_ID = 'ab'.repeat(32)
const ASSET = 'cd'.repeat(34)
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const MAINNET: RfqPairScope = { network: 'bitcoin', evmChainId: 8453 }
const CAIP19_PAIR = 'arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0'
const SHORT_PAIR = 'arkade:BTC->lightning:BTC'

/** Settlement modules that record what they are handed and quote back for the pair they serve. */
const servedPairs = (...pairs: string[]) => {
  const seen: unknown[] = []
  const byPair = new Map(
    pairs.map((pair) => [
      pair,
      {
        descriptor: { pair },
        quote: async (payload: unknown) => {
          seen.push(payload)
          const quote = { v: 1, type: 'rfq_quote', rfq_id: RFQ_ID, pair, from_amount: 50_100, to_amount: 50_000 }
          return { kind: 'quote', payload: { ...quote, valid_until: 1_800_000_000 } }
        },
      },
    ]),
  )
  const set = { get: (pair: string) => byPair.get(pair), size: byPair.size, replace: () => {} }
  return { set: set as unknown as CorridorSet, seen }
}

const request = (pair: unknown, over: Record<string, unknown> = {}) => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: RFQ_ID,
  pair,
  amount_side: 'from',
  amount: '50100',
  ...over,
})

const ask = (set: CorridorSet, payload: unknown, pairScope: RfqPairScope | null = MAINNET) =>
  respondToRfqRequest(set, payload, { pairScope: pairScope ?? undefined })

describe('resolveRfqPair', () => {
  it.each([
    [CAIP19_PAIR, SHORT_PAIR],
    ['bitcoin:bitcoin/slip44:0->arkade:bitcoin/slip44:0', 'onchain:BTC->arkade:BTC'],
    [`arkade:bitcoin/asset:${ASSET}->arkade:bitcoin/slip44:0`, `arkade:${ASSET}->arkade:BTC`],
    [`eip155:8453/erc20:${USDC}->arkade:bitcoin/slip44:0`, `ethereum:${USDC}->arkade:BTC`],
  ])('maps %s to the short form %s', (pair, short) => {
    expect(resolveRfqPair(pair, MAINNET)).toBe(short)
  })

  it('uses coin type 1 on a test network', () => {
    expect(resolveRfqPair('arkade:mutinynet/slip44:1->bolt11:mutinynet/slip44:1', { network: 'mutinynet' })).toBe(
      SHORT_PAIR,
    )
  })

  it.each([
    ['another network', 'arkade:mutinynet/slip44:1->bolt11:mutinynet/slip44:1'],
    ['the test coin type on mainnet', 'arkade:bitcoin/slip44:1->bolt11:bitcoin/slip44:1'],
    ['another chain', `eip155:1/erc20:${USDC}->arkade:bitcoin/slip44:0`],
    ['a chain id with a leading zero', `eip155:08453/erc20:${USDC}->arkade:bitcoin/slip44:0`],
    ['a checksummed address', 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913->arkade:bitcoin/slip44:0'],
    ['a short-form leg beside a CAIP-19 one', 'arkade:BTC->bolt11:bitcoin/slip44:0'],
    ['the short form', SHORT_PAIR],
    ['three legs', `${CAIP19_PAIR}->bitcoin:bitcoin/slip44:0`],
  ])('resolves nothing for %s', (_why, pair) => {
    expect(resolveRfqPair(pair, MAINNET)).toBeUndefined()
  })

  it('resolves no eip155 leg without a chain id', () => {
    expect(resolveRfqPair(`eip155:8453/erc20:${USDC}->arkade:bitcoin/slip44:0`, { network: 'bitcoin' })).toBeUndefined()
  })
})

describe('a v: 1 rfq_request with a CAIP-19 pair', () => {
  it('reaches its settlement module in the short form, and is answered in its own spelling', async () => {
    const { set, seen } = servedPairs(SHORT_PAIR)
    const outcome = await ask(set, request(CAIP19_PAIR))
    expect(seen).toEqual([request(SHORT_PAIR)])
    expect(outcome).toEqual({
      kind: 'quote',
      payload: {
        ...{ v: 1, type: 'rfq_quote', rfq_id: RFQ_ID, pair: CAIP19_PAIR },
        ...{ from_amount: 50_100, to_amount: 50_000, valid_until: 1_800_000_000 },
      },
    })
  })

  it('reaches the same negotiation as the short form', async () => {
    const { set, seen } = servedPairs(SHORT_PAIR)
    await ask(set, request(CAIP19_PAIR))
    await ask(set, request(SHORT_PAIR))
    expect(seen[1]).toEqual(seen[0])
  })

  it.each([
    ['a pair it does not serve', request('bitcoin:bitcoin/slip44:0->arkade:bitcoin/slip44:0'), MAINNET],
    ['another network', request('arkade:mutinynet/slip44:1->bolt11:mutinynet/slip44:1'), MAINNET],
    ['a mixed spelling', request('arkade:BTC->bolt11:bitcoin/slip44:0'), MAINNET],
    ['any CAIP-19 pair, with no scope', request(CAIP19_PAIR), null],
  ])('refuses %s as unsupported_pair', async (_why, payload, scope) => {
    const { set, seen } = servedPairs(SHORT_PAIR)
    const outcome = await ask(set, payload, scope)
    expect(outcome.payload).toEqual({ v: 1, type: 'rfq_refusal', rfq_id: RFQ_ID, reason: 'unsupported_pair' })
    expect(seen).toEqual([])
  })

  it('throws rather than answer for a pair the client did not ask for', async () => {
    const { set } = servedPairs(SHORT_PAIR)
    const wrong = { kind: 'quote', payload: { v: 1, type: 'rfq_quote', pair: 'arkade:BTC->onchain:BTC' } }
    Object.assign(set.get(SHORT_PAIR)!, { quote: async () => wrong })
    await expect(ask(set, request(CAIP19_PAIR))).rejects.toThrow(/answered for arkade:BTC->onchain:BTC/)
  })

  it('leaves the short form as it was', async () => {
    const { set, seen } = servedPairs(SHORT_PAIR)
    const short = request(SHORT_PAIR, { amount: 50_100 })
    const outcome = await ask(set, short)
    expect(seen[0]).toBe(short)
    expect(outcome.payload).toMatchObject({ v: 1, pair: SHORT_PAIR, from_amount: 50_100, to_amount: 50_000 })
  })
})
