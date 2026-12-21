/**
 * `POST /api/pricing/preview` — READ-ONLY. No write, no audit row, no
 * `replaceMarkets`. Every figure comes back from a production resolver, so a
 * preview can never disagree with a real quote through separate arithmetic.
 */
import type { Hono } from 'hono'
import { isCorridor, payoutSatsFor } from '@arkade-os/solver-core/core/corridorPolicy.js'
import {
  assetMarketFeedFor,
  assetMarketKey,
  pricesAssetMarketDirection,
  validateFeed,
  type AssetMarketConfig,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'
import {
  assetFeeBpsFor,
  assetFlatFeeFor,
  assetQuoteGivesBase,
  carrierLegs,
  resolveAssetQuote,
  type AssetPair,
  type AssetQuoteMarket,
} from '@arkade-os/solver-core/core/assetRfq.js'
import {
  carrierBreakEven,
  decomposeAssetQuote,
  decomposeCorridorQuote,
  offerAcceptanceCeiling,
  type BreakEven,
} from '@arkade-os/solver-core/core/pricingPreview.js'
import type { Price } from '@arkade-os/solver-core/core/priceFeed.js'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import type { AdminDeps } from '../server.js'
import type { AssetMarketRow } from '../db.js'
import type { FeedCache, FeedRead } from '../feedCache.js'
import { resolveDraftPolicy, type DraftRefusal } from '../draftPolicy.js'
import { marketFrom, marketFromUpdate, validateMarketUpdate, type MarketBody } from './markets.js'
import { carrierSatsFor, samePair } from '../../ops/assetRfqMarkets.js'

const MAX_SAMPLES = 6

/** `lo`, `hi`, and the powers of ten between them. Ascending, capped. */
const decades = (lo: bigint, hi: bigint): bigint[] => {
  const points = new Set([lo, hi])
  for (let decade = 10n; decade < hi && points.size < 32; decade *= 10n) if (decade > lo) points.add(decade)
  const sorted = [...points].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (sorted.length <= MAX_SAMPLES) return sorted
  const middle = sorted.slice(1, -1)
  const step = Math.ceil(middle.length / (MAX_SAMPLES - 2))
  return [sorted[0]!, ...middle.filter((_, index) => index % step === 0).slice(0, MAX_SAMPLES - 2), sorted.at(-1)!]
}

const FIELDS = new Set([
  'base',
  'quote',
  'baseDecimals',
  'quoteDecimals',
  'feedUrl',
  'feedPublic',
  'pricePath',
  'sellBaseFeedUrl',
  'sellBaseFeedPublic',
  'sellBasePricePath',
  'buyBaseFeedUrl',
  'buyBaseFeedPublic',
  'buyBasePricePath',
  'toleranceBps',
  'feeBps',
  'sellBaseFeeBps',
  'buyBaseFeeBps',
  'sellBaseFeeFlat',
  'buyBaseFeeFlat',
  'sellBase',
  'buyBase',
])

/** `price_path`'s own errors spell it with an underscore; every other message matches a wire field name. */
const ALIASES: Record<string, string> = { price_path: 'pricePath' }

/** The refusal's first word if it names a field, else the pair as a whole. */
const refusalFor = (error: unknown): DraftRefusal => {
  const reason = error instanceof Error ? error.message : String(error)
  const token = reason.split(/[\s.:]/)[0] ?? ''
  const first = ALIASES[token] ?? token
  return { key: FIELDS.has(first) ? first : 'market', reason }
}

const str = (value: bigint): string => value.toString()

/** Every override as a decimal string — the shape `PATCH /api/settings` itself requires, not a cast that hides a mismatch. */
const stringOverrides = (
  raw: unknown,
): { ok: true; draft: Record<string, string> } | { ok: false; invalid: DraftRefusal[] } => {
  if (raw === undefined) return { ok: true, draft: {} }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, invalid: [{ key: 'overrides', reason: 'overrides must be an object of string values' }] }
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  const invalid = entries
    .filter(([, value]) => typeof value !== 'string')
    .map(([key, value]) => ({ key, reason: `${key} must be a decimal string, got ${typeof value}` }))
  return invalid.length > 0 ? { ok: false, invalid } : { ok: true, draft: raw as Record<string, string> }
}

