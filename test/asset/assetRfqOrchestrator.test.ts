/**
 * The `arkade:<X>->arkade:<Y>` orchestrator — quoting, and driving a
 * negotiation to a fill.
 *
 * Every Arkade seam is injected, exactly as `ops/assetOffers.ts` injects its
 * own: the derivation, the deposit read, the float and the settle. That is what
 * makes the money decisions testable without a wallet, and it is also the
 * honest shape — none of them is faked here, they are supplied.
 *
 * The properties worth pinning are the ones that cost money if they slip:
 * the solver never funds anything, a lapsed quote is never filled, a short
 * deposit is never filled, and a submitted fill whose outcome is unknown never
 * silently retries.
 */

import { describe, it, expect, onTestFinished, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { approvalGateFor } from '@arkade-os/solver-app/ops/approvals.js'
import type { SwapApprovalRequest } from '@arkade-os/solver-app/admin/db.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import {
  DEPOSIT_SPENT_REASON,
  OfferNotSubmittedError,
  OfferSubmitRejectedError,
} from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { IMPLIED_PRICE_HEADROOM } from '@arkade-os/solver-core/core/assetRfq.js'
import { UniqueConstraintError } from '@arkade-os/solver-core/core/driver.js'
import { RateLimiter } from '@arkade-os/solver-core/core/rateLimit.js'
import {
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
} from '@arkade-os/solver-core/core/rfqContract.js'
import {
  type ReceiveCarrierQuote,
  type ReceiveCarrierQuotes,
  AssetRfqSwapService,
  type AssetRfqDeps,
  type ObservedDeposit,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { assetRfqQuotePayload } from '@arkade-os/solver-corridors/wire/assetRfqPayloads.js'
import { verifyQuoteTtl } from '@arkade-os/swap/advanced'

const ASSET_A = `${'aa'.repeat(32)}0100`
const ASSET_B = `${'ab'.repeat(32)}0100`
const PK_SCRIPT = `5120${'c'.repeat(64)}`
const XONLY = 'b'.repeat(64)
const OFFER_SCRIPT = `5120${'d'.repeat(64)}`
const RFQ_ID = 'a'.repeat(64)

/**
 * Bounds are PER DIRECTION and in the PAYOUT leg's units, matching
 * `ops/assetOffers.ts`'s `sellBase`/`buyBase`. One bound pair cannot serve both
 * directions of a cross-asset market: the leg being paid out flips, so `1000`
 * means a thousand atomic units of a stablecoin one way and a thousand sats the
 * other. A single pair would refuse or admit entirely the wrong sizes.
 */
const MARKET = {
  base: null,
  quote: ASSET_A,
  symbol: 'USDA',
  baseDecimals: 8,
  quoteDecimals: 6,
  feeBps: 50,
  // Client gives base (BTC), receives quote (the asset).
  sellBase: { min: 1n, max: 10n ** 24n },
  // Client gives quote (the asset), receives base (sats).
  buyBase: { min: 1n, max: 10n ** 24n },
  feedUrl: 'https://feed.example/btc',
  pricePath: 'price',
  carrierSats: 0n,
}

const harness = async (over: Partial<AssetRfqDeps> = {}) => {
  let clock = 1_000
  const store = await AssetRfqSwapStore.open(':memory:', () => clock)
  const settled: string[] = []
  const deps: AssetRfqDeps = {
    store,
    markets: [MARKET],
    solverPubkey: 'e'.repeat(64),
    quoteValiditySeconds: 30,
    carrierFundingWindowSeconds: 60,
    dustSats: 330n,
    now: () => clock,
    fetchPrice: async () => ({ mantissa: 100_000n, scale: 0 }),
    deriveOffer: () => ({ pkScript: OFFER_SCRIPT, address: 'ark1qoffer' }),
    depositAt: async () => null,
    balance: async () => new Map([[ASSET_A, 10n ** 18n]]),
    settle: async (row) => {
      settled.push(row.id)
      return 'fa'.repeat(32)
    },
    newId: () => 'swap-1',
    ...over,
  }
  return {
    store,
    settled,
    service: new AssetRfqSwapService(deps),
    tick: (n: number) => {
      clock = n
    },
  }
}

const request = (over: Record<string, unknown> = {}) => ({
  rfqId: RFQ_ID,
  pair: `arkade:BTC->arkade:${ASSET_A}`,
  amount: 100_000_000n,
  amountSide: 'from' as const,
  makerPkScript: PK_SCRIPT,
  makerPublicKey: XONLY,
  ...over,
})

const sequentialIds = () => {
  let n = 0
  return () => `swap-${++n}`
}

/**
 * Distinct clients derive distinct covenants, which is what the store's
 * live-offer index assumes: two negotiations watching one address would both
 * claim a single deposit, and at most one fill can succeed.
 */
const perClientOffer = (terms: { makerPublicKey: string }) => ({
  pkScript: `5120${terms.makerPublicKey}`,
  address: `ark1q${terms.makerPublicKey.slice(0, 8)}`,
})

const deposit = (over: Partial<ObservedDeposit> = {}): ObservedDeposit => ({
  txid: 'ff'.repeat(32),
  vout: 0,
  sats: 100_000_000n,
  assets: [],
  ...over,
})

describe('quote', () => {
  it.each([RFQ_ASSET_SWAP_DIRECTED_NONCE, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2])(
    'quotes a distinct asset pair with %s, a nonce contract, and with nothing else',
    async (nonceVersion) => {
      const { service, store } = await harness({
        markets: [{ ...MARKET, base: ASSET_A, quote: ASSET_B, baseDecimals: 6, carrierSats: 0n }],
        balance: async () => new Map([[ASSET_B, 10n ** 18n]]),
        minOutputSats: 1_000n,
      })
      const crossAsset = request({ pair: `arkade:${ASSET_A}->arkade:${ASSET_B}`, amount: 100n })
      try {
        expect(await service.quote(crossAsset)).toMatchObject({ accepted: false, reason: 'unsupported_pair' })
        expect(await service.quote({ ...crossAsset, contractVersion: RFQ_ASSET_SWAP_DIRECTED })).toMatchObject({
          accepted: false,
          reason: 'unsupported_pair',
        })
        expect(
          await service.quote({ ...crossAsset, contractVersion: nonceVersion, carrier: { mode: 'purchase' } }),
        ).toMatchObject({ accepted: false, reason: 'unsupported_payload' })
        expect(await service.quote({ ...crossAsset, contractVersion: nonceVersion })).toMatchObject({
          accepted: true,
          carrierSats: 1_000n,
          swap: {
            fromAssetId: ASSET_A,
            fromAmount: 100n,
            toAssetId: ASSET_B,
            toAmount: 9_950_000n,
            contractVersion: nonceVersion,
          },
        })
      } finally {
        await store.close()
      }
    },
  )

  it('resolves both amounts and records the terms before answering', async () => {
    const { service, store } = await harness()
    const outcome = await service.quote(request())
    expect(outcome).toMatchObject({ accepted: true })
    if (!outcome.accepted) throw new Error('expected a quote')
    expect(outcome.swap).toMatchObject({
      state: 'quoted',
      fromAmount: 100_000_000n,
      toAmount: 99_500_000_000n,
      offerAddress: 'ark1qoffer',
    })
    // Written BEFORE the client could act on it: a quote this solver has no row
    // for is one it will not recognise a deposit against.
    expect((await store.findByRfqId(RFQ_ID))?.id).toBe('swap-1')
  })

  it('sizes valid_until from the configured window', async () => {
    const { service } = await harness()
    const outcome = await service.quote(request())
    if (!outcome.accepted) throw new Error('expected a quote')
    expect(outcome.swap.validUntil).toBe(1_030)
  })

  it('sizes valid_until from the price it struck, not from after a slow inventory read', async () => {
    let at: (seconds: number) => void = () => {}
    const built = await harness({
      fetchPrice: async () => {
        at(1_010)
        return { mantissa: 100_000n, scale: 0 }
      },
      balance: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        at(1_100)
        return new Map([[ASSET_A, 10n ** 18n]])
      },
    })
    at = built.tick

    const outcome = await built.service.quote(request())
    if (!outcome.accepted) throw new Error('expected a quote')
    expect(outcome.swap.validUntil).toBe(1_040)
  })

  it('starts a purchase carrier window when pricing completes, not before the feed read', async () => {
    let at: (seconds: number) => void = () => {}
    const built = await harness({
      fetchPrice: async () => {
        at(1_031)
        return { mantissa: 100_000n, scale: 0 }
      },
    })
    at = built.tick

    const outcome = await built.service.quote(request({ carrier: { mode: 'purchase' } }))
    if (!outcome.accepted) throw new Error('expected a quote')
    expect(outcome.swap.validUntil).toBe(1_121)
    expect(outcome.swap.carrierTerms).toMatchObject({ mode: 'purchase', expiresAt: 1_121 })
  })

  it('records the input flat fee and output spread in their native units', async () => {
    const { service } = await harness({
      markets: [{ ...MARKET, sellBaseFeeFlat: 300n }],
    })
    const outcome = await service.quote(request())
    if (!outcome.accepted) throw new Error('expected a quote')
    expect(outcome.swap).toMatchObject({
      fromFlatFee: 300n,
      toSpread: 499_998_500n,
      fromDecimals: 8,
      toDecimals: 6,
    })
  })

  /**
   * The whole point of the corridor: the solver derives the offer covenant that
   * the CLIENT will fund, from the terms it just quoted plus the two parameters
   * the client supplied. The address is the commitment — terms other than these
   * derive a different address, which this solver is not watching.
   */
  it('derives the offer covenant from the quoted terms and the client parameters', async () => {
    const seen: unknown[] = []
    const { service } = await harness({
      deriveOffer: (terms) => {
        seen.push(terms)
        return { pkScript: OFFER_SCRIPT, address: 'ark1qoffer' }
      },
    })
    await service.quote(request())
    expect(seen[0]).toMatchObject({
      wantAmount: 99_500_000_000n,
      wantAssetId: ASSET_A,
      offerAssetId: null,
      makerPkScript: PK_SCRIPT,
      makerPublicKey: XONLY,
    })
  })

  it('passes the negotiated contract version through to the derivation', async () => {
    const seen: (string | undefined)[] = []
    const { service } = await harness({
      deriveOffer: (_terms, contractVersion) => {
        seen.push(contractVersion)
        return { pkScript: OFFER_SCRIPT, address: 'ark1qoffer' }
      },
    })
    await service.quote(request({ contractVersion: RFQ_ASSET_SWAP_DIRECTED }))
    expect(seen[0]).toBe(RFQ_ASSET_SWAP_DIRECTED)
  })

  it.each([
    ['the negotiated version', { contractVersion: RFQ_ASSET_SWAP_DIRECTED }, RFQ_ASSET_SWAP_DIRECTED],
    ['NULL for a request that named none', {}, null],
  ])('persists %s and reads it back', async (_label, over, stored) => {
    const { service, store } = await harness()
    await service.quote(request(over))
    expect((await store.findByRfqId(RFQ_ID))?.contractVersion).toBe(stored)
  })

  it('derives on an accepted co-signer key and records it, refusing one it does not accept', async () => {
    const operator = 'ab'.repeat(32)
    const { service } = await harness({
      cosignerKey: async (requested) => (requested === operator ? operator : null),
      deriveOffer: (terms) => ({ pkScript: OFFER_SCRIPT, address: 'ark1qoffer', emulatorPubkey: terms.emulatorPubkey }),
    })
    expect(await service.quote(request({ emulatorPubkey: 'cd'.repeat(32) }))).toEqual({
      accepted: false,
      reason: 'unsupported_emulator_pubkey',
    })
    const outcome = await service.quote(request({ emulatorPubkey: operator }))
    if (!outcome.accepted) throw new Error('expected a quote')
    expect(outcome.swap.emulatorPubkey).toBe(operator)
  })

  it.each([
    ['a pair on another corridor', { pair: 'arkade:BTC->lightning:BTC' }],
    [
      'a pair with the same asset on both legs',
      {
        pair: `arkade:${ASSET_A}->arkade:${ASSET_A}`,
      },
    ],
    ['a market this deployment does not serve', { pair: `arkade:BTC->arkade:${'bb'.repeat(32)}0000` }],
  ])('refuses %s as unsupported_pair', async (_why, over) => {
    const { service } = await harness()
    expect(await service.quote(request(over))).toMatchObject({ accepted: false, reason: 'unsupported_pair' })
  })

  it('nets the carrier out of the payout when the operator prices it', async () => {
    const { service } = await harness({ markets: [{ ...MARKET, carrierSats: 330n }] })
    const outcome = await service.quote(request())
    expect(outcome).toMatchObject({ accepted: true })
    // 330 of the deposit's sats buy the carrier the asset payout rides on.
    expect((outcome as { swap: { toAmount: bigint } }).swap.toAmount).toBe(99_499_671_650n)
  })

  it('charges each market its own carrier, so no service-wide figure can stand in', async () => {
    const { service } = await harness({
      markets: [
        { ...MARKET, carrierSats: 330n },
        { ...MARKET, symbol: 'USDB', quote: ASSET_B, carrierSats: 0n },
      ],
      balance: async () =>
        new Map([
          [ASSET_A, 10n ** 18n],
          [ASSET_B, 10n ** 18n],
        ]),
      newId: sequentialIds(),
      deriveOffer: perClientOffer,
    })
    const priced = await service.quote(request())
    const free = await service.quote(
      request({ pair: `arkade:BTC->arkade:${ASSET_B}`, rfqId: 'f'.repeat(64), makerPublicKey: 'c'.repeat(64) }),
    )
    expect(priced.accepted && priced.carrierSats).toBe(330n)
    expect(free.accepted && free.carrierSats).toBe(0n)
    expect(priced.accepted && free.accepted && priced.swap.toAmount < free.swap.toAmount).toBe(true)
  })

  it('quotes exact-out, binding the payout the client named', async () => {
    const { service } = await harness()
    const outcome = await service.quote(request({ amount: 1_000_000n, amountSide: 'to' }))
    expect(outcome).toMatchObject({ accepted: true })
    expect((outcome as { swap: { toAmount: bigint } }).swap.toAmount).toBe(1_000_000n)
  })

  /** An unreadable feed must never become a free fill. */
  it('refuses when the price feed cannot be read', async () => {
    const { service } = await harness({
      fetchPrice: async () => {
        throw new Error('feed down')
      },
    })
    expect(await service.quote(request())).toMatchObject({ accepted: false, reason: 'price_unavailable' })
  })

  it('reads the feed named by the direction being quoted', async () => {
    const fetchPrice = vi.fn(async () => ({ mantissa: 100_000n, scale: 0 }))
    const { service } = await harness({
      markets: [
        {
          ...MARKET,
          buyBaseFeedUrl: 'https://feed.example/buy',
          buyBasePricePath: '/buy',
        },
      ],
      balance: async () =>
        new Map<string | null, bigint>([
          [null, 10n ** 18n],
          [ASSET_A, 10n ** 18n],
        ]),
      fetchPrice,
      deriveOffer: perClientOffer,
      newId: sequentialIds(),
    })
    expect(await service.quote(request())).toMatchObject({ accepted: true })
    expect(fetchPrice).toHaveBeenLastCalledWith('https://feed.example/btc', 'price')
    expect(
      await service.quote(
        request({
          rfqId: 'e'.repeat(64),
          pair: `arkade:${ASSET_A}->arkade:BTC`,
          amount: 100_000_000n,
          makerPublicKey: 'c'.repeat(64),
        }),
      ),
    ).toMatchObject({ accepted: true })
    expect(fetchPrice).toHaveBeenLastCalledWith('https://feed.example/buy', '/buy')
  })

  /**
   * A quote-time pre-check is permitted by § 9 and is not sufficient — the same
   * gate runs again at action time. Quoting a swap the float cannot cover would
   * be committing to a price this solver already knows it cannot honour.
   */
  it('refuses when the float already cannot cover the payout', async () => {
    const { service } = await harness({ balance: async () => new Map([[ASSET_A, 1n]]) })
    expect(await service.quote(request())).toMatchObject({ accepted: false, reason: 'insufficient_inventory' })
  })

  it('refuses payout_below_dust, a sats payout under the smallest output arkd funds', async () => {
    const balance = async () => new Map<string | null, bigint>([[null, 10n ** 18n]])
    const satsOut = request({ pair: `arkade:${ASSET_A}->arkade:BTC` })
    const quoted = await (await harness({ balance })).service.quote(satsOut)
    if (!quoted.accepted) throw new Error(quoted.reason)
    const floored = async (minOutputSats: bigint) => (await harness({ balance, minOutputSats })).service.quote(satsOut)
    expect(await floored(quoted.swap.toAmount + 1n)).toEqual({ accepted: false, reason: 'payout_below_dust' })
    expect(await floored(quoted.swap.toAmount)).toMatchObject({ accepted: true })
  })

  it('leaves an asset payout alone, whatever the sats floor', async () => {
    const { service } = await harness({ minOutputSats: 10n ** 30n })
    expect(await service.quote(request())).toMatchObject({ accepted: true })
  })

  /**
   * The bound that applies is the one for the direction being quoted, read in
   * the units of the leg actually being paid out. A market bounded generously
   * in one direction and closed in the other must serve exactly one of them.
   */
  it('applies the bounds of the direction being quoted, in that leg units', async () => {
    const { service } = await harness({
      markets: [{ ...MARKET, sellBase: { min: 1n, max: 10n ** 24n }, buyBase: { min: 1n, max: 1n } }],
    })
    // BTC in, asset out — the generous direction.
    expect(await service.quote(request())).toMatchObject({ accepted: true })
    // Asset in, sats out — bounded to a single sat, so this size is refused.
    expect(
      await service.quote(
        request({
          rfqId: 'f'.repeat(64),
          pair: `arkade:${ASSET_A}->arkade:BTC`,
          amount: 100_000_000_000n,
        }),
      ),
    ).toMatchObject({ accepted: false, reason: 'amount_out_of_range' })
  })

  /**
   * `max: 0n` disables a direction rather than meaning unbounded — the same
   * convention `ops/assetOffers.ts` states, so a market can be one-way without
   * being two entries.
   */
  it('treats a zero max as a closed direction, not an open one', async () => {
    const { service } = await harness({ markets: [{ ...MARKET, sellBase: { min: 0n, max: 0n } }] })
    expect(await service.quote(request())).toMatchObject({ accepted: false, reason: 'amount_out_of_range' })
  })

  it('refuses a second negotiation reusing one rfq_id', async () => {
    const { service } = await harness({ newId: sequentialIds() })
    await service.quote(request())
    expect(await service.quote(request({ makerPublicKey: 'c'.repeat(64) }))).toMatchObject({
      accepted: false,
      reason: 'duplicate_swap',
    })
  })

  it('lets an unexpected write failure surface instead of calling it a duplicate', async () => {
    const { service, store } = await harness()
    vi.spyOn(store, 'insertQuote').mockRejectedValueOnce(new TypeError('quote construction is broken'))
    await expect(service.quote(request())).rejects.toThrow(/quote construction is broken/)
  })

  it('answers a lost race without logging it as a failure', async () => {
    const failures: unknown[] = []
    const { service, store } = await harness({ onError: (_id, error) => failures.push(error) })
    vi.spyOn(store, 'insertQuote').mockRejectedValueOnce(
      new UniqueConstraintError('UNIQUE constraint failed: asset_rfq_swap.rfq_id'),
    )
    expect(await service.quote(request())).toMatchObject({ accepted: false, reason: 'duplicate_swap' })
    expect(failures).toEqual([])
  })

  it('lets a non-constraint failure whose message says UNIQUE surface', async () => {
    const { service, store } = await harness()
    vi.spyOn(store, 'insertQuote').mockRejectedValueOnce(new TypeError('UNIQUE quote construction failed'))
    await expect(service.quote(request())).rejects.toThrow(TypeError)
  })

  it('does not record a row when it refuses', async () => {
    const { service, store } = await harness()
    await service.quote(request({ pair: 'arkade:BTC->arkade:BTC' }))
    expect(await store.listNonTerminal()).toHaveLength(0)
  })
})

