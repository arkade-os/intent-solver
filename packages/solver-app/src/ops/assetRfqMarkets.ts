/**
 * Which asset markets this deployment serves over RFQ, and under which symbol.
 *
 * Console rows are the serve list, symbol included. The configured tokens are
 * still parsed — they seed those columns once — but nothing below reads them.
 */
import { corridorEnabledFrom } from '@arkade-os/solver-core/core/corridorEnabled.js'
import { type ReadableAssetRfqMarket } from '@arkade-os/solver-corridors/corridors/assetRfq.js'
import type { AssetRfqMarket } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { assetMarketFeedFor, rfqSymbolFor } from '@arkade-os/solver-core/core/assetMarketConfig.js'
import type { AssetMarketPricingView, CarrierMode } from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { assetCardMarkets, type AssetCardMarket } from '@arkade-os/solver-core/core/registryCard.js'
import type { AssetMarket } from './assetOffers.js'
import type { AssetMarketRow, ServingSeed } from '../admin/db.js'

/**
 * One served asset, its operator-facing label, and whether each direction is open.
 *
 * Directions by the leg the CLIENT gives, not `sell_base`/`buy_base`: which leg is
 * the base is a fact about a market row, which config does not have.
 */
export interface AssetRfqToken {
  symbol: string
  /** Canonical 68-hex Arkade asset id — the identity, and what reaches the wire. */
  assetId: string
  enabled: Readonly<{ clientGivesAsset: boolean; clientGetsAsset: boolean }>
  /** `ASSET_<SYMBOL>_APPROVAL_THRESHOLD`, ATOMIC units; null carries no gate. */
  approvalThresholdUnits: bigint | null
}

const SYMBOL = /^[A-Z][A-Z0-9]{0,11}$/
const ASSET_ID = /^[0-9a-f]{68}$/
const WHOLE = /^[0-9]+$/

/** At BOOT, never a runtime `unreadable`. No sign is admitted; `0` gates every swap. */
const approvalThresholdFrom = (symbol: string, raw: string | undefined): bigint | null => {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  if (!WHOLE.test(trimmed)) {
    throw new Error(
      `ASSET_${symbol}_APPROVAL_THRESHOLD must be a whole number of the asset's atomic units, got ${JSON.stringify(raw)}`,
    )
  }
  return BigInt(trimmed)
}

/** A direction an operator closed: registered, and refusing every amount. */
const CLOSED = { min: 0n, max: 0n }

/**
 * Payable assets carrying no approval threshold. Boot logs these: one corridor
 * pays several assets through one gate, so adding an asset leaves it ungated.
 */
export const ungatedAssetSymbols = (tokens: readonly AssetRfqToken[]): readonly string[] =>
  tokens.filter((token) => token.approvalThresholdUnits === null).map((token) => token.symbol)

/**
 * `SYMBOL:<asset id>`, comma separated. Empty or unset names no symbols; the
 * console rows are still the serve list.
 */
export const parseAssetRfqTokens = (
  raw: string | undefined,
  read: (name: string) => string | undefined,
): readonly AssetRfqToken[] => {
  const trimmed = raw?.trim()
  if (!trimmed) return []
  const seenSymbol = new Set<string>()
  const seenAsset = new Set<string>()
  return trimmed.split(',').map((entry) => {
    const [symbol, assetId, ...rest] = entry.trim().split(':')
    if (!symbol || !assetId || rest.length > 0) {
      throw new Error(`ASSET_MARKETS entry must be SYMBOL:<asset id>, got ${JSON.stringify(entry)}`)
    }
    if (!SYMBOL.test(symbol)) {
      throw new Error(`ASSET_MARKETS symbol must be 1-12 uppercase alphanumerics starting with a letter, got ${symbol}`)
    }
    if (!ASSET_ID.test(assetId)) {
      throw new Error(`ASSET_MARKETS asset id must be 68 lowercase hex characters, got ${JSON.stringify(assetId)}`)
    }
    // A repeated SYMBOL collides the env stems, so an operator closing one
    // direction would close another market's without being told. A repeated
    // ASSET would register one pair twice, which the registry refuses later and
    // at a point that names neither entry.
    if (seenSymbol.has(symbol)) throw new Error(`ASSET_MARKETS lists symbol ${symbol} twice`)
    if (seenAsset.has(assetId)) throw new Error(`ASSET_MARKETS lists asset ${assetId} twice`)
    seenSymbol.add(symbol)
    seenAsset.add(assetId)
    const open = (name: string): boolean => corridorEnabledFrom(name, read(name))
    const enabled = {
      clientGivesAsset: open(`ASSET_${symbol}_TO_BTC_ENABLED`),
      clientGetsAsset: open(`ASSET_${symbol}_FROM_BTC_ENABLED`),
    }
    const thresholdName = `ASSET_${symbol}_APPROVAL_THRESHOLD`
    return { symbol, assetId, enabled, approvalThresholdUnits: approvalThresholdFrom(symbol, read(thresholdName)) }
  })
}

