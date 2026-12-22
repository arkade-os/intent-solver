/**
 * The market CRUD surface, through the assembled admin app.
 *
 * Two things get the most attention, and both are about what must NOT be
 * storable:
 *
 * - a spread at or past 10000 bps, which is the price gate switched off. The
 *   runtime refuses it on every offer; this route has to refuse it while the
 *   operator is still looking at the form, or the console shows a healthy market
 *   that quietly fills nothing.
 * - a feed that does not answer with a price at the given pointer. Well-formed
 *   is not the same as readable, and only the second claim is worth anything.
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildAdminApp } from '@arkade-os/solver-app/admin/server.js'
import { AdminStore } from '@arkade-os/solver-app/admin/db.js'
import {
  assetMarketFrom,
  assetMarketKey,
  assetMarketPolicy,
  DEFAULT_SERVING,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { assetRfqMarketsFrom } from '@arkade-os/solver-app/ops/assetRfqMarkets.js'
import { priceFrom } from '@arkade-os/solver-core/core/priceFeed.js'
import * as simpleMarket from '../../packages/solver-app/src/admin/static/simpleMarket.js'

const USDT = 'aa'.repeat(34)
const KEY = assetMarketKey(null, USDT)

const appSource = readFileSync(
  fileURLToPath(new URL('../../packages/solver-app/src/admin/static/app.js', import.meta.url)),
  'utf8',
)

/**
 * Run, not grepped: a field can be named in `app.js` and still never be sent, which is how this shipped.
 */
const consoleForm = () => {
  const start = appSource.indexOf('/* ==== asset markets — BEGIN')
  const end = appSource.indexOf('/* ==== asset markets — END')
  if (start === -1 || end === -1) throw new Error('the market form moved out of the slice this guard reads')
  try {
    return new Function(
      ...Object.keys(simpleMarket),
      `${appSource.slice(start, end)}\nreturn { blankMarket, draftFrom, marketBody }`,
    )(...Object.values(simpleMarket)) as {
      blankMarket: () => Record<string, unknown>
      draftFrom: (row: Record<string, unknown>) => Record<string, unknown>
      marketBody: (draft: Record<string, unknown>) => Record<string, unknown>
    }
  } catch (error) {
    throw new Error('the market form moved out of the slice this guard reads', { cause: error })
  }
}

// DERIVED from the running process, not stored: a round trip cannot echo them.
const SERVER_DERIVED = ['marketKey', 'createdAt', 'updatedAt', 'serving', 'gaps', 'rfqDirections']
const editable = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => !SERVER_DERIVED.includes(key)))
const CONSOLE_FEED_FIELDS = ['buyBaseFeedUrl', 'buyBasePricePath', 'sellBaseFeedUrl', 'sellBasePricePath']
const consoleKeys = (row: Record<string, unknown>) =>
  [...new Set([...Object.keys(editable(row)), ...CONSOLE_FEED_FIELDS])].sort()

/** Six columns, six NON-DEFAULT values. `servesRfq: false` is what makes the two directions expressible. */
const SERVING = {
  symbol: 'USDT',
  servesOffer: true,
  servesRfq: false,
  rfqSellBase: false,
  rfqBuyBase: false,
  carrierMode: 'priced',
} as const

const body = (over: Record<string, unknown> = {}) => ({
  base: 'BTC',
  quote: USDT,
  symbol: 'USDT',
  baseDecimals: 8,
  quoteDecimals: 6,
  feedUrl: 'https://feed.test/price',
  pricePath: '/price',
  toleranceBps: 10,
  feeBps: 25,
  sellBaseFeeFlat: '330',
  buyBaseFeeFlat: '1000000',
  ...over,
})

const build = async (
  opts: {
    active?: { base: string | null; quote: string | null }[]
    feedFails?: boolean
    closed?: 'sell_base' | 'buy_base'
    carrier?: { assetCarrierPricing: boolean; offerChargesDeliveredCarrier: boolean }
  } = {},
) => {
  const adminStore = await AdminStore.open(':memory:', () => 1_000_000)
  const fetchPrice = vi.fn(async (_url: string, _path: string) => {
    if (opts.feedFails) throw new Error('HTTP 503 Service Unavailable')
    return priceFrom('100000')
  })
  const services = {
    config: {},
    // Shipped default is false for both — config.ts:978-979.
    policy: {
      offerMarkets: [],
      assetRfqTokens: [],
      assetCarrierPricing: false,
      offerChargesDeliveredCarrier: false,
      ...opts.carrier,
    },
    arkade: { dustSats: 330n },
    adminStore,
    assetMarkets: opts.active ?? [],
    liveOfferMarkets: [] as { a: string | null; b: string | null }[],
    assetRfqMarkets: [] as {
      base: string | null
      quote: string | null
      sellBase?: { min: bigint; max: bigint }
      buyBase?: { min: bigint; max: bigint }
    }[],
    replaceMarkets: async () => {
      const rows = await adminStore.listMarkets()
      services.assetMarkets = rows.filter((row) => row.enabled).map((row) => ({ base: row.base, quote: row.quote }))
      services.assetRfqMarkets = services.assetMarkets.map((market) => ({
        ...market,
        sellBase: opts.closed === 'sell_base' ? { min: 0n, max: 0n } : { min: 1n, max: 10n ** 12n },
        buyBase: opts.closed === 'buy_base' ? { min: 0n, max: 0n } : { min: 1n, max: 10n ** 12n },
      }))
    },
  }
  const app = buildAdminApp({ services: services as never, startedAt: 1, mode: 'relay', fetchPrice })
  return { app, adminStore, fetchPrice, services }
}