const amountFrom = (raw: unknown): { ok: true; amount: bigint | null } | { ok: false; invalid: DraftRefusal[] } => {
  if (raw === undefined) return { ok: true, amount: null }
  // 78 digits holds any uint256, so a longer string is refused before BigInt parses it.
  if (typeof raw !== 'string' || raw.length > 78 || !/^[0-9]+$/.test(raw) || BigInt(raw) === 0n) {
    return {
      ok: false,
      invalid: [{ key: 'amount', reason: 'amount must be a decimal string of atomic units, above zero' }],
    }
  }
  return { ok: true, amount: BigInt(raw) }
}

export const registerPricingRoutes = (app: Hono, deps: AdminDeps, feeds: FeedCache, draftFeeds = feeds): void => {
  app.post('/api/pricing/preview', async (c) => {
    let body: Record<string, unknown>
    try {
      body = ((await c.req.json()) ?? {}) as Record<string, unknown>
    } catch {
      return c.json({ error: 'bad_request', message: 'body must be JSON' }, 400)
    }
    const side = body.side === 'to' ? 'to' : 'from'
    return body.target === 'corridor'
      ? c.json(corridorPreview(deps, body, side))
      : c.json(await marketPreview(deps, { saved: feeds, draft: draftFeeds }, body, side))
  })
}

const corridorPreview = (deps: AdminDeps, body: Record<string, unknown>, side: 'from' | 'to') => {
  const corridor = String(body.corridor ?? '')
  if (!isCorridor(corridor)) {
    return {
      invalid: [{ key: 'corridor', reason: `${JSON.stringify(corridor)} is not one of the four BTC corridors` }],
      samples: [],
    }
  }
  const parsed = stringOverrides(body.overrides)
  if (!parsed.ok) return { invalid: parsed.invalid, samples: [] }
  const resolved = resolveDraftPolicy(deps.services.config, parsed.draft)
  if (!resolved.ok) return { invalid: resolved.invalid, samples: [] }

  const fee = resolved.config.corridorFees[corridor]
  const limits = resolved.config.corridorLimits[corridor]
  const at = (amountSats: number) => ({
    amountSats,
    ...decomposeCorridorQuote({ amountSats, amountSide: side, fee, limits }),
  })
  // Bounds are on the give leg; both ends of an exact-out ladder go through
  // `payoutSatsFor` rather than being shifted here, floored at 1 so a flat fee
  // past the minimum can't render as a negative sample amount.
  const lo = side === 'from' ? limits.minSats : Math.max(1, payoutSatsFor(limits.minSats, fee))
  const hi = side === 'from' ? limits.maxSats : payoutSatsFor(limits.maxSats, fee)
  if (hi < lo || hi <= 0) {
    return {
      invalid: [{ key: 'corridor', reason: `${corridor} admits no amount at this fee and these limits` }],
      samples: [],
      breakEven: { kind: 'none' } as BreakEven,
    }
  }
  const points = decades(BigInt(lo), BigInt(hi)).map(Number)
  return {
    invalid: [],
    enabled: resolved.config.corridorEnabled[corridor],
    fee,
    limits,
    samples: [...(lo > 1 ? [lo - 1] : []), ...points, hi + 1].map(at),
    // `Fee` carries no cost basis to recover here; the corridor's real one is a
    // separately-sampled network estimate, not this screen's subject.
    breakEven: { kind: 'none' } as BreakEven,
  }
}

const marketPreview = async (
  deps: AdminDeps,
  feeds: { saved: FeedCache; draft: FeedCache },
  body: Record<string, unknown>,
  side: 'from' | 'to',
) => {
  const parsed = stringOverrides(body.overrides)
  if (!parsed.ok) return { invalid: parsed.invalid, samples: [] }
  const resolved = resolveDraftPolicy(deps.services.config, parsed.draft)
  if (!resolved.ok) return { invalid: resolved.invalid, samples: [] }
  let market: AssetMarketConfig
  const draftBody = (body.market ?? {}) as MarketBody
  try {
    market = marketFrom(draftBody)
  } catch (error) {
    return { invalid: [refusalFor(error)], samples: [] }
  }
  const direction = body.direction === 'buy_base' ? 'buy_base' : 'sell_base'

  // Looked up before validating: grandfathering covers a row already saved
  // under the old rule, not a brand-new draft the write would still refuse.
  let lookup: AssetMarketRow | null = null
  try {
    lookup = await deps.services.adminStore.getMarket(assetMarketKey(market.base, market.quote))
  } catch {
    lookup = null
  }
  const saved = lookup !== null && lookup.base === market.base && lookup.quote === market.quote ? lookup : null
  try {
    market = marketFromUpdate(draftBody, market, saved)
  } catch (error) {
    return { invalid: [refusalFor(error)], samples: [] }
  }
  // Read before validating, so a live price shows while an unrelated field is still refused.
  const { read, feed } = await feedFor(feeds, saved, market, direction, body.readDraftFeed === true)

  try {
    validateMarketUpdate(market, saved)
  } catch (error) {
    return { invalid: [refusalFor(error)], samples: [], feed }
  }
  const named = amountFrom(body.amount)
  if (!named.ok) return { invalid: named.invalid, samples: [], feed }

  if (!read) return { invalid: [], samples: [], feed }
  return priceLadder(
    deps,
    market,
    read.price,
    read.readAt,
    direction,
    side,
    parsed.draft.ASSET_CARRIER_PRICING === undefined
      ? deps.services.policy.assetCarrierPricing
      : resolved.config.assetCarrierPricing,
    named.amount,
  )
}