/** What `carrier_mode` resolves against: the chain's dust floor and the deployment default. */
export interface AssetRfqCarrier {
  dustSats: bigint
  /** `ASSET_CARRIER_PRICING`, which `'inherit'` follows. */
  pricedByDefault: boolean
}

const carrierPriced = (mode: CarrierMode, pricedByDefault: boolean): boolean =>
  mode === 'inherit' ? pricedByDefault : mode === 'priced'

export const carrierSatsFor = (mode: CarrierMode, carrier: AssetRfqCarrier): bigint =>
  carrierPriced(mode, carrier.pricedByDefault) ? carrier.dustSats : 0n

/**
 * A closed direction becomes `{ min: 0n, max: 0n }` — registered, refusing by
 * amount — not an unbounded payout. The reader for a hand-edited database:
 * `validateAssetMarket` already refuses an incoherent row at write time.
 */
export const assetRfqMarketsFrom = (
  pricing: readonly AssetMarketPricingView[],
  carrier: AssetRfqCarrier,
): readonly AssetRfqMarket[] =>
  pricing.flatMap((market) => {
    if (!market.servesRfq || market.symbol === null) return []
    const sellBase = market.rfqSellBase ? (market.sellBase ?? CLOSED) : CLOSED
    const buyBase = market.rfqBuyBase ? (market.buyBase ?? CLOSED) : CLOSED
    if (sellBase.max === 0n && buyBase.max === 0n) return []
    return [
      {
        base: market.base,
        quote: market.quote,
        symbol: market.symbol,
        baseDecimals: market.baseDecimals,
        quoteDecimals: market.quoteDecimals,
        feeBps: market.feeBps,
        sellBaseFeeBps: market.sellBaseFeeBps,
        buyBaseFeeBps: market.buyBaseFeeBps,
        sellBaseFeeFlat: market.sellBaseFeeFlat,
        buyBaseFeeFlat: market.buyBaseFeeFlat,
        sellBase,
        buyBase,
        feedUrl: market.feedUrl,
        pricePath: market.pricePath,
        ...(market.sellBaseFeedUrl === undefined ? {} : { sellBaseFeedUrl: market.sellBaseFeedUrl }),
        ...(market.sellBasePricePath === undefined ? {} : { sellBasePricePath: market.sellBasePricePath }),
        ...(market.buyBaseFeedUrl === undefined ? {} : { buyBaseFeedUrl: market.buyBaseFeedUrl }),
        ...(market.buyBasePricePath === undefined ? {} : { buyBasePricePath: market.buyBasePricePath }),
        carrierSats: market.base === null || market.quote === null ? carrierSatsFor(market.carrierMode, carrier) : 0n,
      },
    ]
  })

/** The offer path's serve list: the row IS the pricing, so the declaration is the whole filter. */
export const offerMarketsFrom = (pricing: readonly AssetMarketPricingView[]): readonly AssetMarket[] =>
  pricing.filter((market) => market.servesOffer).map((market) => ({ a: market.base, b: market.quote }))

/**
 * This market's pair, in EITHER order: a configured market is oriented by its
 * console row and a recovered one by a swap row, so an ordered compare here
 * registers one pair twice — which `createCorridorReaderSet` refuses.
 */
const covers = (market: ReadableAssetRfqMarket, from: string | null, to: string | null): boolean =>
  (market.base === from && market.quote === to) || (market.base === to && market.quote === from)

