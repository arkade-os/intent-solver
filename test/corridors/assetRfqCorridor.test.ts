/**
 * `arkade:<X>->arkade:<Y>` as a registered corridor.
 *
 * The contract has eleven required members and the host knows nothing else
 * about a corridor, so what is checked here is that this one really answers all
 * of them — and that the capabilities it does NOT declare are genuinely absent
 * rather than half-present. An absent capability is a documented degradation;
 * a declared one that cannot work is an operator pressing a button at the worst
 * possible moment.
 */

import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { createCorridorSet } from '@arkade-os/solver-core/core/corridor.js'
import {
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import {
  AssetRfqSwapService,
  CARRIER_FILL_MARGIN_SECONDS,
  MAX_ASSET_QUOTE_VALIDITY_SECONDS,
  type ReceiveCarrierQuote,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import {
  assetRfqCorridor,
  assetRfqDescriptor,
  assetRfqEnvStem,
  assetRfqReader,
} from '@arkade-os/solver-corridors/corridors/assetRfq.js'
import { assetRfqEconomics } from '@arkade-os/solver-corridors/corridors/economics.js'

const ASSET_A = `${'aa'.repeat(32)}0100`
const PK_SCRIPT = `5120${'c'.repeat(64)}`
const XONLY = 'b'.repeat(64)
const RFQ_ID = 'a'.repeat(64)

const MARKET = {
  base: null,
  quote: ASSET_A,
  symbol: 'USDA',
  baseDecimals: 8,
  quoteDecimals: 6,
  feeBps: 50,
  sellBase: { min: 1n, max: 10n ** 24n },
  buyBase: { min: 1n, max: 10n ** 24n },
  feedUrl: 'https://feed.example/btc',
  pricePath: 'price',
  carrierSats: 0n,
}

const BUY = assetRfqDescriptor(MARKET, 'sell_base')
const SELL = assetRfqDescriptor(MARKET, 'buy_base')

const harness = async (
  markets: (typeof MARKET)[] = [MARKET],
  options: { dustSats?: bigint; carrier?: Partial<ReceiveCarrierQuote>; path?: string } = {},
) => {
  let clock = 1_000
  let sequence = 0
  const store = await AssetRfqSwapStore.open(options.path ?? ':memory:', () => clock)
  const service = new AssetRfqSwapService({
    store,
    markets,
    solverPubkey: 'e'.repeat(64),
    quoteValiditySeconds: 30,
    carrierFundingWindowSeconds: 60,
    dustSats: options.dustSats ?? 0n,
    now: () => clock,
    fetchPrice: async () => ({ mantissa: 100_000n, scale: 0 }),
    deriveOffer: (terms) => ({
      pkScript: `5120${terms.makerPublicKey}`,
      address: `ark1q${terms.makerPublicKey.slice(0, 8)}`,
    }),
    depositAt: async () => null,
    balance: async () =>
      new Map([
        [ASSET_A, 10n ** 18n],
        [null, 10n ** 12n],
      ]),
    settle: async () => 'fa'.repeat(32),
    newId: () => `swap-${++sequence}`,
    ...(options.carrier === undefined
      ? {}
      : {
          receiveCarrierQuotes: (() => {
            const quoted = (): ReceiveCarrierQuote => ({
              quoteId: 'q-1',
              makerPkScript: PK_SCRIPT,
              makerPublicKey: XONLY,
              assetId: ASSET_A,
              physicalSats: 330n,
              loanSats: 330n,
              receiptSats: 0n,
              serviceFareSats: 0n,
              taxiKey: XONLY,
              inputExpiryFloor: { kind: 'height' as const, value: 1_000_000n },
              expiresAt: 1_600,
              ...options.carrier,
            })
            return {
              settle: vi.fn(),
              reconcile: vi.fn(),
              observeDelivery: vi.fn(),
              resolve: async () => quoted(),
              available: async () => ({ inventory: new Map([[ASSET_A, 10n ** 18n]]), verified: quoted() }),
            }
          })(),
        }),
  })
  return { store, service, corridor: assetRfqCorridor(BUY, service, store), tick: (n: number) => (clock = n) }
}

const rfqRequest = (over: Record<string, unknown> = {}) => ({
  v: 1,
  type: 'rfq_request',
  rfq_id: RFQ_ID,
  pair: BUY.pair,
  amount_side: 'from',
  amount: '100000000',
  profile: { maker_pk_script: PK_SCRIPT, maker_public_key: XONLY },
  ...over,
})

describe('the descriptor', () => {
  it('offers only the nonce versions for two assets', () => {
    const market = { ...MARKET, base: `${'ab'.repeat(32)}0100` }
    const nonceVersions = [RFQ_ASSET_SWAP_DIRECTED_NONCE, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2]
    expect(assetRfqDescriptor(market, 'sell_base').contractVersions).toEqual(nonceVersions)
    expect(assetRfqDescriptor(market, 'buy_base').contractVersions).toEqual(nonceVersions)
    expect(BUY.contractVersions).toEqual([
      RFQ_ASSET_SWAP_DIRECTED_NONCE,
      RFQ_ASSET_SWAP_DIRECTED,
      RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
    ])
  })

  it('names the directional pair each way round', () => {
    expect(BUY.pair).toBe(`arkade:BTC->arkade:${ASSET_A}`)
    expect(SELL.pair).toBe(`arkade:${ASSET_A}->arkade:BTC`)
  })

  /**
   * An env stem must be a legal shell identifier, which a 68-hex asset id is
   * not usable as. The symbol is operator-facing config for exactly this.
   */
  it('derives a usable env stem per direction', () => {
    expect(assetRfqEnvStem(MARKET, 'sell_base')).toBe('ASSET_USDA_BUY')
    expect(assetRfqEnvStem(MARKET, 'buy_base')).toBe('ASSET_USDA_SELL')
    expect(BUY.envStem).toMatch(/^[A-Z][A-Z0-9_]*$/)
  })

  it('funds its payout from the Arkade float in both directions', () => {
    // Both legs are on Arkade, whether the payout is sats or an asset.
    expect(BUY.payoutRail).toBe('arkade')
    expect(SELL.payoutRail).toBe('arkade')
  })

  it('declares only filled as delivery', () => {
    // `refused` covers a declined quote AND a lapsed one; neither delivered
    // anything, and neither left the solver out of pocket.
    expect(BUY.states.delivered).toEqual(['filled'])
  })

  it('declares filling as the only exposed state', () => {
    // Before it nothing is submitted; after it the fill has landed. `fulfill`
    // pays and collects in one transaction, so there is no other window.
    expect(BUY.states.exposed).toEqual(['filling'])
  })

  it('registers both directions without colliding', async () => {
    // Both directions of one market are two distinct corridors, so neither the
    // pair nor the env stem may collide — `createCorridorSet` refuses either at
    // composition time, which is where a collision must surface.
    const { store, service } = await harness()
    const set = createCorridorSet([assetRfqCorridor(BUY, service, store), assetRfqCorridor(SELL, service, store)])
    expect(set.size).toBe(2)
    expect(set.get(SELL.pair)?.descriptor.envStem).toBe('ASSET_USDA_SELL')
    await store.close()
  })
})

describe('the eleven required members', () => {
  it('answers every one of them', async () => {
    const { corridor } = await harness()
    for (const member of [
      'descriptor',
      'quote',
      'statusFor',
      'tick',
      'tickAll',
      'park',
      'findRecoverable',
      'committedSats',
      'page',
      'detail',
      'close',
    ]) {
      expect(corridor, `missing ${member}`).toHaveProperty(member)
    }
  })

  /**
   * Absence is the contract here, not an oversight. § 7.2's `cancel` is a
   * 2-of-2 of the FUNDER and the Arkade Service — this solver holds neither
   * key, so any refund button would be one that cannot work.
   */
  it('declares no refund capability, because it holds no such key', async () => {
    const { corridor } = await harness()
    expect(corridor.refundSweep).toBeUndefined()
    expect(corridor.refundNow).toBeUndefined()
  })

  /**
   * `liveLockups` reports ARKADE LOCKUPS OF OURS for renewal and recovery. This
   * corridor funds none — the covenant holding money is the client's own offer
   * deposit — so absence means "none of mine", which is true.
   */
  it('reports no lockups of its own, because it funds none', async () => {
    const { corridor } = await harness()
    expect(corridor.liveLockups).toBeUndefined()
    expect(corridor.lockupFor).toBeUndefined()
  })
})

describe('quote — the corridor RFQ arm', () => {
  it('meters requester quotes through the registered asset corridor', async () => {
    const { corridor, store } = await harness()
    const request = (n: number) =>
      rfqRequest({
        rfq_id: n.toString(16).padStart(64, '0'),
        profile: { maker_pk_script: PK_SCRIPT, maker_public_key: n.toString(16).padStart(64, '0') },
      })
    try {
      for (let i = 1; i <= 5; i++)
        expect((await corridor.quote(request(i), { requesterKey: 'client' })).kind).toBe('quote')
      expect((await corridor.quote(request(6), { requesterKey: 'client' })).payload.reason).toBe('rate_limited')
      expect((await corridor.quote(request(1), { requesterKey: 'client' })).payload.reason).toBe('quote_conflict')
      expect((await corridor.quote(request(6), { requesterKey: 'other-client' })).kind).toBe('quote')
    } finally {
      await store.close()
    }
  })

  it('answers a well-formed request with a quote', async () => {
    const { corridor } = await harness()
    const outcome = await corridor.quote(rfqRequest())
    expect(outcome.kind).toBe('quote')
    expect(outcome.payload).toMatchObject({ type: 'rfq_quote', from_amount: '100000000', to_amount: '99500000000' })
  })

  // Two markets, the served one SECOND: with only one, any service-wide read coincides with the right answer.
  it('publishes the carrier the priced market charged, and the amounts to match', async () => {
    const other = { ...MARKET, symbol: 'USDB', quote: `${'ab'.repeat(32)}0100`, carrierSats: 0n }
    const free = await harness([other, MARKET])
    const priced = await harness([other, { ...MARKET, carrierSats: 330n }])
    const without = await free.corridor.quote(rfqRequest())
    const with_ = await priced.corridor.quote(rfqRequest())
    expect(without.payload).not.toHaveProperty('carrier_sats')
    expect(with_.payload).toMatchObject({ carrier_sats: '330' })
    expect(BigInt((with_.payload as { to_amount: string }).to_amount)).toBeLessThan(
      BigInt((without.payload as { to_amount: string }).to_amount),
    )
    await free.store.close()
    await priced.store.close()
  })

  it('refuses a malformed payload as unsupported_payload', async () => {
    const { corridor } = await harness()
    const outcome = await corridor.quote({ v: 1, type: 'rfq_request' })
    expect(outcome.kind).toBe('invalid')
    expect(outcome.payload).toMatchObject({ reason: 'unsupported_payload' })
  })

  /**
   * A pair that reached the wrong corridor is refused rather than served. § 2
   * compares pairs byte for byte and forbids normalising, so an upper-case
   * asset id is a different pair even though it names the same asset.
   */
  it('refuses a pair belonging to another corridor', async () => {
    const { corridor } = await harness()
    const outcome = await corridor.quote(rfqRequest({ pair: SELL.pair }))
    expect(outcome.payload).toMatchObject({ reason: 'unsupported_pair' })
  })

  it('refuses an upper-case spelling of its own pair rather than normalising it', async () => {
    const { corridor } = await harness()
    const outcome = await corridor.quote(rfqRequest({ pair: BUY.pair.toUpperCase() }))
    expect(outcome.payload).toMatchObject({ reason: 'unsupported_pair' })
  })

  /**
   * Every reason this corridor can emit must land inside § 10's closed set —
   * the host re-checks it on the way out, but a corridor leaking an internal
   * string would be relying on that backstop.
   */
  it('emits only closed-set refusal reasons', async () => {
    const { corridor } = await harness()
    const closed = [
      'unsupported_pair',
      'unsupported_payload',
      'amount_out_of_range',
      'exposure_cap',
      'invoice_expired',
      'quote_conflict',
      'pricing_unavailable',
      'rate_limited',
    ]
    const outcomes = [
      await corridor.quote(rfqRequest({ amount_side: 'to', amount: '100000000000000000000' })),
      await corridor.quote({ v: 1, type: 'rfq_request' }),
      await corridor.quote(rfqRequest({ pair: SELL.pair })),
      await corridor.quote(rfqRequest({ rfq_id: 'c'.repeat(64), amount: '100000000000000000000' })),
    ]
    // Every one of them must actually BE a refusal — an assertion that passed
    // because the corridor happily quoted would prove nothing.
    expect(outcomes.map((o) => o.kind)).not.toContain('quote')
    for (const outcome of outcomes) {
      expect(closed).toContain((outcome.payload as { reason: string }).reason)
    }
  })
})

describe('statusFor — the host fall-through', () => {
  it('answers for its own negotiation', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    expect(await corridor.statusFor(RFQ_ID)).toMatchObject({ type: 'rfq_status', state: 'quoted' })
  })

  /**
   * Null, never a refusal: a refusal would end the host's fall-through and hide
   * a live swap belonging to the corridor after this one.
   */
  it('answers null for an id it does not hold', async () => {
    const { corridor } = await harness()
    expect(await corridor.statusFor('0'.repeat(64))).toBeNull()
  })

  /**
   * One store backs every asset market, so an rfq id alone does not make a row
   * this corridor's. Without the pair filter, the BTC->asset corridor would
   * answer for an asset->BTC negotiation and the console would file it under
   * the wrong pair.
   */
  it('does not answer for a negotiation on the other direction of its market', async () => {
    const { store, service } = await harness()
    const sell = assetRfqCorridor(SELL, service, store)
    await service.quote({
      rfqId: RFQ_ID,
      pair: BUY.pair,
      amount: 100_000_000n,
      amountSide: 'from',
      makerPkScript: PK_SCRIPT,
      makerPublicKey: XONLY,
    })
    expect(await sell.statusFor(RFQ_ID)).toBeNull()
  })
})

describe('park — the one lever that stops the sweep', () => {
  it('parks a live negotiation and reports where it landed', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    expect(await corridor.park('swap-1', 'operator halted the market')).toEqual({ state: 'refused' })
  })

  it('refuses a terminal row rather than reporting success', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    await corridor.park('swap-1', 'halted')
    await expect(corridor.park('swap-1', 'again')).rejects.toThrow(/already refused/)
  })

  it('demands a reason, because a parked row with no explanation is a mystery later', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    await expect(corridor.park('swap-1', '   ')).rejects.toThrow(/reason is required/)
  })

  it('names the delivered outcome when asked to park a proven fill whose script was reused', async () => {
    const { corridor, store } = await harness()
    await corridor.quote(rfqRequest())
    const row = await store.get('swap-1')
    vi.spyOn(store, 'get').mockResolvedValue({ ...row, state: 'stuck', fillTxid: 'cc'.repeat(32) })
    const park = vi.spyOn(store, 'failByOperator')
    await expect(corridor.park('swap-1', 'halt')).rejects.toThrow('already filled')
    expect(park).not.toHaveBeenCalled()
  })

  it.for(['before', 'during'])('stops a direct fill stuck %s the park', async (when, { onTestFinished }) => {
    const path = join(tmpdir(), `rfq-park-${randomUUID()}.sqlite`)
    onTestFinished(() => rmSync(path, { force: true }))
    const { corridor, store, service } = await harness(undefined, { path })
    onTestFinished(() => store.close())
    const id = 'swap-1'
    const depositTxid = 'aa'.repeat(32)
    await corridor.quote(rfqRequest())
    await store.transition(id, 'quoted', 'funded', { deposit_txid: depositTxid, deposit_vout: 0 })
    await store.transition(id, 'funded', 'filling', { fill_phase: 'selecting' })
    expect(await store.markSubmitting(id)).toBe(true)
    const proof = { id, depositTxid, depositVout: 0, offerPkScript: (await store.get(id)).offerPkScript }
    const peer = await AssetRfqSwapStore.open(path, () => 1_001)
    onTestFinished(() => peer.close())
    const operator = assetRfqCorridor(BUY, service, peer)
    if (when === 'before') {
      await service.tick(id)
      const stale = { ...(await store.get(id)), depositVout: 1 }
      vi.spyOn(peer, 'get').mockResolvedValueOnce(stale)
      await expect(operator.park(id, 'stale deposit')).rejects.toThrow('already stuck')
      await expect(assetRfqCorridor(SELL, service, peer).park(id, 'other pair')).rejects.toThrow('no asset rfq swap')
    } else {
      const write = peer.failByOperator.bind(peer)
      vi.spyOn(peer, 'failByOperator').mockImplementationOnce(async (...args) => {
        await service.tick(id)
        return write(...args)
      })
    }
    const guard = await store.directFillGuard(proof)
    expect(guard).not.toBeNull()
    await expect(operator.park(id, '   ')).rejects.toThrow('reason is required')
    expect(await operator.park(id, '  halt  ')).toEqual({ state: 'stuck' })
    const send = vi.fn(async () => 'sent')
    expect(await guard!(send)).toBeNull()
    expect(send).not.toHaveBeenCalled()
    await expect(operator.park(id, 'overwrite')).rejects.toThrow('already stuck')
    await service.stop()
    await peer.close()
    await store.close()
    const reopened = await AssetRfqSwapStore.open(path)
    onTestFinished(() => reopened.close())
    expect(await reopened.directFillGuard(proof)).toBeNull()
    expect(await reopened.revertDirectFill(proof)).toBe('unneeded')
    expect(await reopened.get(id)).toMatchObject({ state: 'stuck', failureReason: 'operator park: halt' })
    expect((await reopened.history(id)).at(-1)).toMatchObject({
      from: 'stuck',
      to: 'stuck',
      detail: 'operator park: halt',
    })
    const txid = 'cc'.repeat(32)
    if (when === 'before') {
      expect(await reopened.recoverDirectFill(proof, txid)).toBe(true)
      expect(await reopened.get(id)).toMatchObject({ state: 'filled', fillTxid: txid })
    } else {
      expect(await reopened.cancelDirectFill(proof, txid)).toBe(true)
      expect(await reopened.get(id)).toMatchObject({ state: 'refused', fillTxid: null })
      const reader = assetRfqCorridor(BUY, service, reopened)
      expect((await reader.detail(id))?.swap.state).toBe('refused')
      expect(await reader.statusFor(RFQ_ID)).toMatchObject({ state: 'stuck', profile: { recovery: 'check_deposit' } })
      await expect(reader.park(id, 'again')).rejects.toThrow('already refused')
    }
  })

  it('refuses a sweep that went stuck before the direct submission latch', async () => {
    const { corridor, store } = await harness()
    await corridor.quote(rfqRequest())
    await store.transition('swap-1', 'quoted', 'funded', { deposit_txid: 'aa'.repeat(32), deposit_vout: 0 })
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    const operatorWrite = store.failByOperator.bind(store)
    vi.spyOn(store, 'failByOperator').mockImplementation(async (id, from, why) => {
      await store.fail(id, from, 'lost reply')
      return operatorWrite(id, from, why)
    })
    await expect(corridor.park('swap-1', 'operator halted the market')).rejects.toThrow(/not operator-parked/)
    expect(await store.get('swap-1')).toMatchObject({ state: 'stuck', failureReason: 'lost reply' })
  })

  it('reports a park its own write recorded, even once recovery has rewritten the reason', async () => {
    const { corridor, store } = await harness()
    await corridor.quote(rfqRequest())
    await store.transition('swap-1', 'quoted', 'funded', { deposit_txid: 'aa'.repeat(32), deposit_vout: 0 })
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    const operatorWrite = store.failByOperator.bind(store)
    const read = store.get.bind(store)
    let written = false
    vi.spyOn(store, 'failByOperator').mockImplementation(async (id, from, why) => {
      written = await operatorWrite(id, from, why)
      return written
    })
    vi.spyOn(store, 'get').mockImplementation(async (id) => {
      const row = await read(id)
      return written ? { ...row, failureReason: 'direct fill recovered as bb after swap-2 took its offer script' } : row
    })
    await expect(corridor.park('swap-1', 'operator halted the market')).resolves.toEqual({ state: 'stuck' })
  })

  it('survives the no-send journal proof that repairs an automatic park', async () => {
    const { corridor, store } = await harness()
    await corridor.quote(rfqRequest())
    const deposit = 'aa'.repeat(32)
    await store.transition('swap-1', 'quoted', 'funded', { deposit_txid: deposit, deposit_vout: 0 })
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    expect(await store.markSubmitting('swap-1')).toBe(true)
    const reason = 'operator halted the market'
    expect(await corridor.park('swap-1', reason)).toEqual({ state: 'stuck' })

    const { offerPkScript } = await store.get('swap-1')
    const revert = await store.revertDirectFill({
      id: 'swap-1',
      depositTxid: deposit,
      depositVout: 0,
      offerPkScript,
    })
    // `unneeded`, not `blocked`, so the recovery still acknowledges the attempt and frees its pins.
    expect(revert).toBe('unneeded')
    const row = await store.findById('swap-1')
    expect(row).toMatchObject({ state: 'stuck', fillTxid: null })
    expect(row?.failureReason).toContain(reason)
  })
})

