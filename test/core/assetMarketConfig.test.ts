/**
 * What an operator may declare as a market, and what is refused.
 *
 * The bps bounds get their own describe block and the most attention, because
 * they are the one rule here whose failure is a fund loss rather than a refusal:
 * at 10000 the `buy_base` price comparison goes non-positive and every offer is
 * accepted at any price. That shipped once. `offerWithinTolerance` refuses it at
 * run time and these tests exist to make sure the WRITE path is never weaker,
 * so a market that would be refused on every offer cannot be stored looking
 * healthy.
 */
import { describe, it, expect } from 'vitest'
import {
  assetMarketFeedFor,
  assetMarketFrom,
  assetMarketJson,
  assetMarketKey,
  assetMarketPolicy,
  feedCredential,
  sharedAssetFeed,
  validateAssetMarket,
  withoutFeedCredential,
  withoutFeedCredentials,
  DEFAULT_SERVING,
  type AssetMarketConfig,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { BPS_DENOMINATOR, offerWithinTolerance } from '@arkade-os/solver-core/core/assetOfferPrice.js'
import { priceFrom } from '@arkade-os/solver-core/core/priceFeed.js'

/** 68 hex characters — an asset id is a 32-byte txid plus a u16 index. */
const USDT = 'aa'.repeat(34)
const OTHER = 'bb'.repeat(34)
const USDA = 'cc'.repeat(34)

const market = (over: Partial<AssetMarketConfig> = {}): AssetMarketConfig => ({
  ...DEFAULT_SERVING,
  // Offer-only, so each case below stays about the rule it names; `rfq` re-spreads.
  servesRfq: false,
  base: null,
  quote: USDT,
  baseDecimals: 8,
  quoteDecimals: 6,
  feedUrl: 'https://feed.test/api/v3/ticker/price?symbol=BTCUSDT',
  pricePath: '/price',
  toleranceBps: 10,
  feeBps: 0,
  sellBaseFeeFlat: 0n,
  buyBaseFeeFlat: 0n,
  sellBase: null,
  buyBase: null,
  enabled: true,
  ...over,
})

describe('legs', () => {
  it('takes BTC against an asset, with null as the BTC leg', () => {
    expect(() => validateAssetMarket(market())).not.toThrow()
  })

  it('takes an asset against another asset', () => {
    expect(() => validateAssetMarket(market({ base: USDT, quote: OTHER }))).not.toThrow()
  })

  it('refuses a leg that is not a 68-character asset id', () => {
    expect(() => validateAssetMarket(market({ quote: 'aa'.repeat(32) }))).toThrow(/68-character/)
  })

  it('refuses an UPPERCASE asset id, which § 2 says is a different string', () => {
    expect(() => validateAssetMarket(market({ quote: USDT.toUpperCase() }))).toThrow(/lowercase/)
  })

  it('refuses a market whose two legs are the same thing', () => {
    expect(() => validateAssetMarket(market({ base: USDT, quote: USDT }))).toThrow(/both legs/)
    expect(() => validateAssetMarket(market({ base: null, quote: null }))).toThrow(/BTC on both legs/)
  })
})

describe('the market key is derived and order-free', () => {
  it('gives one key whichever way round the legs are stated', () => {
    // The property that makes a pair unrepresentable twice. Without it the
    // primary key admits two rows for one market, and `pricing.find()` resolves
    // which feed applies by row order.
    expect(assetMarketKey(null, USDT)).toBe(assetMarketKey(USDT, null))
  })

  it('is the canonical § 2 market key, so it matches what the wire subscribes under', () => {
    // Both legs are on the arkade corridor, so § 2's "arkade first" clause does
    // not apply and the ordering is lexicographic — which puts a leading-`a`
    // asset id before the literal `btc`. Pinned as the real derivation rather
    // than the intuitive "BTC comes first", because the console shows this
    // string and a reader has to be able to recognise it.
    expect(assetMarketKey(null, USDT)).toBe(`arkade:${USDT}/arkade:btc`)
    expect(assetMarketKey(null, OTHER)).toBe(`arkade:${OTHER}/arkade:btc`)
  })

  it('orders two asset legs lexicographically, not by which was typed first', () => {
    expect(assetMarketKey(OTHER, USDT)).toBe(`arkade:${USDT}/arkade:${OTHER}`)
    expect(assetMarketKey(USDT, OTHER)).toBe(`arkade:${USDT}/arkade:${OTHER}`)
  })
})

describe('bps bounds — the gate that must never be switched off', () => {
  for (const key of ['toleranceBps', 'feeBps'] as const) {
    it(`refuses ${key} at exactly ${BPS_DENOMINATOR}, which is the gate disabled`, () => {
      expect(() => validateAssetMarket(market({ [key]: BPS_DENOMINATOR }))).toThrow(/switched off/)
    })

    it(`refuses ${key} above ${BPS_DENOMINATOR}`, () => {
      expect(() => validateAssetMarket(market({ [key]: 25_000 }))).toThrow(/must be an integer/)
    })

    it(`refuses a negative ${key}`, () => {
      expect(() => validateAssetMarket(market({ [key]: -1 }))).toThrow(/must be an integer/)
    })

    it(`refuses a fractional ${key}`, () => {
      expect(() => validateAssetMarket(market({ [key]: 12.5 }))).toThrow(/must be an integer/)
    })

    it(`admits ${key} at ${BPS_DENOMINATOR - 1}, one below the ceiling`, () => {
      expect(() => validateAssetMarket(market({ [key]: BPS_DENOMINATOR - 1 }))).not.toThrow()
    })
  }

  /**
   * The bound this file checks and the bound the money path checks are ONE
   * value, not two that happen to agree.
   *
   * Asserted by construction rather than by comparing two literals: every value
   * `validateAssetMarket` admits must also be one `offerWithinTolerance` will
   * act on. A config bound loosened past the runtime guard would store markets
   * that are refused on every offer; loosened the other way it would store the
   * fund-loss case.
   */
  it('never admits a spread the runtime price gate refuses outright', () => {
    for (const bps of [0, 1, 9_998, 9_999, BPS_DENOMINATOR, BPS_DENOMINATOR + 1]) {
      let admitted = true
      try {
        validateAssetMarket(market({ toleranceBps: bps, feeBps: bps }))
      } catch {
        admitted = false
      }
      // A wildly underpriced buy_base offer: it clears only if the gate is off.
      const gateIsOff = offerWithinTolerance({
        depositAmount: 1n,
        wantAmount: 100_000_000n,
        direction: 'buy_base',
        market: { baseDecimals: 8, quoteDecimals: 6, toleranceBps: bps, feeBps: bps },
        feed: priceFrom('100000'),
      })
      expect(admitted && gateIsOff).toBe(false)
    }
  })
})

describe('decimals', () => {
  it('refuses a precision past what convertAmount can carry', () => {
    expect(() => validateAssetMarket(market({ quoteDecimals: 37 }))).toThrow(/0\.\.36/)
  })

  it('refuses a fractional or negative precision', () => {
    expect(() => validateAssetMarket(market({ baseDecimals: 8.5 }))).toThrow(/0\.\.36/)
    expect(() => validateAssetMarket(market({ baseDecimals: -1 }))).toThrow(/0\.\.36/)
  })

  it('admits zero decimals, which is a legitimate asset', () => {
    expect(() => validateAssetMarket(market({ quoteDecimals: 0 }))).not.toThrow()
  })
})

describe('the feed', () => {
  it('refuses a market with no feed at all', () => {
    expect(() => validateAssetMarket(market({ feedUrl: '   ' }))).toThrow(/cannot be priced/)
  })

  it('refuses a relative URL', () => {
    expect(() => validateAssetMarket(market({ feedUrl: '/api/price' }))).toThrow(/absolute URL/)
  })

  it('refuses a file: URL, which would read the solver’s own disk', () => {
    // The admin port has no authentication of its own; a feed scheme that
    // reaches the filesystem turns a pricing knob into a file read.
    expect(() => validateAssetMarket(market({ feedUrl: 'file:///etc/passwd', pricePath: '/x' }))).toThrow(
      /http or https/,
    )
  })

  it('refuses a price path that is not an RFC 6901 pointer', () => {
    expect(() => validateAssetMarket(market({ pricePath: 'price' }))).toThrow(/JSON pointer/)
  })

  it('refuses an empty price path when it cannot be derived from the URL', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'https://unknown.test/x', pricePath: '' }))).toThrow(
      /pricePath is required/,
    )
  })

  it('admits an empty price path for a provider whose shape is known', () => {
    expect(() =>
      validateAssetMarket(market({ feedUrl: 'https://api.binance.test/ticker?symbol=BTCUSDT', pricePath: '' })),
    ).not.toThrow()
  })
})

