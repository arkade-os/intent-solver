/**
 * CRUD for the asset markets this solver trades.
 *
 * ## Why this is a resource and the settings page is not
 *
 * `routes/settings.ts` edits a fixed list of scalars whose keys are compiled in.
 * A market is a record an operator ADDS and DROPS: the set is not knowable at
 * build time, so there is no `editableKeys()` it could ever appear in, and
 * `PATCH {key, value}` has no spelling for "delete the third one". Hence a
 * collection, keyed by the canonical § 2 market key.
 *
 * ## Live for this process
 *
 * PUT/DELETE persist, then `replaceMarkets()` rebuilds the in-memory serve list
 * and swaps the running corridor set. Rails, mnemonic and relay URL still need
 * a restart; market CRUD does not. @see {@link MARKETS_LIVE_NOTICE}.
 *
 * ## Validated before it is stored, and again at startup
 *
 * Both, doing different jobs — see `core/assetMarketConfig.ts`. Here the
 * operator is standing in front of the console, so a refusal is a sentence they
 * can act on; at startup the same rules run against whatever is on disk, which
 * can have outlived them.
 *
 * The FEED PROBE only happens here. A write fetches the feed and resolves the
 * pointer before the row is persisted, because "the URL is well-formed" and "the
 * URL answers with a price at that pointer" are different claims and only the
 * second one is worth anything. Startup deliberately does not: making a solver's
 * boot depend on a third party's uptime would take four unrelated BTC corridors
 * down with a price API, and the runtime already fails closed there —
 * `AssetOfferService.withinTolerance` catches a fetch failure and refuses the
 * offer.
 */