describe('tick — driving a negotiation', () => {
  it.each([
    [true, 'filled'],
    [false, 'refused'],
  ])('uses only its recorded two-asset deposit when the deposit is still live = %s', async (stillLive, state) => {
    const first = deposit({ vout: 1, sats: 330n, assets: [{ assetId: ASSET_A, amount: 100n }] })
    const second = { ...first, vout: 2, sats: 331n }
    let observed = [first]
    const { service, store, settled } = await harness({
      markets: [{ ...MARKET, base: ASSET_A, quote: ASSET_B, baseDecimals: 6 }],
      balance: async () => new Map([[ASSET_B, 10n ** 18n]]),
      depositAt: async (_script, _leg, matches) => observed.find((candidate) => matches?.(candidate)) ?? null,
    })
    try {
      const outcome = await service.quote(
        request({
          pair: `arkade:${ASSET_A}->arkade:${ASSET_B}`,
          amount: 100n,
          contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE,
        }),
      )
      if (!outcome.accepted) throw new Error('expected a quote')
      const { id } = outcome.swap
      await service.tick(id)
      expect(await store.get(id)).toMatchObject({ state: 'funded', depositVout: 1 })
      observed = stillLive ? [second, first] : [second]
      await service.tick(id)
      expect(await store.get(id)).toMatchObject({ state, depositVout: 1 })
      expect(settled).toEqual(stillLive ? [id] : [])
    } finally {
      await store.close()
    }
  })

  it('leaves a quoted row alone while nothing is funded and the quote is live', async () => {
    const { service, store } = await harness()
    await service.quote(request())
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('quoted')
  })

  /**
   * § 5: a quote that lapses unfunded expires. Nothing was ever at stake, so
   * the row is `refused` rather than stuck — and no refund is owed, because
   * nothing was deposited.
   */
  it('expires a quote nobody funded', async () => {
    const { service, store, tick } = await harness()
    await service.quote(request())
    tick(1_031)
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'refused' })
    expect((await store.get('swap-1')).failureReason).toMatch(/expired/)
  })

  it('records the deposit and moves to funded when one appears', async () => {
    const { service, store } = await harness({ depositAt: async () => deposit() })
    await service.quote(request())
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', depositTxid: 'ff'.repeat(32), depositVout: 0 })
  })

  it('re-points the row at the outpoint it decided about before filling', async () => {
    const spent: (string | null)[] = []
    let live = deposit({ txid: 'aa'.repeat(32) })
    const { service, store } = await harness({
      depositAt: async () => live,
      settle: async (row) => {
        spent.push(row.depositTxid)
        return 'fa'.repeat(32)
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    expect((await store.get('swap-1')).depositTxid).toBe('aa'.repeat(32))
    live = deposit({ txid: 'bb'.repeat(32), vout: 3, sats: 200_000_000n })
    await service.tick('swap-1')
    expect(spent).toEqual(['bb'.repeat(32)])
    expect(await store.get('swap-1')).toMatchObject({ depositTxid: 'bb'.repeat(32), depositVout: 3 })
  })

  it('fills a funded row and records the fill txid', async () => {
    const { service, store, settled } = await harness({ depositAt: async () => deposit() })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(settled).toEqual(['swap-1'])
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fa'.repeat(32) })
  })

  /**
   * THE ACTION-TIME GATE, and the reason it cannot be inherited from quote
   * time. The covenant obliges the full payout whatever was deposited, so
   * filling against a short deposit pays the quoted amount for less than the
   * quoted input — out of this solver's own float.
   */
  it('never fills against a deposit short of the quoted amount', async () => {
    const { service, store, settled } = await harness({
      depositAt: async () => deposit({ sats: 99_999_999n }),
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(settled).toEqual([])
    expect((await store.get('swap-1')).state).toBe('refused')
  })

  /**
   * § 5's late-funding rule, which bites hardest on a cross-asset pair: the
   * solver is short the market for the whole window, so filling a lapsed quote
   * is filling at a price the market has already left. The client is not
   * stranded — it reclaims with `cancel`, a 2-of-2 needing no solver signature.
   */
  it('never fills a deposit that arrived after the quote expired', async () => {
    const { service, store, settled, tick } = await harness({ depositAt: async () => deposit() })
    await service.quote(request())
    tick(1_031)
    await service.tick('swap-1')
    expect(settled).toEqual([])
    expect((await store.get('swap-1')).state).toBe('refused')
  })

  it('refuses to fill when the float has drained since quoting', async () => {
    let held = 10n ** 18n
    const { service, store, settled } = await harness({
      depositAt: async () => deposit(),
      balance: async () => new Map([[ASSET_A, held]]),
    })
    await service.quote(request())
    await service.tick('swap-1')
    held = 1n
    await service.tick('swap-1')
    expect(settled).toEqual([])
    expect((await store.get('swap-1')).state).toBe('refused')
  })

  /**
   * Stuck-over-silence (§ 8). A `settle` that threw may still have been
   * submitted, so the row must land somewhere a human looks — never in a state
   * a later sweep would retry, which is how a solver double-spends its float.
   */
  it('parks a fill that threw as stuck, not as a retryable failure', async () => {
    const { service, store } = await harness({
      depositAt: async () => deposit(),
      settle: async () => {
        throw new Error('emulator refused')
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'stuck' })
    expect((await store.get('swap-1')).failureReason).toMatch(/emulator refused/)
  })

  it('hands the settle a latch for its own row, and leaves the row latched', async () => {
    let atSettle: Record<string, unknown> = {}
    const { service, store } = await harness({
      depositAt: async () => deposit(),
      settle: async (row, options) => {
        atSettle = { state: row.state, phase: row.fillPhase }
        expect(await options?.markSubmitting?.()).toBe(true)
        return 'fa'.repeat(32)
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(atSettle).toEqual({ state: 'filling', phase: 'selecting' })
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillPhase: 'submitting' })
  })

  it('refuses the latch when the quote lapsed between the fill decision and the submission', async () => {
    let at: (seconds: number) => void = () => {}
    const built = await harness({
      depositAt: async () => deposit(),
      settle: async (_row, options) => {
        at(1_100)
        if (!(await options?.markSubmitting?.())) throw new OfferNotSubmittedError('quote lapsed before submission')
        return 'fa'.repeat(32)
      },
    })
    at = built.tick

    await built.service.quote(request())
    await built.service.tick('swap-1')
    await built.service.tick('swap-1')

    expect(await built.store.get('swap-1')).toMatchObject({ state: 'funded', fillPhase: null })
  })

  it('walks the latch back when its write lands past the quote deadline', async () => {
    let at: (seconds: number) => void = () => {}
    const submitted: string[] = []
    const built = await harness({
      depositAt: async () => deposit(),
      settle: async (_row, options) => {
        if (!(await options?.markSubmitting?.())) throw new OfferNotSubmittedError('quote lapsed at the latch')
        submitted.push('fill')
        return 'fa'.repeat(32)
      },
    })
    at = built.tick
    const latch = built.store.markSubmitting.bind(built.store)
    vi.spyOn(built.store, 'markSubmitting').mockImplementation(async (id) => {
      const landed = await latch(id)
      at(1_100)
      return landed
    })

    await built.service.quote(request())
    await built.service.tick('swap-1')
    await built.service.tick('swap-1')

    expect(submitted).toEqual([])
    expect(await built.store.get('swap-1')).toMatchObject({ state: 'funded', fillPhase: null })
  })

  it('walks a row a restart left mid-selection back to funded', async () => {
    const { service, store, settled } = await harness({ depositAt: async () => deposit() })
    await service.quote(request())
    await service.tick('swap-1')
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    await service.tick('swap-1')
    expect(settled).toEqual([])
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', fillPhase: null })
  })

  it('still escalates a row whose attempt reached the submission', async () => {
    const { service, store } = await harness({ depositAt: async () => deposit() })
    await service.quote(request())
    await service.tick('swap-1')
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'submitting' })
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'stuck' })
  })

  it('leaves that row for the journal while an unsent attempt owes it the latch', async () => {
    const unsentDirectFill = vi.fn(async () => true)
    const { service, store } = await harness({ depositAt: async () => deposit(), unsentDirectFill })
    await service.quote(request())
    await service.tick('swap-1')
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'submitting' })
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'filling', fillPhase: 'submitting' })
    expect(unsentDirectFill).toHaveBeenCalledWith(expect.objectContaining({ id: 'swap-1' }))
  })

  it('escalates a row found still filling to stuck rather than resubmitting', async () => {
    // A crash between submitting and recording leaves `filling`. Whether the
    // spend landed is not knowable from here, and guessing either way risks
    // paying twice.
    const { service, store, settled } = await harness({ depositAt: async () => deposit() })
    await service.quote(request())
    await service.tick('swap-1')
    await store.transition('swap-1', 'funded', 'filling')
    await service.tick('swap-1')
    expect(settled).toEqual([])
    expect((await store.get('swap-1')).state).toBe('stuck')
  })

  it('is re-entrant on a terminal row', async () => {
    const { service, store } = await harness()
    await service.quote(request())
    await store.fail('swap-1', 'quoted', 'declined')
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('refused')
  })
})