const unresolved = (reason: string) => ({ read: null, feed: { state: 'unresolved' as const, reason } })

const resolvedFeed = (read: FeedRead) => ({
  state: 'resolved' as const,
  mantissa: str(read.price.mantissa),
  scale: read.price.scale,
  readAt: read.readAt,
})

/** A typed URL is fetched only on an explicit `readDraftFeed`: a debounced form would otherwise fetch every prefix. */
const feedFor = async (
  feeds: { saved: FeedCache; draft: FeedCache },
  saved: AssetMarketRow | null,
  market: AssetMarketConfig,
  direction: 'sell_base' | 'buy_base',
  readDraft: boolean,
) => {
  const target = assetMarketFeedFor(market, direction)
  if (target.feedUrl === '') {
    return unresolved(
      pricesAssetMarketDirection(market, direction)
        ? 'set a price feed for this direction'
        : 'this direction is closed',
    )
  }
  const previous = saved === null ? null : assetMarketFeedFor(saved, direction)
  const savedFeed = previous !== null && previous.feedUrl === target.feedUrl && previous.pricePath === target.pricePath
  if (!savedFeed && !readDraft) return unresolved('save this market, or read its feed, to price against it')
  if (!savedFeed) {
    const prefix = direction === 'sell_base' ? 'sellBase' : 'buyBase'
    const ownUrl = (direction === 'sell_base' ? market.sellBaseFeedUrl : market.buyBaseFeedUrl)?.trim() ?? ''
    const ownPath = (direction === 'sell_base' ? market.sellBasePricePath : market.buyBasePricePath)?.trim() ?? ''
    try {
      validateFeed(
        target.feedUrl,
        target.pricePath,
        ownUrl || ownPath
          ? {
              ...(ownUrl ? { feedLabel: `${prefix}FeedUrl` } : {}),
              pathLabel: `${prefix}PricePath`,
            }
          : undefined,
      )
    } catch (error) {
      return unresolved(messageOf(error))
    }
  }
  const read = await (savedFeed ? feeds.saved : feeds.draft).read(target.feedUrl, target.pricePath)
  if (!read) return unresolved(savedFeed ? 'the saved feed did not answer' : 'the feed did not answer')
  return { read, feed: resolvedFeed(read) }
}