import type { Hono } from 'hono'
import {
  ASSET_MARKET_DIRECTIONS,
  assetMarketFrom,
  assetMarketFeedFor,
  assetMarketJson,
  assetMarketKey,
  validateAssetMarket,
  withoutMarketFeedCredentials,
  withoutMarketFeedUrls,
  type AssetMarketBody,
  type AssetMarketConfig,
  type MarketFeedSource,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { createMarketPriceFeed, type FetchPrice } from '@arkade-os/solver-core/price/feed.js'
import { messageOf } from '@arkade-os/solver-core/util/poll.js'
import type { AssetMarketRow } from '../db.js'
import { marketCapability } from '../marketCapability.js'
import type { AdminDeps } from '../server.js'
import type { FeedCache } from '../feedCache.js'

/**
 * Why a stored market is not yet in force. One string, so the UI renders the
 * same sentence everywhere — the shape `routes/settings.ts`'s `RESTART_NOTICE`
 * established, and for the same reason.
 */
export const MARKETS_LIVE_NOTICE =
  'Live on this process: the next quote uses these values. A saved change to price, tolerance or ' +
  'bounds is also re-applied to maker offers this solver has already recorded as fillable but not ' +
  'yet filled — a tightened market refuses them rather than filling at the old terms. That is ' +
  'deliberate and no money moves, but the maker is not told why their offer went unfilled. ' +
  'RFQ swaps already quoted are unaffected: they keep the amounts stored on the swap row.'

export type MarketBody = AssetMarketBody

export const marketFrom = assetMarketFrom

const DIRECTIONAL_FEED_FIELDS = ['sellBaseFeedUrl', 'sellBasePricePath', 'buyBaseFeedUrl', 'buyBasePricePath'] as const

export const feedSourceOfBody = (body: unknown): MarketFeedSource => {
  const row = (typeof body === 'object' && body !== null ? body : {}) as AssetMarketBody
  return {
    feedUrl: typeof row.feedUrl === 'string' ? row.feedUrl : '',
    pricePath: '',
    sellBaseFeedUrl: typeof row.sellBaseFeedUrl === 'string' ? row.sellBaseFeedUrl : undefined,
    buyBaseFeedUrl: typeof row.buyBaseFeedUrl === 'string' ? row.buyBaseFeedUrl : undefined,
  }
}

/** Older consoles omit the directional fields; preserve them unless the request explicitly supplies the group. */
export const marketFromUpdate = (
  body: MarketBody,
  parsed: AssetMarketConfig,
  stored: AssetMarketConfig | null,
): AssetMarketConfig => {
  if (stored === null || stored.base !== parsed.base || stored.quote !== parsed.quote) return parsed
  if (DIRECTIONAL_FEED_FIELDS.some((key) => Object.hasOwn(body, key))) return parsed
  const preserved: AssetMarketBody = {}
  for (const key of DIRECTIONAL_FEED_FIELDS) {
    const value = stored[key]
    if (value !== undefined) preserved[key] = value
  }
  return Object.keys(preserved).length === 0 ? parsed : marketFrom({ ...body, ...preserved })
}

export const marketJson = (row: AssetMarketRow) => ({
  marketKey: row.marketKey,
  ...assetMarketJson(row),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Read each distinct effective feed once; a shared feed serves both directions. */
export const probeMarketFeeds = async (
  market: AssetMarketConfig,
  fetchPrice: FetchPrice,
  feeds?: FeedCache,
): Promise<void> => {
  if (!market.enabled) return
  const seen = new Set<string>()
  for (const direction of ASSET_MARKET_DIRECTIONS) {
    const bounds = direction === 'sell_base' ? market.sellBase : market.buyBase
    if (bounds !== null && bounds.max === 0n) continue
    const directionOpen = direction === 'sell_base' ? market.rfqSellBase : market.rfqBuyBase
    const openForRfq = market.servesRfq && directionOpen && bounds !== null && bounds.max > 0n
    if (!market.servesOffer && !openForRfq) continue
    const feed = assetMarketFeedFor(market, direction)
    const key = `${feed.feedUrl}\0${feed.pricePath}`
    if (seen.has(key)) continue
    seen.add(key)
    try {
      const price = await fetchPrice(feed.feedUrl, feed.pricePath)
      feeds?.prime(feed.feedUrl, feed.pricePath, price)
    } catch (error) {
      throw new Error(`${direction} feed could not be read: ${withoutMarketFeedCredentials(messageOf(error), market)}`)
    }
  }
}

export const registerMarketRoutes = (app: Hono, deps: AdminDeps, feeds?: FeedCache): void => {
  // Built once per registration, not per request: `createMarketPriceFeed` validates
  // its timeout eagerly, which is the whole point of that check.
  const fetchPrice: FetchPrice = deps.fetchPrice ?? createMarketPriceFeed()

  app.get('/api/markets', async (c) => {
    const rows = await deps.services.adminStore.listMarkets()
    return c.json({
      // A SECOND axis beside `enabled`: a market can be enabled and served by nothing. @see marketCapability.ts
      markets: rows.map((row) => ({ ...marketJson(row), ...marketCapability(row, deps.services) })),
      /**
       * Which of these the RUNNING process is actually trading against.
       */
      active: deps.services.assetMarkets.map((market) => assetMarketKey(market.base, market.quote)),
      // Deployment-wide today, read-only for that reason. Both false is the
      // shipped default, so it pays the carrier out of margin.
      carrier: {
        sats: String(deps.services.arkade.dustSats),
        rfqPriced: deps.services.policy.assetCarrierPricing,
        offerCharged: deps.services.policy.offerChargesDeliveredCarrier,
      },
      restartNotice: MARKETS_LIVE_NOTICE,
    })
  })

  /**
   * Add or edit one market. The key is DERIVED from the legs, so there is no id
   * in the path: submitting a pair that already exists is editing it, which is
   * the only thing it could mean.
   */
  app.put('/api/markets', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'bad_request', message: 'body must be JSON' }, 400)
    }

    const rawBody = (body ?? {}) as MarketBody
    const rawFeeds = feedSourceOfBody(rawBody)
    let market: AssetMarketConfig
    try {
      market = marketFrom(rawBody)
      // Structure BEFORE the network, so a nonsense spread costs no request and
      // is reported as itself rather than as a feed that would not answer.
      validateAssetMarket(market)
    } catch (error) {
      // A malformed body and a refused market are one status deliberately: from
      // where the operator sits both are "the console would not take this", and
      // the message names which field.
      return c.json({ error: 'rejected', message: withoutMarketFeedCredentials(messageOf(error), rawFeeds) }, 400)
    }

    const stored = await deps.services.adminStore.getMarket(assetMarketKey(market.base, market.quote))
    const updated = marketFromUpdate(rawBody, market, stored)
    if (updated !== market) {
      try {
        // The submitted market above was validated strictly; only an override
        // preserved from the config-seeded stored row can still be private.
        validateAssetMarket(updated, { allowPrivateFeedHost: stored !== null })
        market = updated
      } catch (error) {
        return c.json({ error: 'rejected', message: withoutMarketFeedCredentials(messageOf(error), updated) }, 400)
      }
    }

    // The probe. A market whose feed cannot be read is one that refuses every
    // offer at run time, so storing it would be storing a pair this solver
    // advertises and never fills — discovered days later, by its absence.
    try {
      // Seeds the cache with live reads, so the preview is usable right after a save.
      await probeMarketFeeds(market, fetchPrice, feeds)
    } catch (error) {
      return c.json(
        {
          error: 'feed_unreadable',
          message:
            `the feed did not answer with a price at that pointer, so this market would refuse every offer: ` +
            withoutMarketFeedCredentials(messageOf(error), market),
        },
        400,
      )
    }

    const row = await deps.services.adminStore.putMarket(market)
    // Audited like an operator action, in the same log: adding a market is a
    // pricing decision with money behind it, and "who widened the spread on
    // Tuesday" is a question the audit page has to be able to answer.
    await deps.services.adminStore.recordAction({
      action: 'market-put',
      target: row.marketKey,
      params: JSON.stringify(withoutMarketFeedUrls(marketJson(row))),
      outcome: 'ok',
      detail: null,
    })
    await deps.services.replaceMarkets()
    return c.json({ market: marketJson(row), restartRequired: false, restartNotice: MARKETS_LIVE_NOTICE })
  })

  app.delete('/api/markets/:key', async (c) => {
    const key = c.req.param('key')
    const removed = await deps.services.adminStore.deleteMarket(key)
    if (!removed) return c.json({ error: 'not_found', message: `no market is configured as ${key}` }, 404)
    await deps.services.adminStore.recordAction({
      action: 'market-delete',
      target: key,
      params: '{}',
      outcome: 'ok',
      detail: null,
    })
    await deps.services.replaceMarkets()
    return c.json({ deleted: key, restartRequired: false, restartNotice: MARKETS_LIVE_NOTICE })
  })
}