describe('directional feeds', () => {
  const shared = {
    feedUrl: 'https://feed.test/shared',
    pricePath: '/shared',
  }

  it('inherits the shared feed for both directions when neither override is set', () => {
    const configured = market(shared)
    expect(assetMarketFeedFor(configured, 'sell_base')).toEqual({
      feedUrl: shared.feedUrl,
      pricePath: '/shared',
      derivedPath: false,
    })
    expect(assetMarketFeedFor(configured, 'buy_base')).toEqual(assetMarketFeedFor(configured, 'sell_base'))
    expect(sharedAssetFeed(configured)).toEqual(assetMarketFeedFor(configured, 'sell_base'))
  })

  it('uses each direction override with its own URL and JSON pointer', () => {
    const configured = market({
      ...shared,
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: 'https://feed.test/buy',
      buyBasePricePath: '/buy',
    })
    expect(assetMarketFeedFor(configured, 'sell_base')).toEqual({
      feedUrl: 'https://feed.test/sell',
      pricePath: '/sell',
      derivedPath: false,
    })
    expect(assetMarketFeedFor(configured, 'buy_base')).toEqual({
      feedUrl: 'https://feed.test/buy',
      pricePath: '/buy',
      derivedPath: false,
    })
  })

  it('derives a path from a directional URL rather than inheriting the shared pointer', () => {
    const sell = assetMarketFeedFor(
      market({
        feedUrl: 'https://feed.test/shared',
        pricePath: '/different',
        sellBaseFeedUrl: 'https://api.binance.test/ticker?symbol=BTCUSDT',
      }),
      'sell_base',
    )
    expect(sell).toEqual({
      feedUrl: 'https://api.binance.test/ticker?symbol=BTCUSDT',
      pricePath: '/price',
      derivedPath: true,
    })
  })

  it('validates the effective directional feed, including a path derived from its URL', () => {
    const configured = market({
      ...shared,
      sellBaseFeedUrl: 'https://api.binance.test/ticker?symbol=BTCUSDT',
    })
    expect(() => validateAssetMarket(configured)).not.toThrow()
    expect(assetMarketFeedFor(configured, 'sell_base')).toEqual({
      feedUrl: 'https://api.binance.test/ticker?symbol=BTCUSDT',
      pricePath: '/price',
      derivedPath: true,
    })
  })

  it('lets a directional pointer override the shared pointer while keeping the shared URL', () => {
    expect(assetMarketFeedFor(market({ ...shared, buyBasePricePath: '/buy' }), 'buy_base')).toEqual({
      feedUrl: shared.feedUrl,
      pricePath: '/buy',
      derivedPath: false,
    })
  })

  it('carries overrides through the market policy for the offer and RFQ paths', () => {
    const { pricing } = assetMarketPolicy([
      market({
        ...shared,
        sellBaseFeedUrl: 'https://feed.test/sell',
        sellBasePricePath: '/sell',
        buyBaseFeedUrl: 'https://feed.test/buy',
        buyBasePricePath: '/buy',
      }),
    ])
    expect(pricing[0]).toMatchObject({
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: 'https://feed.test/buy',
    })
  })

  it('names the directional field in validation errors', () => {
    expect(() => validateAssetMarket(market({ ...shared, sellBaseFeedUrl: 'ftp://feed.test/sell' }))).toThrow(
      /sellBaseFeedUrl must be http or https/,
    )
    expect(() => validateAssetMarket(market({ ...shared, sellBasePricePath: 'sell' }))).toThrow(
      /sellBasePricePath must be a JSON pointer/,
    )
    expect(() => validateAssetMarket(market({ ...shared, buyBaseFeedUrl: 'https://unknown.test/x' }))).toThrow(
      /buyBasePricePath is required/,
    )
    expect(() => validateAssetMarket(market({ ...shared, buyBaseFeedUrl: 'http://127.0.0.1/price' }))).toThrow(
      /buyBaseFeedUrl.*private, loopback or link-local/,
    )
  })

  it('allows a stored directional feed on a private host at startup only', () => {
    const privateFeed = market({
      ...shared,
      buyBaseFeedUrl: 'http://127.0.0.1:8080/price',
      buyBasePricePath: '/price',
    })
    expect(() => validateAssetMarket(privateFeed)).toThrow(/private, loopback or link-local/)
    expect(() => assetMarketPolicy([privateFeed])).not.toThrow()
  })

  it.each(['HTTP', 'HTTPS'])('accepts a declared public feed with an uppercase %s scheme', (scheme) => {
    const feedUrl = `${scheme}://feed.test/p?venue=retail`
    expect(() => validateAssetMarket(market({ feedUrl, feedPublic: true, pricePath: '/p' }))).not.toThrow()
    expect(feedCredential(`${feedUrl}#fragment`, true)).toBe(true)
    expect(feedCredential(`${feedUrl}&api_key=fixture-credential`, true)).toBe(true)
  })

  it('round-trips only the overrides that are set', () => {
    const configured = assetMarketFrom({
      base: null,
      quote: USDT,
      baseDecimals: 8,
      quoteDecimals: 6,
      ...shared,
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: '',
      buyBasePricePath: ' ',
      toleranceBps: 10,
      feeBps: 0,
    })
    expect(configured.sellBaseFeedUrl).toBe('https://feed.test/sell')
    expect(configured.buyBaseFeedUrl).toBeUndefined()
    expect(assetMarketJson(configured)).toMatchObject({
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
    })
    expect(assetMarketJson(configured)).not.toHaveProperty('buyBaseFeedUrl')
    expect(assetMarketJson(configured)).not.toHaveProperty('buyBasePricePath')
  })

  it('redacts overlapping credential-bearing feed URLs longest-first', () => {
    const shared = 'https://feed.example/p?apikey=A'
    const directional = 'https://feed.example/p?apikey=A&token=B'
    const message = `shared ${shared}; directional ${directional}`
    expect(withoutFeedCredentials(message, [shared, directional])).toBe('shared <feed URL>; directional <feed URL>')
  })

  it('does not redact very short credential values, which would corrupt unrelated diagnostics', () => {
    const feed = 'https://user:1@feed.example/price'
    expect(withoutFeedCredential(`denied account 1 at ${feed}`, feed)).toBe('denied account 1 at <feed URL>')
  })

  it('detects and redacts percent-encoded credential names when URL parsing fails', () => {
    const malformed = 'https://feed .example/price?%74oken=review-secret'
    expect(feedCredential(malformed)).toBe(true)
    expect(withoutFeedCredential(`rejected ${malformed}`, malformed)).toBe('rejected <feed URL>')
    let message = ''
    try {
      validateAssetMarket(market({ ...shared, buyBaseFeedUrl: malformed }))
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('<feed URL>')
    expect(message).not.toContain('review-secret')
  })

  it('treats unfamiliar query parameters and opaque path segments as credentials', () => {
    expect(feedCredential('https://feed.example/price?opaque=secret')).toBe(true)
    expect(feedCredential('https://feed.example/v1/secret-path-token/price')).toBe(true)
    expect(feedCredential('https://feed.example/v1/a1b2c3d4e5f6g7h8i9j0/price')).toBe(true)
    expect(feedCredential('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT')).toBe(false)
    expect(feedCredential('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd')).toBe(false)
  })

  it('accepts a numeric price selector while checking other query parameters for credentials', () => {
    const feed = 'https://feed.example/p?price=99000.00'
    expect(feedCredential(feed)).toBe(false)
    expect(feedCredential('https://feed.example/p?price=fixture-credential')).toBe(true)
    expect(feedCredential(`${feed}&api_key=fixture-credential`)).toBe(true)
    expect(feedCredential(`${feed}#fixture-fragment`)).toBe(true)
  })
})

describe('payout bounds', () => {
  it('admits a direction closed with a zero maximum', () => {
    // The documented way to make a market one-way without splitting it in two.
    expect(() => validateAssetMarket(market({ buyBase: { min: 0n, max: 0n } }))).not.toThrow()
  })

  it('refuses a minimum above its maximum, which admits no amount at all', () => {
    expect(() => validateAssetMarket(market({ sellBase: { min: 10n, max: 5n } }))).toThrow(/may not exceed/)
  })

  it('refuses a negative bound', () => {
    expect(() => validateAssetMarket(market({ sellBase: { min: -1n, max: 5n } }))).toThrow(/not be negative/)
  })
})

describe('directional flat fees', () => {
  it('refuses a negative fee on either input leg', () => {
    expect(() => validateAssetMarket(market({ sellBaseFeeFlat: -1n }))).toThrow(/sellBaseFeeFlat/)
    expect(() => validateAssetMarket(market({ buyBaseFeeFlat: -1n }))).toThrow(/buyBaseFeeFlat/)
  })
})

describe('assetMarketPolicy', () => {
  it('produces nothing at all from no markets, which is the untouched default', () => {
    expect(assetMarketPolicy([])).toEqual({ pairs: [], pricing: [] })
  })

  it('produces the pair and the pricing for a served market', () => {
    const { pairs, pricing } = assetMarketPolicy([market({ sellBaseFeeFlat: 330n, buyBaseFeeFlat: 1_000_000n })])
    expect(pairs).toEqual([{ a: null, b: USDT }])
    expect(pricing[0]).toMatchObject({
      base: null,
      quote: USDT,
      toleranceBps: 10,
      feeBps: 0,
      sellBaseFeeFlat: 330n,
      buyBaseFeeFlat: 1_000_000n,
    })
  })

  it('drops a disabled market from BOTH lists, keeping admission and pricing aligned', () => {
    const { pairs, pricing } = assetMarketPolicy([market({ enabled: false })])
    expect(pairs).toEqual([])
    expect(pricing).toEqual([])
  })

  it('keeps the enabled ones when only some are disabled', () => {
    const { pairs, pricing } = assetMarketPolicy([market(), market({ base: USDT, quote: OTHER, enabled: false })])
    expect(pairs).toEqual([{ a: null, b: USDT }])
    expect(pricing).toHaveLength(1)
  })

  it('omits an absent bound rather than passing an explicit undefined', () => {
    // `AssetOfferService.boundsFor` returns `bounds ?? null`, and a `max: 0n`
    // read means "direction closed" — so the difference between an absent key
    // and a present-but-undefined one is load-bearing.
    expect('sellBase' in assetMarketPolicy([market()]).pricing[0]!).toBe(false)
    expect(assetMarketPolicy([market({ sellBase: { min: 1n, max: 2n } })]).pricing[0]!.sellBase).toEqual({
      min: 1n,
      max: 2n,
    })
  })

  it('refuses two rows describing the same pair, even with the legs swapped', () => {
    // Unreachable through the store, whose primary key forbids it. Checked
    // because startup reads whatever is on disk and a hand-edited database must
    // not be able to make `pricing.find()` pick a feed by row order.
    expect(() => assetMarketPolicy([market(), market({ base: USDT, quote: null })])).toThrow(/only once/)
  })

  it('validates a DISABLED market too, rather than waving it through unread', () => {
    // A paused market is one an operator intends to resume; discovering on that
    // morning that it never loaded is discovering it at the worst moment.
    expect(() => assetMarketPolicy([market({ enabled: false, toleranceBps: BPS_DENOMINATOR })])).toThrow(/switched off/)
  })
})

describe('the serving fields', () => {
  const rfq = (over: Partial<AssetMarketConfig> = {}) => ({ ...market(), ...DEFAULT_SERVING, symbol: 'USDA', ...over })

  it('refuses a symbol that is not a legal env stem', () => {
    expect(() => validateAssetMarket(rfq({ symbol: 'usda' }))).toThrow(/uppercase alphanumerics/)
    expect(() => validateAssetMarket(rfq({ symbol: 'US-DA' }))).toThrow(/uppercase alphanumerics/)
  })

  it('requires a symbol from a market declared for RFQ', () => {
    expect(() => validateAssetMarket(rfq({ symbol: null }))).toThrow(/symbol is required/)
  })

  it('accepts a two-asset RFQ market and an unnamed offer-only market', () => {
    expect(() => validateAssetMarket(rfq({ base: USDA, quote: OTHER }))).not.toThrow()
    expect(() => validateAssetMarket(rfq({ base: USDA, quote: OTHER, servesRfq: false, symbol: null }))).not.toThrow()
  })

  it('refuses two markets sharing one symbol', () => {
    expect(() => assetMarketPolicy([rfq(), rfq({ base: null, quote: OTHER })])).toThrow(
      /two markets share the symbol USDA/,
    )
  })

  it('lets two markets share a NULL symbol', () => {
    const offerOnly = { ...rfq({ servesRfq: false, symbol: null }) }
    expect(() => assetMarketPolicy([offerOnly, { ...offerOnly, base: null, quote: OTHER }])).not.toThrow()
  })
})

describe('a feed URL the admin port must not be talked into fetching', () => {
  const REFUSED = [
    'http://127.0.0.1/price',
    'http://localhost:8080/price',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.1.2.3/price',
    'http://192.168.0.5/price',
    'http://172.16.9.9/price',
    'http://[::1]/price',
    'http://[fd00::1]/price',
    'http://0.0.0.0/price',
  ]

  it.each(REFUSED)('refuses %s on a write', (feedUrl) => {
    expect(() => validateAssetMarket(market({ feedUrl }))).toThrow(/private, loopback or link-local/)
  })

  it('admits a public feed', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'https://api.binance.com/api/v3/ticker/price' }))).not.toThrow()
  })

  it('still admits a stored row at startup, which was written under the old rule', () => {
    // Refusing here would take four unrelated BTC corridors down on upgrade,
    // for a deployment whose feed is a sidecar it deliberately runs on loopback.
    expect(() =>
      assetMarketPolicy([market({ feedUrl: 'http://127.0.0.1:8080/price', pricePath: '/price' })]),
    ).not.toThrow()
  })
})