const priceLadder = (
  deps: AdminDeps,
  market: AssetMarketConfig,
  feed: Price,
  readAt: number,
  direction: 'sell_base' | 'buy_base',
  side: 'from' | 'to',
  pricedByDefault: boolean,
  amount: bigint | null,
) => {
  const pair: AssetPair =
    direction === 'sell_base' ? { from: market.base, to: market.quote } : { from: market.quote, to: market.base }
  const bounds = (direction === 'sell_base' ? market.sellBase : market.buyBase) ?? { min: 0n, max: 0n }
  const priced: AssetQuoteMarket = { ...market, minPayout: bounds.min, maxPayout: bounds.max }
  const dustSats = deps.services.arkade.dustSats
  const carrierSats =
    pair.from === null || pair.to === null ? carrierSatsFor(market.carrierMode, { dustSats, pricedByDefault }) : 0n
  const { charged, returned } = carrierLegs(pair, carrierSats)
  const shared = { pair, market: priced, feed, carrierSats, dustSats }

  // Seeded on the PAYOUT leg (where the bounds live), then mapped to the
  // deposit leg via an exact-out quote, so the FROM amount is one
  // `resolveAssetQuote` returned rather than re-derived here. `+ returned`
  // matters: exact-out checks `amount - returnedCarrier` (assetRfq.ts:168), so
  // seeding at exactly `minPayout` would refuse on the asset->BTC direction.
  const fromAt = (payout: bigint) => resolveAssetQuote({ ...shared, amount: payout + returned, amountSide: 'to' })
  const loOutcome = fromAt(bounds.min)
  const hiOutcome = fromAt(bounds.max)

  const lo = side === 'to' ? bounds.min + returned : loOutcome.ok ? loOutcome.fromAmount : null
  const hi = side === 'to' ? bounds.max + returned : hiOutcome.ok ? hiOutcome.fromAmount : null
  const at = (amount: bigint) => ({
    amount: str(amount),
    ...toWire(decomposeAssetQuote({ ...shared, amount, amountSide: side })),
  })
  const points =
    lo === null || hi === null || lo > hi
      ? []
      : [...(lo > 1n ? [lo > 10n ? lo / 10n : 1n] : []), ...decades(lo, hi), hi * 10n].map(at)

  // Distinguishes a direction an operator closed from one that failed to
  // price — `offerCeiling` below goes silently null for the same two reasons.
  const samplesReason: string | null =
    points.length > 0
      ? null
      : bounds.max === 0n
        ? 'this direction is closed'
        : !loOutcome.ok
          ? loOutcome.reason
          : !hiOutcome.ok
            ? hiOutcome.reason
            : 'the bounds admit no amount at this feed'

  const givesBase = assetQuoteGivesBase(pair, priced)!
  const flat = assetFlatFeeFor(givesBase, priced)
  const feeBps = assetFeeBpsFor(givesBase, priced)
  return {
    invalid: [],
    direction,
    side,
    legs: {
      from: pair.from === null ? 'BTC' : pair.from,
      to: pair.to === null ? 'BTC' : pair.to,
      fromDecimals: pair.from === market.base ? market.baseDecimals : market.quoteDecimals,
      toDecimals: pair.to === market.base ? market.baseDecimals : market.quoteDecimals,
    },
    carrier: { sats: str(dustSats), charged: str(charged), returned: str(returned), priced: carrierSats > 0n },
    feed: resolvedFeed({ price: feed, readAt }),
    samples: amount === null ? points : [at(amount)],
    samplesReason,
    // The other path's question, and only where this deployment serves it —
    // found by searching the production gate rather than inverting it.
    offerCeiling: offerCeilingFor(deps, market, pair, direction, feed, side === 'from' ? hi : null),
    // Only where the solver delivers the asset and the carrier is unpriced;
    // anywhere else there is no cost to recover.
    breakEven: breakEvenJson(
      charged === 0n && pair.from === null && pair.to !== null
        ? carrierBreakEven({ carrierSats: dustSats, flatSats: flat, feeBps })
        : { kind: 'none' },
    ),
  }
}

const breakEvenJson = (value: BreakEven) =>
  value.kind === 'at' ? { kind: 'at', amountSats: str(value.amountSats) } : value

const offerCeilingFor = (
  deps: AdminDeps,
  market: AssetMarketConfig,
  pair: AssetPair,
  direction: 'sell_base' | 'buy_base',
  feed: Price,
  deposit: bigint | null,
): { deposit: string; wantAmount: string } | null => {
  if (deposit === null) return null
  const serves = deps.services.policy.offerMarkets.some((served) => samePair(market, served))
  if (!serves) return null
  // The offer path's carrier flag is separate from the RFQ one, and applies to the delivered leg only.
  const carrier = deps.services.policy.offerChargesDeliveredCarrier ? deps.services.arkade.dustSats : 0n
  const { charged, returned } = carrierLegs(pair, carrier)
  const wantAmount = offerAcceptanceCeiling({
    depositAmount: deposit,
    direction,
    market,
    feed,
    carrierCharged: charged,
    carrierReturned: returned,
  })
  return wantAmount === null ? null : { deposit: str(deposit), wantAmount: str(wantAmount) }
}

const toWire = (preview: ReturnType<typeof decomposeAssetQuote>) =>
  preview.ok
    ? {
        ok: true as const,
        fromAmount: str(preview.fromAmount),
        toAmount: str(preview.toAmount),
        midPayout: str(preview.midPayout),
        spreadFee: str(preview.spreadFee),
        flatFee: str(preview.flatFee),
        carrierCharged: str(preview.carrierCharged),
        carrierReturned: str(preview.carrierReturned),
        marginBps: preview.marginBps,
      }
    : { ok: false as const, reason: preview.reason }