describe('the read half', () => {
  it('projects the native fee split only after a fill', async () => {
    const { store } = await harness()
    await store.insertQuote({
      id: 'swap-1',
      rfqId: RFQ_ID,
      pair: BUY.pair,
      fromAssetId: null,
      fromAmount: 100_000_000n,
      fromDecimals: 8,
      fromFlatFee: 300n,
      toAssetId: ASSET_A,
      toAmount: 99_500_000_000n,
      toDecimals: 6,
      toSpread: 500_000_000n,
      makerPkScript: PK_SCRIPT,
      makerPublicKey: XONLY,
      offerPkScript: `5120${'d'.repeat(64)}`,
      offerAddress: 'ark1qoffer',
      solverPubkey: 'e'.repeat(64),
      validUntil: 2_000,
    })
    expect(assetRfqEconomics(await store.get('swap-1'), BUY).nativePnl).toEqual([])

    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')
    await store.transition('swap-1', 'filling', 'filled')

    expect(assetRfqEconomics(await store.get('swap-1'), BUY).nativePnl).toEqual([
      { assetId: null, amount: '300', decimals: 8, source: 'input_flat_fee' },
      { assetId: ASSET_A, amount: '500000000', decimals: 6, source: 'output_spread' },
    ])
    await store.close()
  })

  it('pages its own rows and no other corridor rows', async () => {
    const { store, service, corridor } = await harness()
    await corridor.quote(rfqRequest())
    const sell = assetRfqReader(SELL, store)
    expect((await corridor.page({})).swaps).toHaveLength(1)
    expect((await sell.page({})).swaps).toHaveLength(0)
    expect(service).toBeDefined()
  })

  it('renders a row for the console under its own pair', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    const detail = await corridor.detail('swap-1')
    expect(detail?.swap).toMatchObject({ corridor: BUY.pair, state: 'quoted', phase: 'open' })
  })

  it('ships a raw row the console can serialise — bigint amounts become strings, not a 500', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    const detail = await corridor.detail('swap-1')
    expect(() => JSON.stringify(detail?.raw)).not.toThrow()
    expect(typeof (detail?.raw as { fromAmount: unknown }).fromAmount).toBe('string')
  })

  /**
   * `payoutSats` is SATS by contract. On this direction the payout is an ASSET,
   * so a number there would be 10^18 units of a stablecoin labelled as sats.
   */
  it('reports no payout sats when the payout leg is an asset', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    expect((await corridor.detail('swap-1'))?.swap).toMatchObject({ payoutSats: null })
  })

  it('answers null on an id it does not hold', async () => {
    const { corridor } = await harness()
    expect(await corridor.detail('nope')).toBeNull()
  })

  it('offers the sweep the client offer script, the only contract holding money', async () => {
    const { corridor } = await harness()
    await corridor.quote(rfqRequest())
    expect(await corridor.findRecoverable()).toEqual([{ id: 'swap-1', pkScript: `5120${XONLY}` }])
  })
})