const put = (app: ReturnType<typeof buildAdminApp>, payload: unknown) =>
  app.fetch(
    new Request('http://admin/api/markets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  )

const list = async (app: ReturnType<typeof buildAdminApp>) =>
  (await (await app.fetch(new Request('http://admin/api/markets'))).json()) as {
    markets: Record<string, unknown>[]
    active: string[]
    restartNotice: string
  }

describe('GET /api/markets', () => {
  it('answers an empty set on a deployment that has configured none', async () => {
    const { app, adminStore } = await build()
    const seen = await list(app)
    expect(seen.markets).toEqual([])
    expect(seen.active).toEqual([])
    await adminStore.close()
  })

  it('marks a stored market active on this process without a restart', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    const seen = await list(app)
    expect(seen.markets).toHaveLength(1)
    expect(seen.active).toEqual([KEY])
    expect(seen.markets[0]).toMatchObject({ serving: ['rfq'] })
    expect(seen.restartNotice).toMatch(/Live on this process/)
    await adminStore.close()
  })

  it('reports the markets THIS process is trading, keyed the same way', async () => {
    const { app, adminStore } = await build({ active: [{ base: null, quote: USDT }] })
    expect((await list(app)).active).toEqual([KEY])
    await adminStore.close()
  })

  it('renders bounds as decimal strings, never as JSON numbers', async () => {
    // A bigint does not survive JSON.stringify — it throws — and a number would
    // lose an atomic-unit ceiling past 2^53 silently.
    const { app, adminStore } = await build()
    await put(app, body({ buyBase: { min: '0', max: '123456789012345678901234567890' } }))
    const [market] = (await list(app)).markets
    expect(market!.buyBase).toEqual({ min: '0', max: '123456789012345678901234567890' })
    await adminStore.close()
  })

  it('renders each directional flat fee as an exact decimal string', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    const [market] = (await list(app)).markets
    expect(market).toMatchObject({ sellBaseFeeFlat: '330', buyBaseFeeFlat: '1000000' })
    await adminStore.close()
  })
})

describe('PUT /api/markets', () => {
  it('stores a market and does not ask for a restart', async () => {
    const { app, adminStore } = await build()
    const response = await put(app, body())
    expect(response.status).toBe(200)
    const answered = (await response.json()) as { market: { marketKey: string }; restartRequired: boolean }
    expect(answered.market.marketKey).toBe(KEY)
    expect(answered.restartRequired).toBe(false)
    expect(await adminStore.getMarket(KEY)).not.toBeNull()
    await adminStore.close()
  })

  it('normalises the BTC leg to null, so one pair cannot be stored under two spellings', async () => {
    const { app, adminStore } = await build()
    await put(app, body({ base: 'BTC' }))
    await put(app, body({ base: 'btc' }))
    await put(app, body({ base: '' }))
    await put(app, body({ base: null }))
    expect(await adminStore.listMarkets()).toHaveLength(1)
    await adminStore.close()
  })

  it('edits in place when the same pair is submitted again', async () => {
    const { app, adminStore } = await build()
    await put(app, body({ feeBps: 25 }))
    await put(app, body({ feeBps: 50 }))
    const rows = await adminStore.listMarkets()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.feeBps).toBe(50)
    await adminStore.close()
  })

  it('defaults a market to enabled, because configuring one is the opt-in', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    expect((await adminStore.getMarket(KEY))!.enabled).toBe(true)
    await adminStore.close()
  })

  it('defaults omitted flat fees to zero for pre-feature clients', async () => {
    const { app, adminStore } = await build()
    const response = await put(app, body({ sellBaseFeeFlat: undefined, buyBaseFeeFlat: undefined }))
    expect(response.status).toBe(200)
    expect(await adminStore.getMarket(KEY)).toMatchObject({ sellBaseFeeFlat: 0n, buyBaseFeeFlat: 0n })
    await adminStore.close()
  })

  it('records the write in the audit log, because a spread is a money decision', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    const [entry] = await adminStore.listActions()
    expect(entry).toMatchObject({ action: 'market-put', target: KEY, outcome: 'ok' })
    await adminStore.close()
  })

  it('keeps feed URLs and their credentials out of the audit payload', async () => {
    const { app, adminStore } = await build()
    await put(
      app,
      body({
        sellBaseFeedUrl: 'https://feed.example/sell?token=secret-sell-key',
        sellBasePricePath: '/sell',
        buyBaseFeedUrl: 'https://feed.example/buy?apikey=secret-buy-key',
        buyBasePricePath: '/buy',
      }),
    )
    const [entry] = await adminStore.listActions()
    expect(entry).toBeDefined()
    const params = entry!.params!
    expect(params).not.toContain('secret')
    expect(params).not.toContain('feed.example')
    expect(JSON.parse(params)).toMatchObject({ feeBps: 25 })
    expect(JSON.parse(params)).not.toHaveProperty('sellBaseFeedUrl')
    expect(JSON.parse(params)).not.toHaveProperty('buyBaseFeedUrl')
    await adminStore.close()
  })

  it('rejects a body that is not JSON', async () => {
    const { app, adminStore } = await build()
    const response = await app.fetch(
      new Request('http://admin/api/markets', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      }),
    )
    expect(response.status).toBe(400)
    await adminStore.close()
  })
})

