import { describe, expect, it } from 'vitest'
import type { CorridorReaderSet, CorridorSet } from '@arkade-os/solver-core/core/corridor.js'
import { resolveRfqPair, type RfqPairScope } from '@arkade-os/solver-core/core/rfqPairs.js'
import { inRequestVersion, respondToRfqRequest, respondToRfqStatus } from '@arkade-os/solver-transport/ingress/rfq.js'

const RFQ_ID = 'ab'.repeat(32)
const ASSET = 'cd'.repeat(34)
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const MAINNET: RfqPairScope = { network: 'bitcoin', evmChainId: 8453 }
const CANONICAL = 'arkade:bitcoin/slip44:0->bolt11:bitcoin/slip44:0'
const V1_PAIR = 'arkade:BTC->lightning:BTC'

/** Settlement modules that record what they are handed and quote back in `v: 1`, amounts as JSON numbers. */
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
  v: 2,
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
    [CANONICAL, V1_PAIR],
    ['bitcoin:bitcoin/slip44:0->arkade:bitcoin/slip44:0', 'onchain:BTC->arkade:BTC'],
    [`arkade:bitcoin/asset:${ASSET}->arkade:bitcoin/slip44:0`, `arkade:${ASSET}->arkade:BTC`],
    [`eip155:8453/erc20:${USDC}->arkade:bitcoin/slip44:0`, `ethereum:${USDC}->arkade:BTC`],
  ])('maps %s to the v: 1 pair %s', (pair, v1) => {
    expect(resolveRfqPair(pair, MAINNET)).toEqual({ canonical: pair, v1 })
  })

  it.each([
    [V1_PAIR, CANONICAL],
    ['onchain:BTC->arkade:bitcoin/slip44:0', 'bitcoin:bitcoin/slip44:0->arkade:bitcoin/slip44:0'],
    [`arkade:${ASSET}->arkade:BTC`, `arkade:bitcoin/asset:${ASSET}->arkade:bitcoin/slip44:0`],
  ])('spells out the aliases in %s', (pair, canonical) => {
    expect(resolveRfqPair(pair, MAINNET)?.canonical).toBe(canonical)
  })

  it('uses coin type 1 on a test network', () => {
    expect(resolveRfqPair(V1_PAIR, { network: 'mutinynet' })).toEqual({
      canonical: 'arkade:mutinynet/slip44:1->bolt11:mutinynet/slip44:1',
      v1: V1_PAIR,
    })
  })

  it.each([
    ['another network', 'arkade:mutinynet/slip44:1->bolt11:mutinynet/slip44:1'],
    ['the test coin type on mainnet', 'arkade:bitcoin/slip44:1->bolt11:bitcoin/slip44:1'],
    ['another chain', `eip155:1/erc20:${USDC}->arkade:bitcoin/slip44:0`],
    ['a chain id with a leading zero', `eip155:08453/erc20:${USDC}->arkade:bitcoin/slip44:0`],
    ['a checksummed address', 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913->arkade:BTC'],
    ['an ethereum leg, which is no alias', `ethereum:${USDC}->arkade:BTC`],
    ['a ticker other than BTC', 'arkade:USDT->arkade:BTC'],
    ['three legs', 'arkade:BTC->lightning:BTC->onchain:BTC'],
  ])('resolves nothing for %s', (_why, pair) => {
    expect(resolveRfqPair(pair, MAINNET)).toBeUndefined()
  })

  it('resolves no eip155 leg without a chain id', () => {
    expect(resolveRfqPair(`eip155:8453/erc20:${USDC}->arkade:BTC`, { network: 'bitcoin' })).toBeUndefined()
  })
})