describe('profile.carrier through the corridor', () => {
  const carrierRequest = (carrier: unknown) =>
    rfqRequest({ profile: { maker_pk_script: PK_SCRIPT, maker_public_key: XONLY, carrier } })
  const V2 = { contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 }
  const receiverRequest = carrierRequest({
    mode: 'recycle_receiver',
    quote_id: 'q-1',
    taxi_url: 'https://taxi.example',
    taxi_key: XONLY,
  })
  const carrierOf = (outcome: { kind: string; payload?: unknown }) =>
    (outcome.payload as { profile: { carrier?: Record<string, unknown> } }).profile.carrier

  const offered = [RFQ_ASSET_SWAP_DIRECTED_NONCE, RFQ_ASSET_SWAP_DIRECTED, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2]

  it.for([
    ['receiver loan', receiverRequest, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2],
    ['purchase', carrierRequest({ mode: 'purchase' }), RFQ_ASSET_SWAP_DIRECTED_NONCE],
    ['ordinary', rfqRequest(), RFQ_ASSET_SWAP_DIRECTED_NONCE],
  ] as const)(
    'picks the first usable contract for %s and stores that exact choice',
    async ([, request, expected], { onTestFinished }) => {
      const { corridor, store } = await harness(undefined, { dustSats: 330n, carrier: {} })
      onTestFinished(() => store.close())
      const serving = createCorridorSet([corridor]).get(BUY.pair)!
      const outcome = await serving.quote({ ...request, contract_versions: offered })
      expect(outcome).toMatchObject({ kind: 'quote', payload: { contract_version: expected } })
      expect((await store.get('swap-1')).contractVersion).toBe(expected)
    },
  )

  it.for([
    { topic: 'only a legacy version is enabled', versions: offered, enabled: [RFQ_ASSET_SWAP_DIRECTED_NONCE] },
    {
      topic: 'the client offers only unsupported contracts',
      versions: ['future-contract-v7', RFQ_ASSET_SWAP_DIRECTED],
      enabled: offered,
    },
  ])('refuses before reading Taxi when $topic', async ({ versions, enabled }, { onTestFinished }) => {
    const { corridor, store, service } = await harness(undefined, { dustSats: 330n, carrier: {} })
    onTestFinished(() => store.close())
    const quote = vi.spyOn(service, 'quote')
    const serving = createCorridorSet([corridor], {
      supportedContractVersions: new Set(enabled),
    })
    const outcome = await serving.get(BUY.pair)!.quote({ ...receiverRequest, contract_versions: versions })
    expect(outcome).toMatchObject({ kind: 'refused', payload: { error_code: 'contract_version_unsupported' } })
    expect(quote).not.toHaveBeenCalled()
    expect(await store.findByRfqId(RFQ_ID)).toBeNull()
  })

  it('does not turn a stuck Taxi quote into an operator park', async ({ onTestFinished }) => {
    const { corridor, store } = await harness(undefined, { dustSats: 330n, carrier: {} })
    onTestFinished(() => store.close())
    await corridor.quote(receiverRequest, V2)
    await store.transition('swap-1', 'quoted', 'funded', { deposit_txid: 'aa'.repeat(32), deposit_vout: 0 })
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'submitting' })
    await store.fail('swap-1', 'filling', 'unknown')
    await expect(corridor.park('swap-1', 'halt')).rejects.toThrow('Taxi recovery already stopped')
    expect((await store.get('swap-1')).failureReason).toBe('unknown')
  })

  it('echoes the pinned purchase terms, a zero loan included', async () => {
    const { corridor } = await harness(undefined, { dustSats: 330n })
    const outcome = await corridor.quote(carrierRequest({ mode: 'purchase' }))
    expect(outcome.kind).toBe('quote')
    expect(carrierOf(outcome)).toEqual({
      mode: 'purchase',
      physical_sats: '330',
      loan_sats: '0',
      receipt_sats: '0',
      service_fare_sats: '0',
      priced_sats: '330',
      expires_at: 1_090,
    })
  })

  it('echoes the pinned receiver-paid loan and holds the fill margin back from its expiry', async () => {
    // 1_100 rather than the configured window, so the Taxi expiry is still what clamps.
    const { corridor, store } = await harness(undefined, { dustSats: 330n, carrier: { expiresAt: 1_100 } })
    const outcome = await corridor.quote(receiverRequest, V2)
    expect(outcome.kind).toBe('quote')
    expect(carrierOf(outcome)).toMatchObject({
      mode: 'recycle_receiver',
      quote_id: 'q-1',
      loan_sats: '330',
      priced_sats: '0',
    })
    const clamped = 1_100 - CARRIER_FILL_MARGIN_SECONDS
    expect(outcome.payload).toMatchObject({ valid_until: clamped, profile: { carrier: { expires_at: clamped } } })
    expect((await store.get('swap-1')).validUntil).toBe(clamped)
  })

  it.each([
    ['no adapter is configured', undefined],
    [
      'the quote outlives the longest window this solver prices',
      { expiresAt: 1_000 + MAX_ASSET_QUOTE_VALIDITY_SECONDS + 1 },
    ],
    ['the quote expires inside the fill margin', { expiresAt: 1_000 + CARRIER_FILL_MARGIN_SECONDS }],
    ['the quote names another payout script', { makerPkScript: `5120${'d'.repeat(64)}` }],
    ['the loan is not the whole dust', { loanSats: 300n }],
  ])('refuses a carrier quote when %s, in the closed vocabulary', async (_why, carrier) => {
    const { corridor, store } = await harness(undefined, { dustSats: 330n, carrier })
    const outcome = await corridor.quote(receiverRequest, V2)
    expect(outcome).toMatchObject({ kind: 'refused', payload: { reason: 'pricing_unavailable' } })
    expect(await store.findByRfqId(RFQ_ID)).toBeNull()
  })

  it('admits a carrier whose quote lasts exactly as long as this solver prices', async () => {
    const { corridor } = await harness(undefined, {
      dustSats: 330n,
      carrier: { expiresAt: 1_000 + MAX_ASSET_QUOTE_VALIDITY_SECONDS },
    })
    expect((await corridor.quote(receiverRequest, V2)).kind).toBe('quote')
  })

  it('answers an unknown mode as an unsupported payload', async () => {
    const { corridor } = await harness()
    const outcome = await corridor.quote(carrierRequest({ mode: 'fronted' }))
    expect(outcome).toMatchObject({ kind: 'invalid', payload: { reason: 'unsupported_payload' } })
  })

  it('answers a mode on a BTC payout as an unsupported payload', async () => {
    const { service, store } = await harness()
    const outcome = await assetRfqCorridor(SELL, service, store).quote(
      rfqRequest({
        pair: SELL.pair,
        amount: '1000000',
        profile: { maker_pk_script: PK_SCRIPT, maker_public_key: XONLY, carrier: { mode: 'purchase' } },
      }),
    )
    expect(outcome).toMatchObject({ kind: 'refused', payload: { reason: 'unsupported_payload' } })
  })
})