describe('PUT refuses what the runtime would refuse', () => {
  const refusal = async (payload: unknown) => {
    const { app, adminStore } = await build()
    const response = await put(app, payload)
    const answered = (await response.json()) as { error: string; message: string }
    const stored = await adminStore.listMarkets()
    await adminStore.close()
    return { status: response.status, ...answered, stored }
  }

  for (const key of ['toleranceBps', 'feeBps'] as const) {
    it(`refuses ${key} at exactly 10000 — the price gate switched off — and stores nothing`, async () => {
      const seen = await refusal(body({ [key]: 10_000 }))
      expect(seen.status).toBe(400)
      expect(seen.message).toMatch(/switched off/)
      // The half that matters: a refused market must not be on disk looking
      // configured while the runtime declines every offer against it.
      expect(seen.stored).toEqual([])
    })

    it(`refuses a negative ${key}`, async () => {
      expect((await refusal(body({ [key]: -1 }))).status).toBe(400)
    })

    it(`admits ${key} at 9999, one below the ceiling`, async () => {
      expect((await refusal(body({ [key]: 9_999 }))).status).toBe(200)
    })
  }

  it('refuses an asset id of the wrong length', async () => {
    const seen = await refusal(body({ quote: 'aa'.repeat(32) }))
    expect(seen.status).toBe(400)
    expect(seen.stored).toEqual([])
  })

  it('refuses a market whose legs are the same thing', async () => {
    expect((await refusal(body({ base: USDT, quote: USDT }))).status).toBe(400)
  })

  it('refuses a non-integer where an integer is required', async () => {
    expect((await refusal(body({ baseDecimals: '8' }))).status).toBe(400)
    expect((await refusal(body({ toleranceBps: 1.5 }))).status).toBe(400)
  })

  it('refuses a negative or numeric flat fee', async () => {
    expect((await refusal(body({ sellBaseFeeFlat: '-1' }))).status).toBe(400)
    expect((await refusal(body({ buyBaseFeeFlat: 1_000_000 }))).status).toBe(400)
  })

  it('refuses a half-stated bound, which reads as a bound and is not one', async () => {
    expect((await refusal(body({ sellBase: { min: '1' } }))).status).toBe(400)
  })

  it('refuses a bound sent as a JSON number rather than a decimal string', async () => {
    expect((await refusal(body({ sellBase: { min: 1, max: 2 } }))).status).toBe(400)
  })

  it('refuses a feed URL that is not http or https', async () => {
    expect((await refusal(body({ feedUrl: 'file:///etc/passwd' }))).status).toBe(400)
  })

  it('refuses a price path that is not a JSON pointer', async () => {
    expect((await refusal(body({ pricePath: 'price' }))).status).toBe(400)
  })
})