/** Serving list plus previous markets that still have a non-terminal row. */
export const retainReadableMarkets = (
  serving: readonly ReadableAssetRfqMarket[],
  previous: readonly ReadableAssetRfqMarket[],
  live: readonly { fromAssetId: string | null; toAssetId: string | null }[],
): readonly ReadableAssetRfqMarket[] => [
  ...serving,
  ...previous.filter(
    (market) =>
      !serving.some((row) => covers(row, market.base, market.quote)) &&
      live.some((row) => covers(market, row.fromAssetId, row.toAssetId)),
  ),
]

/**
 * The readable list plus a market per live pair nothing in it covers — what a
 * RESTART needs and {@link retainReadableMarkets} cannot give it, carrying a
 * market forward from a previous list that at boot does not exist. The symbol
 * is derived: a deleted market has no row to read one off, and it reaches only
 * `descriptor.envStem`, which no reader path consults.
 */
export const recoverReadableMarkets = (
  readable: readonly ReadableAssetRfqMarket[],
  live: readonly { fromAssetId: string | null; toAssetId: string | null }[],
): readonly ReadableAssetRfqMarket[] => {
  const recovered: ReadableAssetRfqMarket[] = []
  for (const row of live) {
    const assetId = row.fromAssetId ?? row.toAssetId
    if (assetId === null) continue
    if ([...readable, ...recovered].some((market) => covers(market, row.fromAssetId, row.toAssetId))) continue
    recovered.push({ base: row.fromAssetId, quote: row.toAssetId, symbol: rfqSymbolFor(assetId) })
  }
  return recovered.length === 0 ? readable : [...readable, ...recovered]
}

type Bounds = { min: bigint; max: bigint }

export const samePair = (
  market: { base: string | null; quote: string | null },
  pair: { a: string | null; b: string | null },
): boolean => (market.base === pair.a && market.quote === pair.b) || (market.base === pair.b && market.quote === pair.a)

export interface ServingFields {
  symbol: string | null
  servesOffer: boolean
  servesRfq: boolean
  rfqSellBase: boolean
  rfqBuyBase: boolean
}

/** What the config says a row should serve. `taken`: symbols earlier rows hold. */
export const servingFor = (row: AssetMarketRow, seed: ServingSeed, taken: ReadonlySet<string>): ServingFields => {
  const assetId = row.base !== null && row.quote !== null ? null : (row.base ?? row.quote)
  const token = assetId === null ? undefined : seed.tokens.find((candidate) => candidate.assetId === assetId)
  const derived = assetId === null ? null : (token?.symbol ?? rfqSymbolFor(assetId))
  // Fail CLOSED on a symbol an earlier row took, the answer `repairServing` gives: a second
  // row carrying it violates idx_admin_market_symbol, and that throw is a boot nothing repairs.
  const symbol = derived === null || taken.has(derived) ? null : derived
  // `sell_base` is the client giving the base, so the asset's side of the row decides which flag is which.
  const assetIsBase = row.base === assetId
  const gives = token?.enabled.clientGivesAsset ?? true
  const gets = token?.enabled.clientGetsAsset ?? true
  const rfqSellBase = symbol !== null && (assetIsBase ? gives : gets)
  const rfqBuyBase = symbol !== null && (assetIsBase ? gets : gives)
  return {
    symbol,
    servesOffer: seed.offerMarkets.some((pair) => samePair(row, pair)),
    // The DIRECTIONS, not the symbol: both closed is a row `checkServing` rejects.
    servesRfq: rfqSellBase || rfqBuyBase,
    rfqSellBase,
    rfqBuyBase,
  }
}

const unionBounds = (...bounds: Array<Bounds | null | undefined>): Bounds | undefined => {
  const present = bounds.filter((bound): bound is Bounds => bound !== null && bound !== undefined)
  const enabled = present.filter((bound) => bound.max > 0n)
  if (enabled.length === 0) return present.length === 0 ? undefined : { min: 0n, max: 0n }
  return {
    min: enabled.reduce((value, bound) => (bound.min < value ? bound.min : value), enabled[0]!.min),
    max: enabled.reduce((value, bound) => (bound.max > value ? bound.max : value), enabled[0]!.max),
  }
}