describe('a v: 2 rfq_request', () => {
  it('reaches its settlement module as a v: 1 request, and is answered in v: 2', async () => {
    const { set, seen } = servedPairs(V1_PAIR)
    const outcome = await ask(set, request(CANONICAL))
    expect(seen).toEqual([request(V1_PAIR, { v: 1 })])
    expect(outcome).toEqual({
      kind: 'quote',
      payload: {
        ...{ v: 2, type: 'rfq_quote', rfq_id: RFQ_ID, pair: CANONICAL },
        ...{ from_amount: '50100', to_amount: '50000', valid_until: 1_800_000_000 },
      },
    })
  })

  it('treats an alias spelling as the same request', async () => {
    const { set, seen } = servedPairs(V1_PAIR)
    const canonical = await ask(set, request(CANONICAL))
    const alias = await ask(set, request('arkade:BTC->bolt11:bitcoin/slip44:0'))
    expect(seen[1]).toEqual(seen[0])
    expect(alias).toEqual(canonical)
  })

  it.each([
    [
      'a pair it does not serve',
      request('bitcoin:bitcoin/slip44:0->arkade:bitcoin/slip44:0'),
      MAINNET,
      'unsupported_pair',
    ],
    ['another network', request('arkade:mutinynet/slip44:1->bolt11:mutinynet/slip44:1'), MAINNET, 'unsupported_pair'],
    ['any pair, with no scope', request(CANONICAL), null, 'unsupported_pair'],
    ['no pair', request(undefined), MAINNET, 'unsupported_payload'],
    ['a JSON-number amount', request(CANONICAL, { amount: 50_100 }), MAINNET, 'unsupported_payload'],
  ])('refuses %s in v: 2', async (_why, payload, scope, reason) => {
    const { set, seen } = servedPairs(V1_PAIR)
    const outcome = await ask(set, payload, scope)
    expect(outcome.payload).toEqual({ v: 2, type: 'rfq_refusal', rfq_id: RFQ_ID, reason })
    expect(seen).toEqual([])
  })

  it('throws rather than answer for a pair the client did not ask for', async () => {
    const { set } = servedPairs(V1_PAIR)
    const wrong = { kind: 'quote', payload: { v: 1, type: 'rfq_quote', pair: 'arkade:BTC->onchain:BTC' } }
    Object.assign(set.get(V1_PAIR)!, { quote: async () => wrong })
    await expect(ask(set, request(CANONICAL))).rejects.toThrow(/answered for arkade:BTC->onchain:BTC/)
  })

  it('leaves v: 1 as it was', async () => {
    const { set, seen } = servedPairs(V1_PAIR)
    const v1 = request(V1_PAIR, { v: 1, amount: 50_100 })
    const outcome = await ask(set, v1)
    expect(seen[0]).toBe(v1)
    expect(outcome.payload).toMatchObject({ v: 1, pair: V1_PAIR, from_amount: 50_100, to_amount: 50_000 })
  })

  it('puts a fallback refusal in the request’s version', () => {
    const refusal = { v: 1, type: 'rfq_refusal', reason: 'pricing_unavailable' }
    expect(inRequestVersion(request(CANONICAL), refusal)).toEqual({ ...refusal, v: 2 })
    expect(inRequestVersion(request(V1_PAIR, { v: 1 }), refusal)).toBe(refusal)
  })
})

describe('a v: 2 rfq_status_request', () => {
  const readers = (status: Record<string, unknown> | null) =>
    [{ statusFor: async () => status }] as unknown as CorridorReaderSet
  const statusRequest = { v: 2, type: 'rfq_status_request', rfq_id: RFQ_ID }

  it('is answered in v: 2', async () => {
    const outcome = await respondToRfqStatus(
      readers({ v: 1, type: 'rfq_status', rfq_id: RFQ_ID, state: 'quoted' }),
      statusRequest,
    )
    expect(outcome).toEqual({ kind: 'status', payload: { v: 2, type: 'rfq_status', rfq_id: RFQ_ID, state: 'quoted' } })
  })

  it('refuses an unknown rfq_id in v: 2', async () => {
    const outcome = await respondToRfqStatus(readers(null), statusRequest)
    expect(outcome.kind).toBe('unknown')
    expect(outcome.payload).toMatchObject({ v: 2, type: 'rfq_refusal', reason: 'unsupported_payload' })
  })
})