describe('the feed probe', () => {
  it('reads the feed before storing, using the same reader the offer path uses', async () => {
    const { app, adminStore, fetchPrice } = await build()
    await put(app, body({ servesOffer: true }))
    expect(fetchPrice).toHaveBeenCalledWith('https://feed.test/price', '/price')
    await adminStore.close()
  })

  it('refuses a market whose feed does not answer, and stores nothing', async () => {
    const { app, adminStore } = await build({ feedFails: true })
    const response = await put(app, body({ servesOffer: true }))
    expect(response.status).toBe(400)
    expect((await response.json()) as { error: string }).toMatchObject({ error: 'feed_unreadable' })
    // Otherwise the console would list a pair this solver advertises and never
    // fills, discovered days later by its absence.
    expect(await adminStore.listMarkets()).toEqual([])
    await adminStore.close()
  })

  it('probes each directional feed once and round-trips the overrides', async () => {
    const { app, adminStore, fetchPrice } = await build()
    const directional = {
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: 'https://feed.test/buy',
      buyBasePricePath: '/buy',
    }
    const response = await put(app, body({ servesOffer: true, ...directional }))
    expect(response.status).toBe(200)
    expect(fetchPrice.mock.calls).toEqual([
      ['https://feed.test/sell', '/sell'],
      ['https://feed.test/buy', '/buy'],
    ])
    expect((await list(app)).markets[0]).toMatchObject(directional)
    await adminStore.close()
  })

  it('requires a feed only for the open side of a one-way market', async () => {
    const { app, adminStore, fetchPrice } = await build()
    const market = body({
      ...SERVING,
      feedUrl: '',
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBase: { min: '0', max: '0' },
    })
    expect((await put(app, market)).ok).toBe(true)
    expect(fetchPrice.mock.calls).toEqual([['https://feed.test/sell', '/sell']])
    const reopened = await put(app, { ...market, buyBase: { min: '1000', max: '1000000' } })
    expect(reopened.status).toBe(400)
    expect(await reopened.json()).toMatchObject({ message: expect.stringContaining('buyBaseFeedUrl') })
    expect(await adminStore.getMarket(KEY)).toMatchObject({ feedUrl: '', buyBase: { min: 0n, max: 0n } })
    await adminStore.close()
  })

  it('preserves stored directional overrides when an older console omits the fields', async () => {
    const { app, adminStore } = await build()
    const directional = {
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: 'https://feed.test/buy',
      buyBasePricePath: '/buy',
    }
    await put(app, body(directional))
    expect((await put(app, body({ feeBps: 35 }))).status).toBe(200)
    expect(await adminStore.getMarket(KEY)).toMatchObject({ ...directional, feeBps: 35 })
    await adminStore.close()
  })

  it('keeps a public declaration for an unchanged URL and clears it when the URL changes', async () => {
    const { app, adminStore } = await build()
    const feedUrl = 'https://feed.test/price?venue=retail'
    const replacement = 'https://feed.test/price?venue=wholesale'
    expect((await put(app, body({ feedUrl, feedPublic: true }))).status).toBe(200)
    const { draftFrom, marketBody } = consoleForm()
    const draft = draftFrom((await list(app)).markets[0]!)
    draft.feeBps = '35'
    expect(marketBody(draft)).not.toHaveProperty('feedPublic')
    expect((await put(app, marketBody(draft))).status).toBe(200)
    expect(await adminStore.getMarket(KEY)).toMatchObject({ feedUrl, feedPublic: true, feeBps: 35 })

    draft.feedUrl = replacement
    expect((await put(app, marketBody(draft))).status).toBe(200)
    const updated = await adminStore.getMarket(KEY)
    expect(updated?.feedUrl).toBe(replacement)
    expect(updated).not.toHaveProperty('feedPublic')
    await adminStore.close()
  })

  it('clears stored directional overrides when the current console submits them blank', async () => {
    const { app, adminStore } = await build()
    const directional = {
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: 'https://feed.test/buy',
      buyBasePricePath: '/buy',
    }
    await put(app, body(directional))
    const { draftFrom, marketBody } = consoleForm()
    const draft = draftFrom((await list(app)).markets[0]!)
    draft.sellBaseFeedUrl = ''
    draft.sellBasePricePath = ''
    draft.buyBaseFeedUrl = ''
    draft.buyBasePricePath = ''
    expect((await put(app, marketBody(draft))).status).toBe(200)
    const stored = await adminStore.getMarket(KEY)
    expect(stored).not.toHaveProperty('sellBaseFeedUrl')
    expect(stored).not.toHaveProperty('sellBasePricePath')
    expect(stored).not.toHaveProperty('buyBaseFeedUrl')
    expect(stored).not.toHaveProperty('buyBasePricePath')
    await adminStore.close()
  })

  it('skips probing when the saved market is disabled', async () => {
    const { app, adminStore, fetchPrice } = await build()
    const response = await put(
      app,
      body({
        enabled: false,
        sellBaseFeedUrl: 'https://feed.test/sell',
        sellBasePricePath: '/sell',
        buyBaseFeedUrl: 'https://feed.test/buy',
        buyBasePricePath: '/buy',
      }),
    )
    expect(response.status).toBe(200)
    expect(fetchPrice).not.toHaveBeenCalled()
    await adminStore.close()
  })

  it.each(['omitted', 'resent'])('pauses a private feed with directional fields %s', async (mode) => {
    const { app, adminStore, fetchPrice } = await build()
    const privateFeed = {
      buyBaseFeedUrl: 'http://127.0.0.1:8080/buy',
      buyBasePricePath: '/buy',
    }
    await adminStore.putMarket(assetMarketFrom(body({ servesOffer: true, ...privateFeed })))
    const directional = mode === 'resent' ? { sellBaseFeedUrl: '', sellBasePricePath: '', ...privateFeed } : {}
    const response = await put(app, body({ servesOffer: true, enabled: false, ...directional }))
    expect(response.status).toBe(200)
    expect(await adminStore.getMarket(KEY)).toMatchObject({ enabled: false, ...privateFeed })
    expect(fetchPrice).not.toHaveBeenCalled()
    await adminStore.close()
  })

  it.each([
    { field: 'buyBaseFeedUrl', change: { enabled: false, buyBaseFeedUrl: 'http://localhost:8080/other' } },
    { field: 'buyBasePricePath', change: { buyBasePricePath: '/other' } },
    { field: 'sellBaseFeedUrl', change: { sellBaseFeedUrl: 'http://localhost:8080/buy', sellBasePricePath: '/buy' } },
  ])('refuses a change to $field for a saved private feed before probing', async ({ field, change }) => {
    const { app, adminStore, fetchPrice } = await build()
    const privateFeed = { buyBaseFeedUrl: 'http://localhost:8080/buy', buyBasePricePath: '/buy' }
    await adminStore.putMarket(assetMarketFrom(body({ servesOffer: true, ...privateFeed })))
    const response = await put(app, body({ servesOffer: true, ...privateFeed, ...change }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ message: expect.stringContaining(field) })
    expect(await adminStore.getMarket(KEY)).toMatchObject({ enabled: true, ...privateFeed })
    expect(fetchPrice).not.toHaveBeenCalled()
    await adminStore.close()
  })

  it('skips a closed direction while probing the open one', async () => {
    const { app, adminStore, fetchPrice } = await build()
    const response = await put(
      app,
      body({
        servesRfq: true,
        rfqSellBase: true,
        rfqBuyBase: false,
        sellBase: { min: '1000', max: '1000000' },
        buyBaseFeedUrl: 'https://feed.test/buy',
        buyBasePricePath: '/buy',
      }),
    )
    expect(response.status).toBe(200)
    expect(fetchPrice.mock.calls).toEqual([['https://feed.test/price', '/price']])
    await adminStore.close()
  })

  it('does not probe a null-bound RFQ direction the runtime closes', async () => {
    const { app, adminStore, fetchPrice } = await build()
    fetchPrice.mockImplementation(async (url: string) => {
      if (url === 'https://feed.test/buy') throw new Error('HTTP 503')
      return priceFrom('100000')
    })
    const response = await put(
      app,
      body({
        servesOffer: false,
        servesRfq: true,
        rfqSellBase: true,
        rfqBuyBase: true,
        sellBase: { min: '1000', max: '1000000' },
        buyBase: null,
        buyBaseFeedUrl: 'https://feed.test/buy',
        buyBasePricePath: '/buy',
      }),
    )
    expect(response.status).toBe(200)
    expect(fetchPrice.mock.calls).toEqual([['https://feed.test/price', '/price']])
    await adminStore.close()
  })

  it('redacts credentials and names the direction when a directional probe fails', async () => {
    const { app, adminStore, fetchPrice } = await build()
    const buy = 'https://feed.example/buy?apikey=secret-buy-key'
    fetchPrice.mockImplementation(async (url: string) => {
      if (url === buy) throw new Error(`HTTP 503 from ${url}`)
      return priceFrom('100000')
    })
    const response = await put(
      app,
      body({
        buyBase: { min: '1000', max: '1000000' },
        buyBaseFeedUrl: buy,
        buyBasePricePath: '/buy',
      }),
    )
    expect(response.status).toBe(400)
    const answer = (await response.json()) as { message: string }
    expect(answer.message).toContain('buy_base feed could not be read')
    expect(answer.message).toContain('<feed URL>')
    expect(answer.message).not.toContain('secret-buy-key')
    await adminStore.close()
  })

  it('refuses the write when a directional feed cannot be read', async () => {
    const { app, adminStore, fetchPrice } = await build()
    fetchPrice.mockImplementation(async (url: string) => {
      if (url === 'https://feed.test/buy') throw new Error('HTTP 503')
      return priceFrom('100000')
    })
    const response = await put(
      app,
      body({
        buyBase: { min: '1000', max: '1000000' },
        buyBaseFeedUrl: 'https://feed.test/buy',
        buyBasePricePath: '/buy',
      }),
    )
    expect(response.status).toBe(400)
    expect((await response.json()) as { error: string }).toMatchObject({ error: 'feed_unreadable' })
    expect(await adminStore.listMarkets()).toEqual([])
    await adminStore.close()
  })

  it('does not spend a request on a market the structural rules already refuse', async () => {
    const { app, adminStore, fetchPrice } = await build()
    await put(app, body({ toleranceBps: 10_000 }))
    expect(fetchPrice).not.toHaveBeenCalled()
    await adminStore.close()
  })
})