/** Projects market directions suited to the card's client transport. */
export const assetCardMarketsFromPolicy = (args: {
  pricing: readonly AssetMarketPricingView[]
  offerMarkets: readonly AssetMarket[]
  offerBounds: Bounds
  rfqMarkets: readonly AssetRfqMarket[]
  /** @see Config.offerChargesDeliveredCarrier. REQUIRED, not optional: `cli card`
   * and `/api/card` both publish through here and the CLI silently omitted it once,
   * which prices a maker without a charge we apply — funded, then refused. */
  chargesDeliveredCarrier: boolean | undefined
  /** `ASSET_CARRIER_PRICING`. Keyed on the mode, not `carrierSats`: `cli card` builds its RFQ markets with no dust. */
  rfqCarrierPricedByDefault: boolean
}): AssetCardMarket[] =>
  assetCardMarkets(args.pricing, args.offerBounds).flatMap((market) => {
    const pricing = args.pricing.find(
      (candidate) => candidate.base === market.base && candidate.quote === market.quote,
    )!
    const hasBtc = market.base === null || market.quote === null
    const servesOffers = hasBtc && args.offerMarkets.some((pair) => samePair(pricing, pair))
    const rfq = args.rfqMarkets.find((candidate) => candidate.base === market.base && candidate.quote === market.quote)
    if (!servesOffers && !rfq) return []

    // One flag for both paths, so set it when either charges: a preview that
    // skips a charge we take is refused by the client's floor on every quote.
    const charges =
      (servesOffers && args.chargesDeliveredCarrier === true) ||
      (hasBtc && rfq !== undefined && carrierPriced(pricing.carrierMode, args.rfqCarrierPricedByDefault))
    const sellBase = unionBounds(servesOffers ? market.sellBase : undefined, rfq?.sellBase)
    const buyBase = unionBounds(servesOffers ? market.buyBase : undefined, rfq?.buyBase)
    const effective = {
      ...market,
      ...(charges ? { chargesDeliveredCarrier: true } : {}),
      sellBase,
      buyBase,
      sellBaseFeeFlat: sellBase && sellBase.max > 0n ? market.sellBaseFeeFlat : 0n,
      buyBaseFeeFlat: buyBase && buyBase.max > 0n ? market.buyBaseFeeFlat : 0n,
    }
    const openSell = sellBase !== undefined && sellBase.max > 0n
    const openBuy = buyBase !== undefined && buyBase.max > 0n
    const sellFeed = assetMarketFeedFor(pricing, 'sell_base')
    const buyFeed = assetMarketFeedFor(pricing, 'buy_base')
    const feedsDiffer = sellFeed.feedUrl !== buyFeed.feedUrl || sellFeed.pricePath !== buyFeed.pricePath
    if (!openSell || !openBuy || !feedsDiffer) {
      const feed = openSell && !openBuy ? sellFeed : openBuy && !openSell ? buyFeed : sellFeed
      return [{ ...effective, feedUrl: feed.feedUrl, pricePath: feed.pricePath }]
    }
    const sellBps = pricing.sellBaseFeeBps ?? pricing.feeBps
    const buyBps = pricing.buyBaseFeeBps ?? pricing.feeBps
    return [
      {
        ...effective,
        feeBps: sellBps,
        sellBaseFeeBps: sellBps,
        buyBaseFeeBps: sellBps,
        sellBaseFeeFlat: effective.sellBaseFeeFlat,
        buyBaseFeeFlat: 0n,
        feedUrl: sellFeed.feedUrl,
        pricePath: sellFeed.pricePath,
        sellBase,
        buyBase: { min: 0n, max: 0n },
      },
      {
        ...effective,
        feeBps: buyBps,
        sellBaseFeeBps: buyBps,
        buyBaseFeeBps: buyBps,
        sellBaseFeeFlat: 0n,
        buyBaseFeeFlat: effective.buyBaseFeeFlat,
        feedUrl: buyFeed.feedUrl,
        pricePath: buyFeed.pricePath,
        sellBase: { min: 0n, max: 0n },
        buyBase,
      },
    ]
  })