describe('a fill the float cannot fund yet', () => {
  const busy = () => new OfferNotSubmittedError('no spendable coins to pay the maker 1000 sats')

  const funded = async (over: Partial<AssetRfqDeps> = {}) => {
    const built = await harness({ depositAt: async () => deposit(), ...over })
    await built.service.quote(request())
    await built.service.tick('swap-1')
    return built
  }

  it('walks the row back to funded rather than parking it stuck', async () => {
    const errors: unknown[] = []
    const { service, store } = await funded({
      settle: async () => {
        throw busy()
      },
      onError: (_id, error) => void errors.push(error),
    })
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', fillTxid: null, failureReason: null })
    expect(errors).toEqual([])
  })

  it('reports every deferral, so a quote that lapses on a pinned float still names why', async () => {
    const deferred: string[] = []
    const { service } = await funded({
      settle: async () => {
        throw busy()
      },
      onDeferred: (id, error) => void deferred.push(`${id}: ${(error as Error).message}`),
    })
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(deferred).toEqual([
      'swap-1: no spendable coins to pay the maker 1000 sats',
      'swap-1: no spendable coins to pay the maker 1000 sats',
    ])
  })

  it('fills it on a later tick, submitting exactly once', async () => {
    let pinned = true
    const settled: string[] = []
    const { service, store } = await funded({
      settle: async (row) => {
        if (pinned) throw busy()
        settled.push(row.id)
        return 'fa'.repeat(32)
      },
    })
    await service.tick('swap-1')
    pinned = false
    await service.tick('swap-1')
    expect(settled).toEqual(['swap-1'])
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fa'.repeat(32) })
  })

  it('stops retrying at valid_until, ending refused', async () => {
    const { service, store, tick } = await funded({
      settle: async () => {
        throw busy()
      },
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('funded')
    tick(1_031)
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'refused' })
  })

  it('does not mark a deferral against the market', async () => {
    const { service, store } = await funded({
      settle: async () => {
        throw busy()
      },
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).fillPriceMantissa).toBeNull()
  })

  it('gates on the TYPE, not the message — a plain error reading the same way still sticks', async () => {
    const { service, store } = await funded({
      settle: async () => {
        throw new Error('no spendable coins to pay the maker 1000 sats')
      },
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('stuck')
  })

  it('leaves the row alone when another worker moved it inside the settle, and logs no deferral', async () => {
    let moved: (() => Promise<void>) | null = null
    const deferred: string[] = []
    const built = await funded({
      settle: async () => {
        await moved?.()
        throw busy()
      },
      onDeferred: (id) => void deferred.push(id),
    })
    moved = async () => {
      await built.store.transition('swap-1', 'filling', 'stuck', { failure_reason: 'another worker' })
    }
    await built.service.tick('swap-1')
    expect(await built.store.get('swap-1')).toMatchObject({ state: 'stuck', failureReason: 'another worker' })
    expect(deferred).toEqual([])
  })

  it('is WIRED to the log on the shipped daemon', () => {
    const services = readFileSync(
      fileURLToPath(new URL('../../packages/solver-app/src/ops/services.ts', import.meta.url)),
      'utf8',
    )
    expect(services).toMatch(/onDeferred:\s*\([^)]*\)\s*=>\s*log\(`asset rfq \$\{\w+\} deferred/)
  })

  it("waits out the journal attempt still holding this row's own pins, rather than refusing", async () => {
    let pinned = false
    const unsentDirectFill = vi.fn(async () => pinned)
    // A pinned coin is out of `available`, exactly as `offerInventoryFor` reads it.
    const { service, store } = await funded({
      balance: async () => new Map([[ASSET_A, pinned ? 0n : 10n ** 18n]]),
      unsentDirectFill,
    })
    pinned = true
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', failureReason: null })
    expect(unsentDirectFill).toHaveBeenCalledWith({
      id: 'swap-1',
      depositTxid: deposit().txid,
      depositVout: 0,
      offerPkScript: OFFER_SCRIPT,
    })
    pinned = false
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fa'.repeat(32) })
  })

  it('asks the journal BEFORE the float, so a release mid-read cannot strand a stale shortage', async () => {
    let reads = 0
    let pinned = true
    const { service, store } = await funded({
      balance: async () => {
        reads += 1
        if (reads === 1) return new Map([[ASSET_A, 10n ** 18n]])
        // The sweep acknowledges and releases the pins while this very read is still out.
        pinned = false
        return new Map([[ASSET_A, 0n]])
      },
      unsentDirectFill: async () => pinned,
    })
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', failureReason: null })
  })

  it('refuses the shortage once the journal holds no unsent attempt for the row', async () => {
    let short = false
    const { service, store } = await funded({
      balance: async () => new Map([[ASSET_A, short ? 0n : 10n ** 18n]]),
      unsentDirectFill: async () => false,
    })
    short = true
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({
      state: 'refused',
      failureReason: 'not filled: insufficient_inventory',
    })
  })

  it('waits out an attempt that owes this row, rather than claiming the row and deferring it', async () => {
    let owed = true
    const deferred: string[] = []
    const settle = vi.fn(async () => {
      if (owed) throw busy()
      return 'fa'.repeat(32)
    })
    const { service, store } = await funded({
      settle,
      unsentDirectFill: async () => owed,
      onDeferred: (id) => void deferred.push(id),
    })
    await service.tick('swap-1')
    expect(settle).not.toHaveBeenCalled()
    expect(deferred).toEqual([])
    expect(await store.get('swap-1')).toMatchObject({
      state: 'funded',
      fillPhase: null,
      depositTxid: deposit().txid,
      depositVout: 0,
      failureReason: null,
    })
    owed = false
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fa'.repeat(32) })
  })

  it('keeps the outpoint the owed attempt holds, rather than re-pointing the row at a larger deposit', async () => {
    const first = deposit({ txid: 'aa'.repeat(32) })
    let live = first
    const settle = vi.fn(async () => {
      throw busy()
    })
    const { service, store } = await funded({
      depositAt: async () => live,
      settle,
      unsentDirectFill: async (proof) => proof.depositTxid === first.txid && proof.depositVout === first.vout,
    })
    live = deposit({ txid: 'bb'.repeat(32), vout: 3, sats: 200_000_000n })
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({
      state: 'funded',
      depositTxid: first.txid,
      depositVout: first.vout,
    })
    expect(settle).not.toHaveBeenCalled()
  })

  it('refuses a lapsed quote the journal still owes an attempt for', async () => {
    const { service, store, tick } = await funded({ unsentDirectFill: async () => true })
    tick(1_031)
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'refused', failureReason: 'not filled: quote_expired' })
  })

  const unreadableJournal = async () => {
    throw new Error('the direct-fill journal could not be read')
  }

  it('refuses a lapsed quote the journal could not be read for', async () => {
    const errors: unknown[] = []
    const { service, store, tick } = await funded({
      unsentDirectFill: unreadableJournal,
      onError: (_id, error) => void errors.push(error),
    })
    tick(1_031)
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'refused', failureReason: 'not filled: quote_expired' })
    expect(errors.map((error) => (error as Error).message)).toEqual(['the direct-fill journal could not be read'])
  })

  it('spends nothing against a journal it could not read, and reports why', async () => {
    const errors: unknown[] = []
    const { service, store, settled } = await funded({
      unsentDirectFill: unreadableJournal,
      onError: (_id, error) => void errors.push(error),
    })
    await service.tick('swap-1')
    expect(settled).toEqual([])
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', failureReason: null })
    expect(errors.map((error) => (error as Error).message)).toEqual(['the direct-fill journal could not be read'])
  })

  it('defers a shortage while the journal is unreadable, rather than refusing on a pin it cannot see', async () => {
    let short = false
    const errors: unknown[] = []
    const { service, store } = await funded({
      balance: async () => new Map([[ASSET_A, short ? 0n : 10n ** 18n]]),
      unsentDirectFill: unreadableJournal,
      onError: (_id, error) => void errors.push(error),
    })
    short = true
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', failureReason: null })
    expect(errors.map((error) => (error as Error).message)).toEqual(['the direct-fill journal could not be read'])
  })
})

describe('tickAll — the periodic pass', () => {
  it('drives every non-terminal row and answers which', async () => {
    const { service, store, tick } = await harness({
      newId: sequentialIds(),
      deriveOffer: perClientOffer,
    })
    await service.quote(request())
    await service.quote(request({ rfqId: 'f'.repeat(64), makerPublicKey: 'c'.repeat(64) }))
    tick(1_031)
    expect((await service.tickAll()).sort()).toEqual(['swap-1', 'swap-2'])
    expect(await store.listNonTerminal()).toHaveLength(0)
  })

  /**
   * The reason `tickAll` is required rather than `findRecoverable` + `tick` in
   * a loop: a row waiting on a DEADLINE sees no script activity, so only a
   * periodic pass moves it. Without this, a quote nobody funded would sit in
   * `quoted` for ever.
   */
  it('expires a lapsed quote that no script activity would ever wake', async () => {
    const { service, store, tick } = await harness()
    await service.quote(request())
    tick(9_999)
    await service.tickAll()
    expect((await store.get('swap-1')).state).toBe('refused')
  })

  it('isolates one failing row from the rest of the sweep', async () => {
    let calls = 0
    const { service, store } = await harness({
      newId: sequentialIds(),
      deriveOffer: perClientOffer,
      depositAt: async () => {
        calls += 1
        if (calls === 1) throw new Error('indexer blip')
        return null
      },
    })
    await service.quote(request())
    await service.quote(request({ rfqId: 'f'.repeat(64), makerPublicKey: 'c'.repeat(64) }))
    await expect(service.tickAll()).resolves.toBeDefined()
    // The second row was still visited despite the first throwing.
    expect(calls).toBe(2)
    expect(await store.listNonTerminal()).toHaveLength(2)
  })
})

describe('the approval gate on asset RFQ fills', () => {
  /** What the default quote obliges this solver to pay out, in ASSET_A units. */
  const PAYOUT = 99_500_000_000n

  const gateWith = (assetThresholds?: ReadonlyMap<string, bigint>, thresholdSats: number | null = null) => {
    const requests: SwapApprovalRequest[] = []
    return {
      requests,
      gate: approvalGateFor({
        thresholdSats,
        assetThresholds,
        corridor: 'arkade asset RFQ',
        store: {
          isSwapApproved: async () => false,
          recordApprovalRequest: async (request) => {
            requests.push(request)
            return true
          },
        },
      }),
    }
  }

  const driven = async (gate: ReturnType<typeof gateWith>['gate']) => {
    const built = await harness({ depositAt: async () => deposit(), approvalGate: gate })
    await built.service.quote(request())
    await built.service.tick('swap-1')
    await built.service.tick('swap-1')
    return built
  }

  it('settles nothing AT the asset threshold, leaving the row funded and reclaimable', async () => {
    const { requests, gate } = gateWith(new Map([[ASSET_A, PAYOUT]]))
    const { store, settled } = await driven(gate)

    expect(settled).toEqual([])
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded' })
    expect(requests).toEqual([{ swapId: 'swap-1', corridor: 'arkade asset RFQ', assetId: ASSET_A, amount: PAYOUT }])
  })

  it('settles ONE UNIT below the threshold, recording nothing', async () => {
    const { requests, gate } = gateWith(new Map([[ASSET_A, PAYOUT + 1n]]))
    const { store, settled } = await driven(gate)

    expect(settled).toEqual(['swap-1'])
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled' })
    expect(requests).toEqual([])
  })

  it('is untouched by APPROVAL_THRESHOLD_SATS, which speaks a different unit', async () => {
    const { requests, gate } = gateWith(undefined, 1)
    const { settled } = await driven(gate)

    expect(settled).toEqual(['swap-1'])
    expect(requests).toEqual([])
  })
})

describe('the market mark', () => {
  it('records the price the quote FIXED, not the feed it came from', async () => {
    const { service, store } = await harness()
    await service.quote(request())

    const row = await store.get('swap-1')
    // 1 BTC in, 99,500 USDA out at 50bps against a feed of 100,000 — carried at
    // the feed's scale plus the headroom that keeps a coarse feed from
    // quantising the price into nonsense.
    expect(row.quoteImpliedScale).toBe(0 + IMPLIED_PRICE_HEADROOM)
    expect(row.quoteImpliedMantissa).toBe(99_500n * 10n ** BigInt(IMPLIED_PRICE_HEADROOM))
    expect(row.quoteGivesBase).toBe(true)
    // Storing the feed instead is the tautology this replaced: the payout is
    // derived FROM it, so the two can never disagree by more than the spread.
    expect(row.quoteImpliedMantissa).not.toBe(100_000n)
  })

  it('records the same price whether or not the carrier is priced', async () => {
    const struck = async (carrierSats: bigint) => {
      const { service, store } = await harness({ markets: [{ ...MARKET, carrierSats }] })
      await service.quote(request({ amount: 50_000n }))
      return store.get('swap-1')
    }
    const off = await struck(0n)
    const on = await struck(330n)
    expect(on.quoteImpliedMantissa).toBe(off.quoteImpliedMantissa)
    expect(on.quoteImpliedMantissa).toBe(99_500n * 10n ** BigInt(IMPLIED_PRICE_HEADROOM))
    expect(on.toAmount).not.toBe(off.toAmount)
  })

  it('reads the feed again when the fill lands, and keeps that second number', async () => {
    let reads = 0
    const { service, store } = await harness({
      depositAt: async () => deposit(),
      fetchPrice: async () => {
        reads += 1
        return reads === 1 ? { mantissa: 100_000n, scale: 0 } : { mantissa: 90_000n, scale: 0 }
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')

    expect(await store.get('swap-1')).toMatchObject({
      state: 'filled',
      quoteImpliedMantissa: 99_500n * 10n ** BigInt(IMPLIED_PRICE_HEADROOM),
      fillPriceMantissa: 90_000n,
      fillPriceScale: 0,
    })
  })

  // Quoting reads the live list and the mark read the boot one, so a market added
  // after boot quoted correctly and then went unmarked forever — a P&L loss, not a money one.
  it('marks a fill on a market added live, not only one present at boot', async () => {
    const errors: unknown[][] = []
    const { service, store } = await harness({
      markets: [],
      depositAt: async () => deposit(),
      onError: (id, error) => errors.push([id, error]),
    })
    await service.replaceMarkets([MARKET])
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')

    expect(errors).toEqual([])
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillPriceMantissa: 100_000n })
  })

  /**
   * The property that must never regress. A price feed is a third party, and a
   * swap whose money has already moved must not be reported as anything other
   * than filled because that third party was unreachable.
   *
   * The ERROR CHANNEL is what makes this test discriminating, and the row state
   * is not: an unguarded read throws into the fill's own catch, whose
   * `fail(id, 'filling', …)` is a compare-and-swap that no-ops against a row
   * already `filled`. The state therefore looks identical either way, and only
   * the reported fault distinguishes a feed being down from a swap going wrong.
   */
  it('still FILLS when the feed cannot be read as the fill lands, and blames the FEED', async () => {
    let reads = 0
    const errors: unknown[][] = []
    const { service, store, settled } = await harness({
      depositAt: async () => deposit(),
      onError: (id, error) => errors.push([id, error]),
      fetchPrice: async () => {
        reads += 1
        if (reads > 1) throw new Error('the feed is down')
        return { mantissa: 100_000n, scale: 0 }
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')

    expect(settled).toEqual(['swap-1'])
    expect(await store.get('swap-1')).toMatchObject({
      state: 'filled',
      fillTxid: 'fa'.repeat(32),
      // Unmeasured, never zero.
      fillPriceMantissa: null,
    })
    expect(errors.map(([id]) => id)).toEqual(['price'])
  })

  /**
   * `updated_at` is settlement time on this corridor — `assetRfqEconomics` reads
   * it as `settledAt`, so it sets `durationSeconds`, the x-axis of the very
   * chart the mark is plotted on. Bumping it by the feed's latency would stretch
   * every MARKED fill's duration and only the marked ones, biasing exactly the
   * rows being compared against each other. It also windows `ledgerRows` and is
   * published to the client in `rfq_status`.
   */
  it('does not move settlement time when it records the mark', async () => {
    let reads = 0
    const { service, store, tick } = await harness({
      depositAt: async () => deposit(),
      fetchPrice: async () => {
        reads += 1
        // The clock advances while the feed is being read, as a real one does.
        if (reads > 1) tick(9_999)
        return { mantissa: 100_000n, scale: 0 }
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')

    const row = await store.get('swap-1')
    expect(row.fillPriceMantissa).toBe(100_000n)
    expect(row.updatedAt).not.toBe(9_999)
  })

  it('does not mark a fill against a price of zero', async () => {
    let reads = 0
    const { service, store } = await harness({
      depositAt: async () => deposit(),
      fetchPrice: async () => {
        reads += 1
        return reads === 1 ? { mantissa: 100_000n, scale: 0 } : { mantissa: 0n, scale: 0 }
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')

    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillPriceMantissa: null })
  })
})

describe('replaceMarkets', () => {
  it('starts quoting a market that was empty at construction', async () => {
    const { service } = await harness({ markets: [] })
    expect(await service.quote(request())).toMatchObject({ accepted: false, reason: 'unsupported_pair' })
    await service.replaceMarkets([MARKET])
    expect(await service.quote(request())).toMatchObject({ accepted: true })
  })

  it('refuses new quotes after the market is dropped, and fills the in-flight one at quoted terms', async () => {
    const { service, store, settled } = await harness({ depositAt: async () => deposit() })
    const quoted = await service.quote(request())
    if (!quoted.accepted) throw new Error('expected a quote')
    const { fromAmount, toAmount } = quoted.swap
    await service.replaceMarkets([])
    expect(await service.quote(request({ rfqId: 'f'.repeat(64) }))).toMatchObject({
      accepted: false,
      reason: 'unsupported_pair',
    })
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(settled).toEqual(['swap-1'])
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fromAmount, toAmount })
  })

  it('does not restate an issued outcome when the serve list is swapped behind it', async () => {
    const { service } = await harness({
      markets: [{ ...MARKET, carrierSats: 330n }],
      newId: sequentialIds(),
      deriveOffer: perClientOffer,
    })
    const quoted = service.quote(request())
    const swapping = service.replaceMarkets([{ ...MARKET, carrierSats: 0n }])
    const outcome = await quoted
    expect(outcome.accepted && outcome.carrierSats).toBe(330n)
    await swapping
    // Premise: the swap really landed, so the 330n above is a captured figure and not a no-op.
    const next = await service.quote(request({ rfqId: 'f'.repeat(64), makerPublicKey: 'c'.repeat(64) }))
    expect(next.accepted && next.carrierSats).toBe(0n)
  })

  it('waits for an in-flight quote before swapping the list', async () => {
    let release!: (price: { mantissa: bigint; scale: number }) => void
    const blocked = new Promise<{ mantissa: bigint; scale: number }>((resolve) => {
      release = resolve
    })
    const { service } = await harness({ fetchPrice: () => blocked })
    const quoting = service.quote(request())
    let replaced = false
    const replacing = service.replaceMarkets([]).then(() => {
      replaced = true
    })
    await Promise.resolve()
    expect(replaced).toBe(false)
    release({ mantissa: 100_000n, scale: 0 })
    expect(await quoting).toMatchObject({ accepted: true })
    await replacing
    expect(replaced).toBe(true)
    expect(await service.quote(request({ rfqId: 'f'.repeat(64) }))).toMatchObject({
      accepted: false,
      reason: 'unsupported_pair',
    })
  })
})

/** The fake `settle` latches before it throws, or the walk-backs no-op. */
describe('a fill arkd rejected as already spent', () => {
  const funded = async (over: Partial<AssetRfqDeps> = {}) => {
    const built = await harness({ depositAt: async () => deposit(), ...over })
    await built.service.quote(request())
    await built.service.tick('swap-1')
    return built
  }

  const rejecting =
    (error: () => Error) => async (_row: unknown, options?: { markSubmitting?: () => Promise<boolean> }) => {
      await options?.markSubmitting?.()
      throw error()
    }

  const spent = (outpoints: string[], depositSpent: boolean) =>
    new OfferSubmitRejectedError(
      `arkd refused the fill: ${outpoints.join(', ')} already spent`,
      outpoints,
      depositSpent,
    )

  it('refuses the row with a neutral reason when the DEPOSIT was spent elsewhere', async () => {
    const errors: unknown[] = []
    const { service, store } = await funded({
      settle: rejecting(() => spent([`${'ff'.repeat(32)}:0`], true)),
      onError: (_id, error) => void errors.push(error),
    })
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({
      state: 'refused',
      fillTxid: null,
      failureReason: DEPOSIT_SPENT_REASON,
    })
    expect((await store.get('swap-1')).failureReason).not.toMatch(/taker/i)
    expect(errors).toEqual([])
  })

  it('stays silent when another writer moved the row before the exit lands', async () => {
    const errors: unknown[] = []
    let store!: Awaited<ReturnType<typeof funded>>['store']
    const built = await funded({
      settle: async (_row: unknown, options?: { markSubmitting?: () => Promise<boolean> }) => {
        await options?.markSubmitting?.()
        await store.fail('swap-1', 'filling', 'parked by recovery')
        throw spent([`${'ff'.repeat(32)}:0`], true)
      },
      onError: (_id, error) => void errors.push(error),
    })
    store = built.store
    await built.service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'stuck', failureReason: 'parked by recovery' })
    expect(errors).toEqual([])
  })

  it('walks the row back to funded when one of OUR coins was the one spent', async () => {
    const deferred: string[] = []
    const { service, store } = await funded({
      settle: rejecting(() => spent([`${'99'.repeat(32)}:1`], false)),
      onDeferred: (id) => void deferred.push(id),
    })
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', fillTxid: null, failureReason: null })
    expect(deferred).toEqual(['swap-1'])
  })

  it('fills on the next tick once the coin race is over, submitting exactly once', async () => {
    let racing = true
    const settled: string[] = []
    const { service, store } = await funded({
      settle: async (row, options) => {
        await options?.markSubmitting?.()
        if (racing) throw spent([`${'99'.repeat(32)}:1`], false)
        settled.push(row.id)
        return 'fa'.repeat(32)
      },
    })
    await service.tick('swap-1')
    racing = false
    await service.tick('swap-1')
    expect(settled).toEqual(['swap-1'])
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fa'.repeat(32) })
  })

  it('still sticks every other failure, because only a rejection proves nothing was sent', async () => {
    const { service, store } = await funded({
      settle: rejecting(() => new Error('Failed to submit tx to emulator: something else entirely')),
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('stuck')
  })
})

/** Both remaining timings sit above the submission, so the row walks back and
 * § 9's gate ends it from its OWN fresh read. */
describe('a lost race caught before the submission', () => {
  const INCIDENT_DEPOSIT = '7da3508518eb5fec43370d26fb85e2fe105796f1869d183e16a38dbe41e05730:0'

  const fundedThen = async (settle: AssetRfqDeps['settle'], laterDeposits: (ObservedDeposit | null)[]) => {
    let reads = 0
    const built = await harness({
      depositAt: async () => {
        const seen = reads === 0 ? deposit() : (laterDeposits[reads - 1] ?? null)
        reads += 1
        return seen
      },
      settle,
    })
    await built.service.quote(request())
    await built.service.tick('swap-1')
    return built
  }

  it('walks back the adapter liveness refusal, then finishes refused on the next tick', async () => {
    const { service, store } = await fundedThen(async () => {
      throw new OfferNotSubmittedError(
        `${INCIDENT_DEPOSIT} is no longer live at ${OFFER_SCRIPT}; nothing was submitted`,
      )
    }, [deposit(), null])
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('funded')

    await service.tick('swap-1')
    const row = await store.get('swap-1')
    expect(row.state).toBe('refused')
    expect(row.failureReason).toMatch(/deposit_short/)
    expect(row.fillTxid).toBeNull()
  })

  it('walks back the SDK pre-send refusal from under the latch, then finishes refused', async () => {
    const { service, store } = await fundedThen(
      async (_row, options) => {
        await options?.markSubmitting?.()
        throw new OfferSubmitRejectedError('the deposit was not spendable when the fill was built', [], false)
      },
      [deposit(), null],
    )
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', fillPhase: null })

    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('refused')
  })

  it('fills instead when the deposit was only briefly unreadable', async () => {
    let blipped = false
    const { service, store } = await fundedThen(
      async (row, options) => {
        if (!blipped) {
          blipped = true
          throw new OfferNotSubmittedError(`${INCIDENT_DEPOSIT} is no longer live; nothing was submitted`)
        }
        await options?.markSubmitting?.()
        return `fa${row.id.length}`.padEnd(64, 'b')
      },
      [deposit(), deposit()],
    )
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('filled')
  })

  it('ends refused with the neutral reason when arkd named the incident outpoint', async () => {
    const { service, store } = await fundedThen(
      async (_row, options) => {
        await options?.markSubmitting?.()
        throw new OfferSubmitRejectedError(
          `arkd refused the fill: ${INCIDENT_DEPOSIT} already spent`,
          [INCIDENT_DEPOSIT],
          true,
        )
      },
      [deposit()],
    )
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'refused', failureReason: DEPOSIT_SPENT_REASON })
  })
})

/** The two remaining places a lost CAS could still alert on the RFQ path. */
describe('a tick whose exit another writer already took', () => {
  const funded = async (over: Partial<AssetRfqDeps> = {}) => {
    const built = await harness({ depositAt: async () => deposit(), ...over })
    await built.service.quote(request())
    await built.service.tick('swap-1')
    return built
  }

  it('stays silent on the unclassified tail', async () => {
    const errors: unknown[] = []
    let store!: Awaited<ReturnType<typeof funded>>['store']
    const built = await funded({
      settle: async () => {
        await store.fail('swap-1', 'filling', 'parked by recovery')
        throw new Error('the emulator said something nobody classified')
      },
      onError: (_id, error) => void errors.push(error),
    })
    store = built.store
    await built.service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'stuck', failureReason: 'parked by recovery' })
    expect(errors).toEqual([])
  })

  it('still alerts on the unclassified tail when this tick parks it', async () => {
    const errors: unknown[] = []
    const { service, store } = await funded({
      settle: async () => {
        throw new Error('the emulator said something nobody classified')
      },
      onError: (_id, error) => void errors.push(error),
    })
    await service.tick('swap-1')
    expect((await store.get('swap-1')).state).toBe('stuck')
    expect(errors).toHaveLength(1)
  })

  /** The `depositSpent = false` walk-back, which had no lost-CAS test. */
  it('stays silent when the walk-back loses to another writer', async () => {
    const deferred: string[] = []
    const errors: unknown[] = []
    let store!: Awaited<ReturnType<typeof funded>>['store']
    const built = await funded({
      settle: async (_row: unknown, options?: { markSubmitting?: () => Promise<boolean> }) => {
        await options?.markSubmitting?.()
        await store.fail('swap-1', 'filling', 'parked by recovery')
        throw new OfferSubmitRejectedError('one of our coins went', [`${'99'.repeat(32)}:1`], false)
      },
      onDeferred: (id) => void deferred.push(id),
      onError: (_id, error) => void errors.push(error),
    })
    store = built.store
    await built.service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'stuck', failureReason: 'parked by recovery' })
    expect(deferred).toEqual([])
    expect(errors).toEqual([])
  })
})

const quoteFor = (over: Partial<ReceiveCarrierQuote> = {}): ReceiveCarrierQuote => ({
  quoteId: 'q-1',
  makerPkScript: PK_SCRIPT,
  makerPublicKey: XONLY,
  assetId: ASSET_A,
  physicalSats: 330n,
  loanSats: 330n,
  receiptSats: 0n,
  serviceFareSats: 0n,
  taxiKey: 'd'.repeat(64),
  inputExpiryFloor: { kind: 'height', value: 1_000_000n },
  expiresAt: 1_600,
  ...over,
})

const stock = (verified = quoteFor(), inventory = new Map([[ASSET_A, 10n ** 18n]])) => ({
  inventory,
  verified,
})

const receiverCarrier = {
  mode: 'recycle_receiver' as const,
  quoteId: 'q-1',
  taxiUrl: 'https://taxi.example',
  taxiKey: 'd'.repeat(64),
}

const receiverRequest = (over: Record<string, unknown> = {}) =>
  request({ carrier: receiverCarrier, contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2, ...over })

const carrierAdapter = (over: Partial<ReceiveCarrierQuotes> = {}): ReceiveCarrierQuotes => ({
  resolve: async () => quoteFor(),
  available: async () => stock(),
  settle: vi.fn(async () => ({ status: 'submitted' as const })),
  reconcile: vi.fn(async () => ({ status: 'pending' as const })),
  observeDelivery: vi.fn(async () => ({ status: 'pending' as const })),
  ...over,
})

describe('a direct fill the journal proved after its reply was lost', () => {
  it('records the fill and mark once, reading the mark once on replay', async () => {
    let reads = 0
    const recovered = await harness({
      depositAt: async () => deposit(),
      fetchPrice: async () => {
        reads += 1
        return { mantissa: reads === 1 ? 100_000n : 90_000n, scale: 0 }
      },
      settle: async () => {
        throw new Error('accepted fill reply lost')
      },
    })
    await recovered.service.quote(request())
    await recovered.service.tick('swap-1')
    await recovered.service.tick('swap-1')
    expect((await recovered.store.get('swap-1')).state).toBe('stuck')
    const proof = { id: 'swap-1', depositTxid: deposit().txid, depositVout: 0, offerPkScript: OFFER_SCRIPT }
    expect(await recovered.service.recoverDirectFill(proof, 'fb'.repeat(32))).toBe(true)
    expect(await recovered.service.recoverDirectFill(proof, 'fb'.repeat(32))).toBe(true)
    await recovered.service.stop()
    expect(await recovered.store.get('swap-1')).toMatchObject({
      state: 'filled',
      fillTxid: 'fb'.repeat(32),
      fillPriceMantissa: 90_000n,
    })
    expect(reads).toBe(2)

    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let replayReads = 0
    const replay = await harness({
      newId: sequentialIds(),
      depositAt: async () => deposit(),
      fetchPrice: async () => {
        replayReads += 1
        if (replayReads > 2) await held
        return { mantissa: 100_000n, scale: 0 }
      },
      settle: async () => {
        throw new Error('accepted fill reply lost')
      },
    })
    await replay.service.quote(request())
    await replay.service.tick('swap-1')
    await replay.service.tick('swap-1')
    expect(await replay.service.quote(request({ rfqId: 'f'.repeat(64) }))).toMatchObject({ accepted: true })
    expect(await replay.service.recoverDirectFill(proof, 'fb'.repeat(32))).toBe(true)
    await vi.waitFor(() => expect(replayReads).toBe(3))
    expect(await replay.service.recoverDirectFill(proof, 'fb'.repeat(32))).toBe(true)
    expect(await replay.store.get('swap-1')).toMatchObject({ state: 'stuck', fillTxid: 'fb'.repeat(32) })
    release()
    await replay.service.stop()
    expect(replayReads).toBe(3)
  })

  it('returns durable recovery before the mark completes and drains it on stop', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let reads = 0
    const { service, store } = await harness({
      depositAt: async () => deposit(),
      fetchPrice: async () => {
        reads += 1
        if (reads > 1) await held
        return { mantissa: reads === 1 ? 100_000n : 90_000n, scale: 0 }
      },
      settle: async () => {
        throw new Error('accepted fill reply lost')
      },
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    const proof = { id: 'swap-1', depositTxid: deposit().txid, depositVout: 0, offerPkScript: OFFER_SCRIPT }
    let answered = false
    const recovered = service.recoverDirectFill(proof, 'fb'.repeat(32)).then((ok) => {
      answered = true
      return ok
    })
    await vi.waitFor(() => expect(answered).toBe(true))
    expect(await recovered).toBe(true)
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillPriceMantissa: null })
    let stopped = false
    const stopping = service.stop().then(() => void (stopped = true))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stopped).toBe(false)
    release()
    await stopping
    expect((await store.get('swap-1')).fillPriceMantissa).toBe(90_000n)
  })
})

describe('carrier admission', () => {
  it('refuses moved terms, wrong contract versions, unreadable inventory, and unpayable fares', async () => {
    for (const moved of [{ expiresAt: 1_590 }, { inputExpiryFloor: { kind: 'height' as const, value: 999_000n } }]) {
      const { service, store } = await harness({
        receiveCarrierQuotes: carrierAdapter({ available: async () => stock(quoteFor(moved)) }),
      })
      expect(await service.quote(receiverRequest())).toMatchObject({ accepted: false, reason: 'price_unavailable' })
      expect(await store.findByRfqId(RFQ_ID)).toBeNull()
    }

    for (const contractVersion of [undefined, RFQ_ASSET_SWAP_DIRECTED_NONCE] as const) {
      const resolve = vi.fn(async () => quoteFor())
      const { service, store } = await harness({
        receiveCarrierQuotes: carrierAdapter({ resolve, available: vi.fn() }),
      })
      expect(await service.quote(request({ carrier: receiverCarrier, contractVersion }))).toMatchObject({
        accepted: false,
        reason: 'unsupported_payload',
      })
      expect(resolve).not.toHaveBeenCalled()
      expect(await store.findByRfqId(RFQ_ID)).toBeNull()
    }

    const errors: unknown[] = []
    const down = await harness({
      onError: (_id, error) => errors.push(error),
      receiveCarrierQuotes: carrierAdapter({
        available: async () => {
          throw new Error('taxi down')
        },
      }),
    })
    expect(await down.service.quote(receiverRequest())).toMatchObject({ accepted: false, reason: 'price_unavailable' })
    expect(errors).toEqual([new Error('taxi down')])
    expect(await down.store.findByRfqId(RFQ_ID)).toBeNull()

    const fare = await harness({
      receiveCarrierQuotes: carrierAdapter({
        resolve: async () => quoteFor({ receiverFare: { currency: 'asset', units: 10n ** 30n } }),
      }),
    })
    expect(await fare.service.quote(receiverRequest())).toMatchObject({
      accepted: false,
      reason: 'price_unavailable',
    })
  })

  it('verifies same terms, uses adapter inventory, and spends no allowance on unservable directions', async () => {
    const same = await harness({ receiveCarrierQuotes: carrierAdapter() })
    expect(await same.service.quote(receiverRequest())).toMatchObject({ accepted: true })
    expect(await same.store.get('swap-1')).toMatchObject({ validUntil: 1_090 })

    const available = vi.fn(async () => stock())
    const balance = vi.fn(async () => new Map())
    const adapter = await harness({ balance, receiveCarrierQuotes: carrierAdapter({ available }) })
    expect(await adapter.service.quote(receiverRequest())).toMatchObject({ accepted: true, carrierSats: 0n })
    expect(balance).not.toHaveBeenCalled()
    expect(available).toHaveBeenCalledWith(expect.objectContaining({ receiverPaid: true, admission: true }))
    expect((await adapter.store.get('swap-1')).carrierTerms).toMatchObject({
      mode: 'recycle_receiver',
      pricedSats: 0n,
    })

    const limiter = new RateLimiter(5, 60, () => 1_000)
    const limited = await harness({ quoteLimiter: limiter, receiveCarrierQuotes: carrierAdapter() })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(
        await limited.service.quote(
          receiverRequest({
            rfqId: attempt.toString(16).repeat(64).slice(0, 64),
            pair: `arkade:${ASSET_A}->arkade:BTC`,
            requesterKey: 'peer-1',
          }),
        ),
      ).toMatchObject({ accepted: false, reason: 'unsupported_payload' })
    }
    expect(await limited.service.quote(receiverRequest({ requesterKey: 'peer-1' }))).toMatchObject({ accepted: true })
  })

  it('refuses a quote once stopped and finishes a prefetch admitted before the drain', async () => {
    let release!: () => void
    const parked = new Promise<void>((resolve) => (release = resolve))
    const { service, store } = await harness({
      receiveCarrierQuotes: carrierAdapter({
        resolve: async () => {
          await parked
          return quoteFor()
        },
      }),
    })
    const quoting = service.quote(receiverRequest())
    let stopped = false
    const stopping = service.stop().then(() => {
      stopped = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(stopped).toBe(false)
    release()
    expect(await quoting).toMatchObject({ accepted: true })
    await stopping
    expect(await service.quote(receiverRequest({ rfqId: 'c'.repeat(64) }))).toMatchObject({
      accepted: false,
      reason: 'price_unavailable',
    })
    expect(await store.findByRfqId('c'.repeat(64))).toBeNull()
  })

  it('refuses rather than re-reading Taxi when the market arrives after the prefetch', async () => {
    const marketB = { ...MARKET, quote: ASSET_B, symbol: 'USDB' }
    const resolve = vi.fn(async () => quoteFor())
    let release = () => {}
    const parked = new Promise<void>((settle) => (release = () => settle()))
    let first = true
    const limiter = new RateLimiter(1, 60, () => 1_000)
    const take = vi.spyOn(limiter, 'take')
    const { service } = await harness({
      markets: [marketB],
      quoteLimiter: limiter,
      fetchPrice: async () => {
        if (first) {
          first = false
          await parked
        }
        return { mantissa: 100_000n, scale: 0 }
      },
      receiveCarrierQuotes: carrierAdapter({ resolve }),
    })
    const parker = service.quote(request({ rfqId: 'b'.repeat(64), pair: `arkade:BTC->arkade:${ASSET_B}` }))
    const replacing = service.replaceMarkets([marketB, MARKET])
    const quoting = service.quote(receiverRequest({ requesterKey: 'peer-1' }))
    release()
    expect(await quoting).toMatchObject({ accepted: false, reason: 'unsupported_pair' })
    expect(resolve).not.toHaveBeenCalled()
    expect(take).not.toHaveBeenCalled()
    await Promise.all([parker, replacing])
  })
})

describe('a carrier fill', () => {
  const fundedCarrier = async (carrier = carrierAdapter(), over: Partial<AssetRfqDeps> = {}) => {
    const settle = vi.fn(async () => 'fa'.repeat(32))
    const built = await harness({
      receiveCarrierQuotes: carrier,
      depositAt: async () => deposit(),
      settle,
      newId: sequentialIds(),
      deriveOffer: perClientOffer,
      ...over,
    })
    expect(await built.service.quote(receiverRequest())).toMatchObject({ accepted: true })
    await built.service.tick('swap-1')
    expect((await built.store.get('swap-1')).state).toBe('funded')
    return { ...built, genericSettle: settle }
  }
  const withoutQuotes = (store: AssetRfqSwapStore, over: Partial<AssetRfqDeps> = {}) =>
    new AssetRfqSwapService({
      store,
      markets: [MARKET],
      solverPubkey: 'e'.repeat(64),
      quoteValiditySeconds: 30,
      carrierFundingWindowSeconds: 60,
      dustSats: 330n,
      now: () => 1_000,
      fetchPrice: async () => ({ mantissa: 100_000n, scale: 0 }),
      deriveOffer: perClientOffer,
      depositAt: async () => deposit(),
      balance: async () => new Map(),
      settle: async () => 'fa'.repeat(32),
      ...over,
    })

  it('settles through the adapter and reconciles a submitted fill until it sticks', async () => {
    const settledCarrier = carrierAdapter({
      settle: vi.fn(async () => ({ status: 'settled' as const, txid: 'fb'.repeat(32) })),
    })
    const settled = await fundedCarrier(settledCarrier)
    await settled.service.tick('swap-1')
    expect(settledCarrier.settle).toHaveBeenCalledOnce()
    expect(settled.genericSettle).not.toHaveBeenCalled()
    expect(await settled.store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fb'.repeat(32) })

    const pendingCarrier = carrierAdapter()
    const pending = await fundedCarrier(pendingCarrier)
    await pending.service.tick('swap-1')
    expect((await pending.store.get('swap-1')).state).toBe('filling')
    await pending.service.tick('swap-1')
    expect((await pending.store.get('swap-1')).state).toBe('filling')
    vi.mocked(pendingCarrier.reconcile).mockResolvedValueOnce({ status: 'stuck', reason: 'fill unobservable' })
    await pending.service.tick('swap-1')
    expect(await pending.store.get('swap-1')).toMatchObject({ state: 'stuck', failureReason: 'fill unobservable' })
  })

  it('keeps a slow payee Taxi off the sweep and other quotes', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const carrier = carrierAdapter({
      settle: vi.fn(async () => {
        await held
        return { status: 'submitted' as const }
      }),
    })
    const { service, store } = await fundedCarrier(carrier)
    expect(await service.tickAll()).toEqual([])
    await vi.waitFor(() => expect(carrier.settle).toHaveBeenCalledOnce())
    expect(await service.quote(request({ rfqId: 'f'.repeat(64), makerPublicKey: 'c'.repeat(64) }))).toMatchObject({
      accepted: true,
    })
    await service.tickAll()
    expect(carrier.settle).toHaveBeenCalledOnce()
    release()
    await service.stop()
    expect((await store.get('swap-1')).state).toBe('filling')
  })

  it('awaits named drives and blocks stop behind an in-flight first read', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const carrier = carrierAdapter({
      settle: vi.fn(async () => {
        await held
        return { status: 'submitted' as const }
      }),
    })
    const onDriven = vi.fn<NonNullable<AssetRfqDeps['onDriven']>>(async () => {})
    const named = await fundedCarrier(carrier, { onDriven })
    onDriven.mockClear()
    const row = await named.store.get('swap-1')
    vi.spyOn(named.store, 'findById').mockImplementationOnce(async () => ({ ...row, state: 'quoted' }))
    let done = false
    const ticked = named.service.tick('swap-1').then(() => {
      done = true
    })
    await vi.waitFor(() => expect(carrier.settle).toHaveBeenCalledOnce())
    expect(done).toBe(false)
    expect(onDriven).not.toHaveBeenCalled()
    release()
    await ticked
    expect(onDriven).toHaveBeenCalledExactlyOnceWith(
      row,
      { to: 'filling', reason: null },
      { now: 1_000, deposit: deposit(), available: stock().inventory, approved: true },
    )
    expect((await named.store.get('swap-1')).state).toBe('filling')

    const draining = await fundedCarrier(carrierAdapter())
    let releaseRead!: () => void
    const readHeld = new Promise<void>((resolve) => (releaseRead = resolve))
    const read = draining.store.findById.bind(draining.store)
    vi.spyOn(draining.store, 'findById').mockImplementationOnce(async (id: string) => {
      await readHeld
      return read(id)
    })
    const pendingTick = draining.service.tick('swap-1')
    let stopped = false
    const stopping = draining.service.stop().then(() => {
      stopped = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(stopped).toBe(false)
    releaseRead()
    await Promise.all([pendingTick, stopping])
    expect(draining.genericSettle).not.toHaveBeenCalled()
    expect((await draining.store.get('swap-1')).state).toBe('funded')
  })

  it('contains reporter failures and reports a named drive once', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    onTestFinished(() => void process.off('unhandledRejection', unhandled))
    const throwing = vi.fn((_id: string, _error: unknown): void => {
      throw new Error('reporter down')
    })
    const detached = await fundedCarrier(carrierAdapter(), { onError: throwing })
    vi.spyOn(detached.store, 'findById').mockRejectedValueOnce(new Error('db busy'))
    await detached.service.tickAll()
    await vi.waitFor(() => expect(throwing).toHaveBeenCalledWith('swap-1', new Error('db busy')))
    await new Promise((resolve) => setImmediate(resolve))
    expect(unhandled).not.toHaveBeenCalled()

    const onError = vi.fn()
    const reported = await fundedCarrier(carrierAdapter(), { onError })
    let fail!: (error: Error) => void
    vi.spyOn(reported.store, 'findById').mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    await reported.service.tickAll()
    await reported.service.tickAll()
    const ticked = reported.service.tick('swap-1').catch((error: unknown) => error)
    await reported.service.tickAll()
    fail(new Error('db busy'))
    expect(await ticked).toEqual(new Error('db busy'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(onError).toHaveBeenCalledExactlyOnceWith('swap-1', new Error('db busy'))
  })

  it('drives nothing after stop and finishes a sweep admitted before the drain', async () => {
    const stoppedCarrier = carrierAdapter()
    const stopped = await fundedCarrier(stoppedCarrier)
    await stopped.service.stop()
    await stopped.service.tick('swap-1')
    expect(stoppedCarrier.settle).not.toHaveBeenCalled()
    expect((await stopped.store.get('swap-1')).state).toBe('funded')

    const sweepingCarrier = carrierAdapter()
    const sweeping = await fundedCarrier(sweepingCarrier)
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const list = vi.spyOn(sweeping.store, 'listForSweep')
    list.mockImplementationOnce(async () => {
      await held
      return []
    })
    const swept = sweeping.service.tickAll()
    let stoppedFlag = false
    const stopping = sweeping.service.stop().then(() => {
      stoppedFlag = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(stoppedFlag).toBe(false)
    release()
    await Promise.all([swept, stopping])
    expect(await sweeping.service.tickAll()).toEqual([])
    expect(list).toHaveBeenCalledOnce()
    expect(sweepingCarrier.settle).not.toHaveBeenCalled()
  })

  it('refuses without an adapter and uses the observer only to reconcile open fills', async () => {
    const missing = await fundedCarrier(carrierAdapter())
    await withoutQuotes(missing.store).tick('swap-1')
    expect(await missing.store.get('swap-1')).toMatchObject({ state: 'refused' })

    const fundedObserver = await fundedCarrier(carrierAdapter())
    const reconcile = vi.fn(async () => ({ status: 'pending' as const }))
    await withoutQuotes(fundedObserver.store, { receiveCarrierObserver: { reconcile, observeDelivery: vi.fn() } }).tick(
      'swap-1',
    )
    expect(await fundedObserver.store.get('swap-1')).toMatchObject({
      state: 'refused',
      failureReason: 'not filled: receive-carrier adapter unavailable',
    })
    expect(reconcile).not.toHaveBeenCalled()

    const open = await fundedCarrier(carrierAdapter())
    await open.service.tick('swap-1')
    expect((await open.store.get('swap-1')).state).toBe('filling')
    const observe = vi.fn(async () => ({ status: 'settled' as const, txid: 'fc'.repeat(32) }))
    const observed = withoutQuotes(open.store, {
      receiveCarrierObserver: { reconcile: observe, observeDelivery: vi.fn() },
    })
    expect(await observed.quote(receiverRequest({ rfqId: 'b'.repeat(64), makerPublicKey: 'c'.repeat(64) }))).toEqual({
      accepted: false,
      reason: 'price_unavailable',
      detail: 'recycle_receiver requested but no receive-carrier adapter is configured',
    })
    await observed.tick('swap-1')
    expect(await open.store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fc'.repeat(32) })
  })

  it('keeps unreadable inventory retryable and reads Taxi at the deadline', async () => {
    let unreadable = true
    const errors: unknown[] = []
    const retryCarrier = carrierAdapter({
      available: async (read) => {
        if (unreadable && !read.admission) throw new Error('the Taxi rate budget refused the read')
        return stock()
      },
      settle: vi.fn(async () => ({ status: 'settled' as const, txid: 'fb'.repeat(32) })),
    })
    const retry = await fundedCarrier(retryCarrier, { onError: (_id, error) => void errors.push(error) })
    await retry.service.tick('swap-1')
    expect(await retry.store.get('swap-1')).toMatchObject({ state: 'funded', failureReason: null })
    expect(errors.map((error) => (error as Error).message)).toEqual(['the Taxi rate budget refused the read'])
    unreadable = false
    await retry.service.tick('swap-1')
    expect(await retry.store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fb'.repeat(32) })

    const never = carrierAdapter({
      available: async (read) => {
        if (!read.admission) throw new Error('the Taxi rate budget refused the read')
        return stock()
      },
    })
    const lapsed = await fundedCarrier(never, { onError: () => {} })
    await lapsed.service.tick('swap-1')
    expect((await lapsed.store.get('swap-1')).state).toBe('funded')
    lapsed.tick(1_091)
    await lapsed.service.tick('swap-1')
    expect(await lapsed.store.get('swap-1')).toMatchObject({
      state: 'refused',
      failureReason: 'not filled: quote_expired',
    })

    const available = vi.fn<ReceiveCarrierQuotes['available']>(async (read) => {
      if (!read.admission) throw new Error('the Taxi rate budget refused the read')
      return stock()
    })
    const deadline = await fundedCarrier(carrierAdapter({ available }), { onError: () => {} })
    available.mockClear()
    deadline.tick(1_090)
    await deadline.service.tick('swap-1')
    expect(available).toHaveBeenCalledOnce()
    expect((await deadline.store.get('swap-1')).state).toBe('funded')
    available.mockClear()
    deadline.tick(1_091)
    await deadline.service.tick('swap-1')
    expect(available).not.toHaveBeenCalled()
    expect(await deadline.store.get('swap-1')).toMatchObject({
      state: 'refused',
      failureReason: 'not filled: quote_expired',
    })
  })
})

describe('payee-named Taxi rows', () => {
  it('does not delay a row on a different Taxi when one Taxi never answers', async () => {
    const settle = vi.fn((row: { id: string }) =>
      row.id === 'swap-1' ? new Promise<never>(() => {}) : Promise.resolve({ status: 'submitted' as const }),
    )
    const { service, store } = await harness({
      newId: sequentialIds(),
      deriveOffer: perClientOffer,
      depositAt: async (script) => deposit({ txid: script.slice(4) }),
      receiveCarrierQuotes: carrierAdapter({
        resolve: async (req) => quoteFor({ quoteId: req.quoteId, makerPublicKey: req.makerPublicKey }),
        available: async (req) => stock(quoteFor({ quoteId: req.quoteId, makerPublicKey: req.makerPublicKey })),
        settle,
      }),
    })
    for (const [n, key] of [
      ['1', 'c'],
      ['2', 'f'],
    ] as const) {
      const carrier = {
        mode: 'recycle_receiver' as const,
        quoteId: `q-${n}`,
        taxiUrl: `https://taxi-${n}.example`,
        taxiKey: 'd'.repeat(64),
      }
      expect(
        await service.quote(
          request({
            rfqId: n.repeat(64),
            makerPublicKey: key.repeat(64),
            carrier,
            contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
          }),
        ),
      ).toMatchObject({ accepted: true })
    }
    await service.tickAll()
    await service.tickAll()
    await vi.waitFor(async () => expect((await store.get('swap-2')).state).toBe('filling'))
    expect((await store.get('swap-1')).state).toBe('filling')
    expect(settle).toHaveBeenCalledTimes(2)
  })
})

describe('the wallet funding window on a carrier quote', () => {
  const WALLET_MARGIN = 30
  const walletDeadline = (wire: Record<string, any>, receiverQuoteExpiresAt?: number): number => {
    const carrier = wire.profile?.carrier
    if (carrier === undefined) return wire.valid_until
    return Math.min(wire.valid_until, carrier.expires_at, receiverQuoteExpiresAt ?? wire.valid_until) - WALLET_MARGIN
  }
  const clientAcceptsTtl = (wire: Record<string, any>, floorSeconds?: number) =>
    verifyQuoteTtl({ quoteId: 'q-1', expiresAt: wire.valid_until, now: 1_000, floorSeconds })
  const adapterFor = (quote: ReceiveCarrierQuote) =>
    carrierAdapter({
      resolve: async () => quote,
      available: async () => ({ inventory: new Map([[ASSET_A, 10n ** 18n]]), verified: quote }),
    })
  const quoted = async (over: Partial<AssetRfqDeps>, carrier: Record<string, unknown>) => {
    const { service, store } = await harness(over)
    const outcome = await service.quote(request({ carrier, contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE_V2 }))
    return { outcome, store }
  }

  it('gives purchase and recycle carriers the configured window plus wallet margin, capped by Taxi', async () => {
    const purchase = await quoted({ carrierFundingWindowSeconds: 60 }, { mode: 'purchase' })
    if (!purchase.outcome.accepted) throw new Error('expected a quote')
    expect(purchase.outcome.swap.carrierTerms).toMatchObject({ mode: 'purchase', expiresAt: 1_090 })
    expect(purchase.outcome.swap.validUntil).toBe(1_090)
    const purchaseWire = assetRfqQuotePayload(purchase.outcome.swap, RFQ_ID, purchase.outcome.carrierSats)
    expect(() => clientAcceptsTtl(purchaseWire, 30)).not.toThrow()
    expect(walletDeadline(purchaseWire) - 1_000).toBe(60)
    expect(purchaseWire.carrier_sats).toBe(
      (purchaseWire.profile as { carrier: { physical_sats: string } }).carrier.physical_sats,
    )

    const recycle = await quoted(
      { carrierFundingWindowSeconds: 60, receiveCarrierQuotes: adapterFor(quoteFor({ expiresAt: 1_180 })) },
      receiverCarrier,
    )
    if (!recycle.outcome.accepted) throw new Error('expected a quote')
    expect(recycle.outcome.swap.validUntil).toBe(1_090)
    const recycleWire = assetRfqQuotePayload(recycle.outcome.swap, RFQ_ID, recycle.outcome.carrierSats)
    expect(() => clientAcceptsTtl(recycleWire, 30)).not.toThrow()
    expect(walletDeadline(recycleWire, 1_180) - 1_000).toBe(60)

    const capped = await quoted(
      { carrierFundingWindowSeconds: 120, receiveCarrierQuotes: adapterFor(quoteFor({ expiresAt: 1_120 })) },
      receiverCarrier,
    )
    if (!capped.outcome.accepted) throw new Error('expected a quote')
    expect(capped.outcome.swap.validUntil).toBe(1_090)
    expect(
      walletDeadline(assetRfqQuotePayload(capped.outcome.swap, RFQ_ID, capped.outcome.carrierSats), 1_120) - 1_000,
    ).toBe(60)
  })

  it('refuses a Taxi quote with no wallet window and leaves plain quotes untouched', async () => {
    const refused = await quoted(
      { carrierFundingWindowSeconds: 60, receiveCarrierQuotes: adapterFor(quoteFor({ expiresAt: 1_060 })) },
      receiverCarrier,
    )
    expect(refused.outcome).toMatchObject({ accepted: false, reason: 'price_unavailable' })
    expect(!refused.outcome.accepted && refused.outcome.detail).toMatch(/quoteTtlSeconds/)
    expect(await refused.store.findByRfqId(RFQ_ID)).toBeNull()

    const plain = await harness({ quoteValiditySeconds: 30, carrierFundingWindowSeconds: 600 })
    const outcome = await plain.service.quote(request())
    if (!outcome.accepted) throw new Error('expected a quote')
    expect(outcome.swap.validUntil).toBe(1_030)
    expect(outcome.swap.carrierTerms).toBeNull()
    expect(walletDeadline(assetRfqQuotePayload(outcome.swap, RFQ_ID, outcome.carrierSats)) - 1_000).toBe(30)
  })
})

describe('tick — onDriven', () => {
  type OnDriven = NonNullable<AssetRfqDeps['onDriven']>
  type Told = [state: string, to: string | null, reason: string | null, seen: string]

  const listening = (told: Told[]): OnDriven => {
    return async (row, decided, seen) => {
      told.push([row.state, decided.to, decided.reason, Object.keys(seen).sort().join()])
    }
  }

  it('is told each decision once with the reads behind it, and nothing of a row it does not drive', async () => {
    const told: Told[] = []
    let live: ObservedDeposit | null = null
    const { service } = await harness({ depositAt: async () => live, onDriven: listening(told) })
    await service.quote(request())
    await service.tick('swap-1')
    live = deposit()
    await service.tick('swap-1')
    await service.tick('swap-1')
    await service.tick('swap-1')
    await service.tick('no-such-swap')
    expect(told).toEqual([
      ['quoted', null, null, 'deposit,now'],
      ['quoted', 'funded', null, 'deposit,now'],
      ['funded', 'filling', null, 'approved,available,deposit,now'],
    ])
  })

  it('hands over what each read answered, and leaves a read the tick did not make absent', async () => {
    const seenAt: Parameters<OnDriven>[2][] = []
    const built = await harness({
      depositAt: async () => deposit({ sats: 99_999_999n }),
      approvalGate: async () => ({ proceed: false, reason: 'held' }),
      onDriven: async (_row, _decided, seen) => void seenAt.push(seen),
    })
    await built.service.quote(request())
    await built.service.tick('swap-1')
    await built.service.tick('swap-1')
    expect(seenAt[0]).toEqual({ now: 1_000, deposit: deposit({ sats: 99_999_999n }) })
    expect(seenAt[1]).toMatchObject({ now: 1_000, deposit: { sats: 99_999_999n } })
    expect(seenAt[1]?.available?.get(ASSET_A)).toBe(10n ** 18n)
    expect(seenAt[1]).not.toHaveProperty('approved')
  })

  it.each([
    ['a lapsed quote', 1_031, null, ['quoted', 'refused', 'quote expired before the deposit was observed', 'now']],
    ['a short deposit', 1_000, deposit({ sats: 1n }), ['funded', 'refused', 'not filled: deposit_short']],
    ['a deposit that left', 1_000, null, ['funded', 'refused', 'not filled: deposit_short']],
    ['a quote lapsed over a deposit', 1_031, deposit(), ['funded', 'refused', 'not filled: quote_expired', 'now']],
  ])('is told of %s as the refusal the row ends on', async (_what, at, later, expected) => {
    const told: Told[] = []
    let live: ObservedDeposit | null = expected[0] === 'funded' ? deposit() : null
    const { service, store, tick } = await harness({ depositAt: async () => live, onDriven: listening(told) })
    await service.quote(request())
    if (expected[0] === 'funded') await service.tick('swap-1')
    live = later
    tick(at)
    await service.tick('swap-1')
    expect(told.at(-1)).toEqual([...expected, 'available,deposit,now'].slice(0, 4))
    expect(await store.get('swap-1')).toMatchObject({ state: 'refused', failureReason: expected[2] })
  })

  it('is told of a held fill as a row left alone, with the answer of the approval', async () => {
    const told: unknown[] = []
    const { service, store, settled } = await harness({
      depositAt: async () => deposit(),
      approvalGate: async () => ({ proceed: false, reason: 'held' }),
      onDriven: async (row, decided, seen) => void told.push([row.state, decided, seen.approved]),
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(told.at(-1)).toEqual(['funded', { to: null, reason: null }, false])
    expect([settled, (await store.get('swap-1')).state]).toEqual([[], 'funded'])
  })

  it.each([
    ['selecting', 'funded', null],
    ['submitting', 'stuck', 'fill outcome unknown after restart; check the offer address'],
    [null, 'stuck', 'fill outcome unknown after restart; check the offer address'],
  ] as const)('is told what a restart in phase %s does, which reads nothing', async (phase, to, reason) => {
    const told: Told[] = []
    const { service, store } = await harness({ depositAt: async () => deposit(), onDriven: listening(told) })
    await service.quote(request())
    await service.tick('swap-1')
    await store.transition('swap-1', 'funded', 'filling', phase === null ? {} : { fill_phase: phase })
    await service.tick('swap-1')
    expect(told.at(-1)).toEqual(['filling', to, reason, ''])
  })

  it('is told only once the tick is over: the fill is submitted and recorded by then', async () => {
    const order: string[] = []
    let stateWhenTold = ''
    const built = await harness({
      depositAt: async () => deposit(),
      settle: async (_row, options) => {
        order.push(`latched ${await options?.markSubmitting?.()}`)
        return 'fa'.repeat(32)
      },
      onDriven: async (row, decided) => {
        order.push(`told ${decided.to}`)
        stateWhenTold = (await built.store.get(row.id)).state
      },
    })
    await built.service.quote(request())
    await built.service.tick('swap-1')
    await built.service.tick('swap-1')
    expect(order).toEqual(['told funded', 'latched true', 'told filling'])
    expect(stateWhenTold).toBe('filled')
  })

  it.each([
    ['a settle that threw', new Error('emulator refused'), 'stuck'],
    ['a fill that never left', new OfferNotSubmittedError('float pinned'), 'funded'],
  ])('is told the fill was started after %s, whatever became of it', async (_what, error, state) => {
    const told: Told[] = []
    const { service, store } = await harness({
      depositAt: async () => deposit(),
      settle: async () => Promise.reject(error),
      onDriven: listening(told),
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(told.at(-1)?.slice(0, 2)).toEqual(['funded', 'filling'])
    expect((await store.get('swap-1')).state).toBe(state)
  })

  it('is not told of a tick that threw before it chose, and the tick still throws', async () => {
    const told: Told[] = []
    const { service } = await harness({
      depositAt: async () => Promise.reject(new Error('indexer down')),
      onDriven: listening(told),
    })
    await service.quote(request())
    await expect(service.tick('swap-1')).rejects.toThrow('indexer down')
    expect(told).toEqual([])
  })

  it('makes the same reads in the same order with a listener as without one', async () => {
    const drive = async (onDriven?: OnDriven) => {
      const made: string[] = []
      const { service, store, tick } = await harness({
        now: () => (made.push('now'), 1_000),
        depositAt: async () => (made.push('depositAt'), deposit()),
        balance: async () => (made.push('balance'), new Map([[ASSET_A, 10n ** 18n]])),
        approvalGate: async () => (made.push('approval'), { proceed: true }),
        fetchPrice: async () => (made.push('fetchPrice'), { mantissa: 100_000n, scale: 0 }),
        onDriven,
      })
      tick(1_000)
      await service.quote(request())
      await service.tick('swap-1')
      await service.tick('swap-1')
      return { made, row: await store.get('swap-1') }
    }
    const alone = await drive()
    const listened = await drive(async () => undefined)
    expect(alone.made.slice(-8)).toEqual([
      'now',
      'depositAt',
      'now',
      'depositAt',
      'balance',
      'now',
      'approval',
      'fetchPrice',
    ])
    expect(listened).toEqual(alone)
  })

  it.each([
    ['rejects', async () => Promise.reject(new Error('listener broke'))],
    [
      'throws before it returns',
      () => {
        throw new Error('listener broke')
      },
    ],
  ])('goes on as it would alone when the listener %s', async (_how, onDriven) => {
    const errors: unknown[] = []
    const { service, store, settled } = await harness({
      depositAt: async () => deposit(),
      onDriven: onDriven as OnDriven,
      onError: (_id, error) => void errors.push(error),
    })
    await service.quote(request())
    await service.tick('swap-1')
    await service.tick('swap-1')
    expect(await store.get('swap-1')).toMatchObject({ state: 'filled', fillTxid: 'fa'.repeat(32) })
    expect([settled, errors]).toEqual([['swap-1'], []])
  })

  it('stops waiting for a listener that never answers', async () => {
    const { service, store } = await harness({
      depositAt: async () => deposit(),
      onDriven: () => new Promise<void>(() => {}),
    })
    await service.quote(request())
    vi.useFakeTimers()
    try {
      const ticked = service.tick('swap-1').then(() => service.tick('swap-1'))
      await vi.advanceTimersByTimeAsync(10_000)
      await ticked
      expect((await store.get('swap-1')).state).toBe('filled')
    } finally {
      vi.useRealTimers()
    }
  })
})