describe('the write probe is never served from the preview cache', () => {
  it('fetches on every PUT, and the second PUT reads the feed again', async () => {
    const { app, adminStore, fetchPrice } = await build()
    await put(app, body({ servesOffer: true }))
    await put(app, body({ servesOffer: true, feeBps: 30 }))
    expect(fetchPrice).toHaveBeenCalledTimes(2)
    await adminStore.close()
  })
})

describe('DELETE /api/markets/:key', () => {
  it('removes a market and does not ask for a restart', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    const response = await app.fetch(
      new Request(`http://admin/api/markets/${encodeURIComponent(KEY)}`, { method: 'DELETE' }),
    )
    expect(response.status).toBe(200)
    expect((await response.json()) as { restartRequired: boolean }).toMatchObject({ restartRequired: false })
    expect(await adminStore.listMarkets()).toEqual([])
    await adminStore.close()
  })

  it('answers 404 for a key nothing is filed under, rather than a silent success', async () => {
    const { app, adminStore } = await build()
    const response = await app.fetch(new Request('http://admin/api/markets/nope', { method: 'DELETE' }))
    expect(response.status).toBe(404)
    await adminStore.close()
  })

  it('records the delete in the audit log', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    await app.fetch(new Request(`http://admin/api/markets/${encodeURIComponent(KEY)}`, { method: 'DELETE' }))
    expect((await adminStore.listActions())[0]).toMatchObject({ action: 'market-delete', target: KEY })
    await adminStore.close()
  })

  it('refuses a cross-site delete, which carries no body for a content check to reach', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    const response = await app.fetch(
      new Request(`http://admin/api/markets/${encodeURIComponent(KEY)}`, {
        method: 'DELETE',
        headers: { 'sec-fetch-site': 'cross-site' },
      }),
    )
    expect(response.status).toBe(403)
    expect(await adminStore.listMarkets()).toHaveLength(1)
    await adminStore.close()
  })
})