describe('the predicate actually closes the class it names', () => {
  it('refuses the metadata address in its IPv4-mapped-IPv6 form, which URL renders as hex', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://[::ffff:169.254.169.254]/latest/meta-data/' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  it('admits a real public vendor whose hostname happens to start with fc', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'https://fcsapi.com/api-v3/forex/latest' }))).not.toThrow()
  })

  it('refuses a trailing-dot FQDN for localhost', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://localhost./price' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  it('refuses the rest of the fe80::/10 range, not just the fe80: literal', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://[febf::1]/price' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  // RFC 6598 CGNAT, 100.64.0.0/10 — Fly.io routes it to internal Wireguard
  // peers, and other providers use it for load-balancer health endpoints.
  it('refuses 100.64.0.0, the CGNAT range’s first address', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://100.64.0.0/price' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  it('refuses 100.127.255.255, the CGNAT range’s last address', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://100.127.255.255/price' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  it('admits 100.63.255.255, one address below the CGNAT range', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://100.63.255.255/price' }))).not.toThrow()
  })

  it('admits 100.128.0.0, one address above the CGNAT range', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://100.128.0.0/price' }))).not.toThrow()
  })

  it('refuses a CGNAT address in its IPv4-mapped-IPv6 form, which URL renders as hex', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://[::ffff:100.64.0.1]/price' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  it('refuses fec0::1, deprecated IPv6 site-local', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://[fec0::1]/price' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  it('refuses feff::1, the last address of the merged fe80::/9', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://[feff::1]/price' }))).toThrow(
      /private, loopback or link-local/,
    )
  })

  // Fails the moment someone rewrites the class as `startsWith('fe')` — the
  // same over-refusal that blocked fcsapi.com.
  it('admits fe7f::1, one group below the range', () => {
    expect(() => validateAssetMarket(market({ feedUrl: 'http://[fe7f::1]/price' }))).not.toThrow()
  })
})