describe('the serving fields an operator can only set from here', () => {
  it('carries a NON-DEFAULT for every serving column, or the round-trip guard proves nothing', () => {
    // A console that hardcodes a default round-trips it perfectly while the operator can never change it.
    expect(Object.keys(SERVING).sort()).toEqual(Object.keys(DEFAULT_SERVING).sort())
    for (const [key, value] of Object.entries(SERVING)) {
      expect(value, key).not.toEqual(DEFAULT_SERVING[key as keyof typeof DEFAULT_SERVING])
    }
  })

  it('round-trips the serving fields', async () => {
    const { app, adminStore } = await build()
    expect((await put(app, body(SERVING))).status).toBe(200)
    expect((await list(app)).markets[0]).toMatchObject(SERVING)
    await adminStore.close()
  })

  it('round-trips a market that IS declared for RFQ, per direction', async () => {
    // `servesRfq: false` above is what frees the two direction columns; this is the other side of the flag.
    const { app, adminStore } = await build()
    await put(app, body({ symbol: 'USDT', servesRfq: true, rfqSellBase: true, rfqBuyBase: false }))
    expect((await list(app)).markets[0]).toMatchObject({ servesRfq: true, rfqSellBase: true, rfqBuyBase: false })
    await adminStore.close()
  })

  it('refuses a carrier mode it does not recognise, naming the field', async () => {
    const { app, adminStore } = await build()
    const res = await put(app, body({ symbol: 'USDA', carrierMode: 'sometimes' }))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toMatch(/carrierMode/)
    expect(await adminStore.listMarkets()).toEqual([])
    await adminStore.close()
  })

  it('refuses a non-boolean serving flag rather than reading it as a closed direction', async () => {
    // `"true"` is not `true`: coerced, the truthiest spelling a client has SHUTS the direction.
    const { app, adminStore } = await build()
    for (const field of ['servesOffer', 'servesRfq', 'rfqSellBase', 'rfqBuyBase']) {
      const res = await put(app, body({ symbol: 'USDA', [field]: 'true' }))
      expect(res.status, field).toBe(400)
      expect(((await res.json()) as { message: string }).message, field).toContain(field)
    }
    expect(await adminStore.listMarkets()).toEqual([])
    await adminStore.close()
  })

  it('defaults a new market to serving RFQ and not offers', async () => {
    const { app, adminStore } = await build()
    await put(app, body({ symbol: 'USDA' }))
    expect((await list(app)).markets[0]).toMatchObject({ servesRfq: true, servesOffer: false })
    await adminStore.close()
  })

  it('refuses a pre-feature body that omits symbol, rather than storing a market nothing serves', async () => {
    // The trade this makes: the old wire carried no symbol, so the route pinned servesRfq
    // false and stored a live-looking market the runtime served on no path at all.
    const { app, adminStore } = await build()
    const res = await put(app, body({ symbol: undefined }))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toMatch(/symbol/)
    expect(await adminStore.listMarkets()).toEqual([])
    await adminStore.close()
  })

  it('serves a market the console form itself creates over RFQ, with no flag for the operator to find', async () => {
    // The gate, driven through the form rather than a hand-written body. The wire carried no
    // `symbol`, so the route pinned servesRfq false and the runtime — which reads the row —
    // registered nothing for a market the console listed as live.
    const { app, adminStore } = await build()
    const { blankMarket, marketBody } = consoleForm()
    const draft = {
      ...blankMarket(),
      quote: USDT,
      quoteDecimals: '6',
      symbol: 'USDA',
      feedUrl: 'https://feed.test/price',
      pricePath: '/price',
      sellBaseMin: '1',
      sellBaseMax: '1000',
    }
    expect((await put(app, marketBody(draft))).status).toBe(200)
    const rows = await adminStore.listMarkets()
    expect(rows[0]).toMatchObject({ servesRfq: true, servesOffer: false, carrierMode: 'priced' })
    const rfq = assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, { dustSats: 330n, pricedByDefault: false })
    expect(rfq.map((market) => market.symbol)).toEqual(['USDA'])
    await adminStore.close()
  })

  it('refuses a console draft whose decimals nobody filled, rather than storing 0', async () => {
    const { app, adminStore } = await build()
    const { blankMarket, marketBody } = consoleForm()
    const draft = {
      ...blankMarket(),
      quote: USDT,
      symbol: 'USDA',
      feedUrl: 'https://feed.test/price',
      pricePath: '/price',
    }
    const res = await put(app, marketBody(draft))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toMatch(/quoteDecimals/)
    expect(await adminStore.listMarkets()).toEqual([])
    await adminStore.close()
  })
})

describe('the notice a market save returns', () => {
  // The OLD text said the opposite — "In-flight swaps keep the terms they were quoted
  // with" — true of RFQ, false of a fillable offer row (`ops/assetOffers.ts:373-378`).
  const ADMITTED = /already (recorded as )?fillable|already admitted/i
  const UNTOLD = /maker is not told|no way to tell the maker/i

  it('warns that a save can refuse offers already admitted, and that the maker is not told', async () => {
    const { app, adminStore } = await build()
    const notice = (await list(app)).restartNotice
    expect(notice).toMatch(ADMITTED)
    expect(notice).toMatch(UNTOLD)
    expect(notice).not.toMatch(/In-flight swaps keep the terms they were quoted with/)
    const written = (await (await put(app, body({ symbol: 'USDT' }))).json()) as { restartNotice: string }
    expect(written.restartNotice).toBe(notice)
    await adminStore.close()
  })

  it('keeps the RFQ half, which was the correct sentence in the old copy', async () => {
    const { app, adminStore } = await build()
    expect((await list(app)).restartNotice).toMatch(/RFQ/)
    await adminStore.close()
  })

  it('makes both claims in the FORM too, against the same two regexes, not only after a save', async () => {
    const start = appSource.indexOf('/* ==== asset markets — BEGIN')
    const end = appSource.indexOf('/* ==== asset markets — END')
    const form = appSource.slice(appSource.indexOf('const marketForm', start), end)
    expect(form).toMatch(ADMITTED)
    expect(form).toMatch(UNTOLD)
  })
})

describe('a console save round-trips what the API handed it', () => {
  const saved = async () => {
    const built = await build()
    await put(built.app, body({ sellBaseFeeBps: 0, buyBaseFeeBps: 900, ...SERVING }))
    return built
  }

  it('sends back every editable field the API returned', async () => {
    const { app, adminStore } = await saved()
    const [row] = (await list(app)).markets
    const { draftFrom, marketBody } = consoleForm()
    expect(Object.keys(marketBody(draftFrom(row!))).sort()).toEqual(consoleKeys(row!))
    await adminStore.close()
  })

  it('offers a new market a slot for every editable field too', async () => {
    const { app, adminStore } = await saved()
    const [row] = (await list(app)).markets
    const { blankMarket, marketBody } = consoleForm()
    expect(Object.keys(marketBody(blankMarket())).sort()).toEqual(consoleKeys(row!))
    await adminStore.close()
  })

  it('leaves the stored market unchanged, per-direction spread included', async () => {
    const { app, adminStore } = await saved()
    const [before] = (await list(app)).markets
    const { draftFrom, marketBody } = consoleForm()
    expect((await put(app, marketBody(draftFrom(before!)))).status).toBe(200)
    expect(editable((await list(app)).markets[0]!)).toEqual(editable(before!))
    await adminStore.close()
  })

  it('leaves a market whose asset is the base unchanged too', async () => {
    const { app, adminStore } = await build()
    const reversed = { base: USDT, quote: null, sellBase: { min: '10', max: '20' }, buyBase: { min: '1', max: '2' } }
    await put(app, body({ ...reversed, sellBaseFeeBps: 0, buyBaseFeeBps: 900, ...SERVING }))
    const [before] = (await list(app)).markets
    const { draftFrom, marketBody } = consoleForm()
    expect((await put(app, marketBody(draftFrom(before!)))).status).toBe(200)
    expect(editable((await list(app)).markets[0]!)).toEqual(editable(before!))
    await adminStore.close()
  })

  it('still quotes the spread the operator set', async () => {
    const { app, adminStore } = await saved()
    const { draftFrom, marketBody } = consoleForm()
    await put(app, marketBody(draftFrom((await list(app)).markets[0]!)))
    const [view] = assetMarketPolicy(await adminStore.listMarkets()).pricing
    expect(view).toMatchObject({ sellBaseFeeBps: 0, buyBaseFeeBps: 900 })
    await adminStore.close()
  })

  it('refuses a bps draft that is not a number, rather than clearing the spread to inherited', async () => {
    const { app, adminStore } = await saved()
    const { draftFrom, marketBody } = consoleForm()
    const draft = draftFrom((await list(app)).markets[0]!)
    draft.sellBaseFeeBps = 'abc'
    expect((await put(app, marketBody(draft))).status).toBe(400)
    expect(await adminStore.listMarkets()).toMatchObject([{ sellBaseFeeBps: 0, buyBaseFeeBps: 900 }])
    await adminStore.close()
  })
})

describe('the harness carries the deployment facts the real Services does', () => {
  it('names the dust and both carrier flags, which the route is about to read', async () => {
    // Absent, the route throws before Task 8's assertions ever run.
    const { services, adminStore } = await build()
    expect(services.arkade.dustSats).toBe(330n)
    expect(services.policy).toMatchObject({ assetCarrierPricing: false, offerChargesDeliveredCarrier: false })
    await adminStore.close()
  })
})

describe('GET /api/markets — the policy an operator cannot otherwise see', () => {
  it('reports the carrier, and that nobody is paying for it', async () => {
    const { app, adminStore } = await build()
    const seen = (await list(app)) as unknown as {
      carrier: { sats: string; rfqPriced: boolean; offerCharged: boolean }
    }
    // Both false is the shipped default: the solver funds 330 sats per asset
    // payout out of margin and no screen says so.
    expect(seen.carrier).toEqual({ sats: '330', rfqPriced: false, offerCharged: false })
    await adminStore.close()
  })

  it('reads rfqPriced and offerCharged from policy rather than shipping them hardcoded', async () => {
    const { app, adminStore } = await build({
      carrier: { assetCarrierPricing: true, offerChargesDeliveredCarrier: true },
    })
    const seen = (await list(app)) as unknown as { carrier: { rfqPriced: boolean; offerCharged: boolean } }
    expect(seen.carrier).toMatchObject({ rfqPriced: true, offerCharged: true })
    await adminStore.close()
  })

  it('reports which RFQ directions this process is actually open on', async () => {
    const { app, adminStore } = await build()
    await put(app, body())
    const seen = (await list(app)).markets as unknown as {
      rfqDirections: { sellBase: boolean; buyBase: boolean }
    }[]
    expect(seen[0]!.rfqDirections).toEqual({ sellBase: true, buyBase: true })
    await adminStore.close()
  })

  it('reports a direction the running process closed, which the row cannot show', async () => {
    const { app, adminStore } = await build({ closed: 'buy_base' })
    await put(app, body())
    const seen = (await list(app)).markets as unknown as { rfqDirections: { buyBase: boolean } }[]
    expect(seen[0]!.rfqDirections.buyBase).toBe(false)
    await adminStore.close()
  })
})
