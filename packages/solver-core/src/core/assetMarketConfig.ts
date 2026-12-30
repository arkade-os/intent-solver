/**
 * Which Arkade asset markets this deployment trades, and on what terms.
 *
 * `assetOffers.ts` already takes a `markets` list and a `pricing` list; nothing
 * ever produced them. An operator could not say "I will trade asset X against
 * BTC, off feed F, at this spread" anywhere — not in the environment, not in the
 * console — so the offer path had no served pair and no price to check against.
 * This is the record that says it, and the rules that decide whether it is one
 * this solver may act on.
 *
 * PURE. No database, no HTTP, no clock. `admin/db.ts` persists these rows and
 * `admin/routes/markets.ts` writes them; both call in here for the verdict, and
 * so does startup, so there is exactly one definition of a legal market.
 *
 * THE SAME DIALECT AS THE EVM TOKENS. `evmCorridorConfig.ts` already answered
 * "where does a price come from" for ERC20s — a feed URL plus an RFC 6901
 * pointer, the pointer derivable for known providers, and a token that cannot be
 * priced refused rather than served. Those helpers are imported rather than
 * re-implemented: a second spelling of "price_path is required" would let the
 * two halves of one deployment disagree about which feeds are usable.
 *
 * It diverges on one thing, and only one: an EVM token's terms live in the
 * ENVIRONMENT because a container's env is where a chain's addresses already
 * are, while these are CRUD in the console because an operator adds and drops
 * asset pairs as a trading decision rather than as a redeploy. They still take
 * effect only at startup — see `admin/routes/settings.ts` for why nothing in a
 * running solver re-reads its policy.
 */

import { BPS_DENOMINATOR } from './assetOfferPrice.js'
import { ASSET_ID_HEX, ASSET_ID_HEX_LENGTH, marketKeyForPair, STEM_SYMBOL } from './marketKey.js'
import { defaultPricePath, MAX_DECIMALS, validatePricePath } from './priceFeed.js'

/**
 * A payout bound for one direction, in the WANT leg's atomic units.
 *
 * `max: 0n` DISABLES that direction rather than meaning unbounded, which is the
 * reading `ops/assetOffers.ts` already gives it — so a market can be one-way
 * without being two rows.
 */
export interface AssetMarketBounds {
  min: bigint
  max: bigint
}

/** Whether an RFQ quote prices the carrier in. `inherit` follows the deployment's `ASSET_CARRIER_PRICING`. */
export type CarrierMode = 'inherit' | 'off' | 'priced'

/** The two directions a market row can price. Named as `assetRfq.ts` names them. */
export type AssetMarketDirection = 'sell_base' | 'buy_base'

export const ASSET_MARKET_DIRECTIONS: readonly AssetMarketDirection[] = ['sell_base', 'buy_base']

/**
 * Where a market gets its price from, including the optional per-direction
 * overrides. Shared fields remain the default and fallback so a pre-feature row
 * is unchanged.
 */
export interface MarketFeedSource {
  /** Shared feed URL, or empty when priced directions each have their own URL. */
  feedUrl: string
  feedPublic?: boolean
  /** RFC 6901 pointer into the shared feed response. Empty means derive it. */
  pricePath: string
  /** Optional feed for `sell_base` (the client gives base and receives quote). */
  sellBaseFeedUrl?: string
  sellBaseFeedPublic?: boolean
  /** Pointer for `sellBaseFeedUrl`; empty derives from that URL. */
  sellBasePricePath?: string
  /** Optional feed for `buy_base` (the client gives quote and receives base). */
  buyBaseFeedUrl?: string
  buyBaseFeedPublic?: boolean
  /** Pointer for `buyBaseFeedUrl`; empty derives from that URL. */
  buyBasePricePath?: string
}

export const MARKET_FEED_PUBLIC_FIELDS = [
  ['feedUrl', 'feedPublic'],
  ['sellBaseFeedUrl', 'sellBaseFeedPublic'],
  ['buyBaseFeedUrl', 'buyBaseFeedPublic'],
] as const

export const marketFeedIsPublic = (market: Partial<MarketFeedSource>, feedUrl: string): boolean =>
  MARKET_FEED_PUBLIC_FIELDS.some(([key, flag]) => {
    const url = market[key]
    return market[flag] === true && typeof url === 'string' && url.trim() === feedUrl
  })

export interface ResolvedMarketFeed {
  feedUrl: string
  pricePath: string
  /** True when `pricePath` came from a known provider shape rather than the form. */
  derivedPath: boolean
}

const resolvedFeed = (feedUrl: string, explicitPath: string): ResolvedMarketFeed => {
  const trimmedUrl = feedUrl.trim()
  const trimmedPath = explicitPath.trim()
  const derivedPath = trimmedPath === ''
  return {
    feedUrl: trimmedUrl,
    pricePath: derivedPath ? (defaultPricePath(trimmedUrl) ?? '') : trimmedPath,
    derivedPath,
  }
}

/** The shared feed, with its pointer already resolved when the URL names a known provider. */
export const sharedAssetFeed = (market: Pick<MarketFeedSource, 'feedUrl' | 'pricePath'>): ResolvedMarketFeed =>
  resolvedFeed(market.feedUrl, market.pricePath)

/**
 * The feed a market must read for one trade direction.
 *
 * An omitted direction feed inherits the shared URL and pointer. A directional
 * URL with no pointer derives from THAT URL rather than inheriting the shared
 * pointer, because the two URLs can have different response shapes. A
 * directional pointer alone reuses the shared URL.
 */
export const assetMarketFeedFor = (market: MarketFeedSource, direction: AssetMarketDirection): ResolvedMarketFeed => {
  const ownUrl = (direction === 'sell_base' ? market.sellBaseFeedUrl : market.buyBaseFeedUrl)?.trim() ?? ''
  const ownPath = (direction === 'sell_base' ? market.sellBasePricePath : market.buyBasePricePath)?.trim() ?? ''
  if (ownUrl === '' && ownPath === '') return sharedAssetFeed(market)
  return resolvedFeed(ownUrl || market.feedUrl, ownPath || (ownUrl ? '' : market.pricePath))
}

/**
 * One market, as an operator states it.
 *
 * `null` is the BTC leg throughout, matching how an offer packet omits the asset
 * field rather than naming a BTC id.
 *
 * `base` and `quote` are DIRECTIONAL even though a market is not, because the
 * feed quotes quote-per-base: which leg is which decides the comparison in
 * `offerWithinTolerance`, so it is stated rather than inferred from the order
 * two ids happened to be typed in.
 */
export interface AssetMarketConfig extends MarketFeedSource {
  base: string | null
  quote: string | null
  /** Each leg's own precision. A price is quoted in WHOLE units; amounts are atomic. */
  baseDecimals: number
  quoteDecimals: number
  /** Deviation from the feed this solver will accept. */
  toleranceBps: number
  /** The solver's margin, folded into the offer price against the maker. */
  feeBps: number
  /** Per-direction margin — an illiquid side can cost more to take on than to shed. Each defaults to `feeBps`. */
  sellBaseFeeBps?: number
  buyBaseFeeBps?: number
  /** Atomic units charged from the base input when the maker sells base. Defaults to zero. */
  sellBaseFeeFlat?: bigint
  /** Atomic units charged from the quote input when the maker buys base. Defaults to zero. */
  buyBaseFeeFlat?: bigint
  /** Payout bounds per direction, or null to inherit the deployment-wide pair. */
  sellBase: AssetMarketBounds | null
  buyBase: AssetMarketBounds | null
  /**
   * Whether this market is served at all.
   *
   * A pause that is not a delete, matching `EvmCorridorPolicy.enabled`: an
   * operator stopping a pair for an afternoon should not have to retype a
   * 68-character asset id to start it again.
   */
  enabled: boolean
  /** The env stem and the console label, required when RFQ is enabled. */
  symbol: string | null
  /** Declared for the offer-packet path (RESTART-GATED) and for RFQ (live, through `replaceMarkets()`). */
  servesOffer: boolean
  servesRfq: boolean
  /** Open, per direction. False is CLOSED — a value, not an absence. */
  rfqSellBase: boolean
  rfqBuyBase: boolean
  carrierMode: CarrierMode
}

/** Today's semantics, so an existing caller's literal keeps meaning what it meant. */
export const DEFAULT_SERVING = {
  symbol: null,
  servesOffer: false,
  servesRfq: true,
  rfqSellBase: true,
  rfqBuyBase: true,
  carrierMode: 'inherit',
} as const satisfies Pick<
  AssetMarketConfig,
  'symbol' | 'servesOffer' | 'servesRfq' | 'rfqSellBase' | 'rfqBuyBase' | 'carrierMode'
>

/**
 * The § 2 pair string for a market's two legs, arbitrarily oriented.
 *
 * `BTC` rather than an id for the sats leg, because that is the ticker
 * `marketKeyForPair` resolves through the § 2 asset registry.
 */
const pairStringFor = (base: string | null, quote: string | null): string =>
  `arkade:${base ?? 'BTC'}->arkade:${quote ?? 'BTC'}`

/**
 * A market's identity: the canonical § 2 market key, DERIVED from its legs.
 *
 * Derived rather than chosen, and order-free, and both properties are doing
 * work:
 *
 * - Order-free means one market cannot be stored twice with its legs swapped.
 *   `AssetOfferService.withinTolerance` picks its market with `pricing.find()`,
 *   so the FIRST match wins silently — two rows for one pair would make which
 *   feed and which spread applies a coin flip decided by row order. The same
 *   hazard `evmCorridorConfig.ts` names for a token's market: two feeds for one
 *   pair let the two directions disagree about the price, which is an arbitrage
 *   against the solver by whoever notices first.
 * - Derived means the key can never describe a pair other than the one the row's
 *   own columns hold, which a hand-chosen id could.
 *
 * It is also the string the open-RFQ subscription already derives, so the market
 * an operator configures and the market key they see on the wire are one value
 * rather than two that have to be reconciled.
 */
export const assetMarketKey = (base: string | null, quote: string | null): string =>
  marketKeyForPair(pairStringFor(base, quote))

const legName = (leg: string | null): string => leg ?? 'BTC'

const checkLeg = (label: string, leg: string | null): void => {
  if (leg === null) return
  if (!ASSET_ID_HEX.test(leg)) {
    throw new Error(
      `${label} must be null for the BTC leg or a lowercase ${ASSET_ID_HEX_LENGTH}-character Arkade asset id, ` +
        `got ${JSON.stringify(leg)}`,
    )
  }
}

const checkDecimals = (label: string, value: number): void => {
  if (!Number.isInteger(value) || value < 0 || value > MAX_DECIMALS) {
    throw new Error(`${label} must be an integer in 0..${MAX_DECIMALS}, got ${JSON.stringify(value)}`)
  }
}

/**
 * Both bps knobs, against the EXCLUSIVE ceiling `offerWithinTolerance` itself
 * uses.
 *
 * The ceiling is the whole reason this check exists, and it is not tidiness. At
 * `BPS_DENOMINATOR` the `buy_base` comparison is made against
 * `feed * (BPS - tolerance)`: the factor reaches zero, `right` goes with it, and
 * `left >= right` is trivially true — the solver accepts ANY buy_base offer at
 * ANY price. That was shipped once. Storing such a market would be storing the
 * gate switched off, so it is refused where the operator can still see why,
 * rather than left for the runtime to refuse silently on every offer.
 *
 * The bound is IMPORTED, never restated, so this cannot become weaker than the
 * guard it stands in front of.
 */
const checkBps = (label: string, value: number): void => {
  if (!Number.isInteger(value) || value < 0 || value >= BPS_DENOMINATOR) {
    throw new Error(
      `${label} must be an integer in 0..${BPS_DENOMINATOR - 1}; ${BPS_DENOMINATOR} is a 100% band, which is the ` +
        `price gate switched off rather than a configuration. Got ${JSON.stringify(value)}`,
    )
  }
}

const checkBounds = (label: string, bounds: AssetMarketBounds | null): void => {
  if (bounds === null) return
  if (bounds.min < 0n || bounds.max < 0n) {
    throw new Error(`${label} bounds must not be negative, got ${bounds.min}..${bounds.max}`)
  }
  // `min > max` admits no amount at all, which is indistinguishable at run time
  // from a market nobody is offering into. `max: 0n` is the SUPPORTED way to
  // close a direction and stays legal.
  if (bounds.min > bounds.max) {
    throw new Error(`${label} minimum ${bounds.min} may not exceed its maximum ${bounds.max}`)
  }
}

const checkFlatFee = (label: string, value: bigint): void => {
  if (value < 0n) throw new Error(`${label} must be a non-negative integer of atomic units, got ${value}`)
}

// 12-char stem: issuance prefix plus gidx. First-11-hex alone collides two
// assets from the same tx with different group indexes.
export const rfqSymbolFor = (assetId: string): string =>
  `A${assetId.slice(0, 7).toUpperCase()}${assetId.slice(64).toUpperCase()}`

const checkServing = (market: AssetMarketConfig): void => {
  if (market.symbol !== null && !STEM_SYMBOL.test(market.symbol)) {
    throw new Error(
      `symbol must be 1-12 uppercase alphanumerics starting with a letter, got ${JSON.stringify(market.symbol)}`,
    )
  }
  if (!market.servesRfq) return
  if (market.symbol === null) throw new Error('symbol is required on a market declared for RFQ: it names its corridors')
  if (!market.rfqSellBase && !market.rfqBuyBase) {
    throw new Error('a market declared for RFQ must leave at least one direction open')
  }
}

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/** LITERALS ONLY here; `price/guardedFetch.ts` applies it to every resolved address and redirect hop. */
export const isPrivateFeedHost = (hostname: string): boolean => {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host === '' || host === '::' || host === '::1') return true
  // A parsed hostname never contains a raw colon; only a bracket-stripped IPv6 literal does.
  if (host.includes(':')) {
    if (/^fe[89a-f][0-9a-f]:/.test(host)) return true // fe80::/9: link-local and site-local are adjacent /10s
    if (host.startsWith('fc') || host.startsWith('fd')) return true // fc00::/7
    const v6Mapped = /^::ffff:(.+)$/.exec(host)
    if (!v6Mapped) return false
    // WHATWG serializes a mapped IPv4 as two hex groups, not a dotted quad.
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6Mapped[1]!)
    if (!hex) return isPrivateFeedHost(v6Mapped[1]!)
    const [hi, lo] = [Number.parseInt(hex[1]!, 16), Number.parseInt(hex[2]!, 16)]
    return isPrivateFeedHost([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.'))
  }
  const v4 = V4.exec(host)
  if (!v4) return false
  const [a, b] = [Number(v4[1]), Number(v4[2])]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 100 && b >= 64 && b <= 127) return true // RFC 6598 CGNAT; 100.0.0.0/8 at large is not reserved
  return a === 192 && b === 168
}

// Wider than the sentry SECRET_KEY on purpose: price APIs name their key access_key, api-key or plain key.
const FEED_SECRET = /key|token|secret|auth|pass|sign|credential|session|app_?id/i
// Public feed selectors common across providers; any other query parameter is
// treated as potentially credential-bearing until an operator proves otherwise.
const PUBLIC_FEED_PARAM =
  /^(?:ids?|symbols?|vs_?currenc(?:y|ies)|currenc(?:y|ies)|pairs?|markets?|base|quote|assets?|from|to|interval|limit|vs)$/i

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const looksLikeCredentialValue = (value: string): boolean => {
  const trimmed = value.trim()
  if (trimmed.length >= 12 && FEED_SECRET.test(trimmed)) return true
  if (trimmed.length < 16) return false
  // Long mixed alphanumeric segments are the usual shape of an API key in a path.
  return /[A-Za-z]/.test(trimmed) && /\d/.test(trimmed) && /^[A-Za-z0-9._~-]+$/.test(trimmed)
}

const hiddenQueryParam = (name: string, value: string, declaredPublic = false): boolean => {
  const decoded = safeDecode(name)
  const numericPrice = /^(?:price|buy|sell|bid|ask)$/i.test(decoded) && /^\d+(?:\.\d+)?$/.test(safeDecode(value))
  return FEED_SECRET.test(decoded) || (!declaredPublic && !PUBLIC_FEED_PARAM.test(decoded) && !numericPrice)
}

const rawQueryPairs = (feedUrl: string): Array<[string, string]> => {
  const hash = feedUrl.indexOf('#')
  const beforeHash = hash === -1 ? feedUrl : feedUrl.slice(0, hash)
  const question = beforeHash.indexOf('?')
  if (question === -1) return []
  return beforeHash
    .slice(question + 1)
    .split('&')
    .filter((pair) => pair !== '')
    .map((pair) => {
      const equals = pair.indexOf('=')
      return equals === -1 ? [pair, ''] : [pair.slice(0, equals), pair.slice(equals + 1)]
    })
}

const credentialPathIndex = (url: URL): number =>
  url.pathname
    .split('/')
    .filter(Boolean)
    .findIndex((segment) => looksLikeCredentialValue(safeDecode(segment)))

export const feedPathHint = (feedUrl: string): string => {
  const url = URL.parse(feedUrl)
  if (!url) return ''
  const index = credentialPathIndex(url)
  if (index < 0) return ''
  // Let URL resolve dot segments again, with each configured segment numbered in place.
  const raw = /^https?:\/+[^/?#]+(\/[^?#]*)/i.exec(feedUrl.trim().replaceAll('\\', '/'))?.[1]
  if (!raw) return ''
  let count = 0
  url.pathname = raw.replace(/[^/]+/g, (part) => {
    count++
    const decoded = safeDecode(part)
    return decoded === '.' || decoded === '..' ? decoded : String(count)
  })
  const position = url.pathname.split('/').filter(Boolean)[index]
  if (!position) return ''
  return `. URL path segment ${position} resembles a credential. Use a public URL without that segment. Declaring the feed public only permits custom query names.`
}

/** A public declaration permits custom query names for this URL. */
export const feedCredential = (feedUrl: string, declaredPublic = false): boolean => {
  const url = URL.parse(feedUrl)
  if (url === null) {
    return (
      declaredPublic ||
      feedUrl.includes('@') ||
      rawQueryPairs(feedUrl).some(([name, value]) => hiddenQueryParam(name, value))
    )
  }
  if (feedUrl.includes('#') || (declaredPublic && !/^https?:\/\//i.test(feedUrl))) return true
  return (
    url.username !== '' ||
    url.password !== '' ||
    [...url.searchParams].some(([name, value]) => hiddenQueryParam(name, value, declaredPublic)) ||
    credentialPathIndex(url) >= 0
  )
}

export const validatePublicFeed = (feedUrl: string | undefined, field: string): void => {
  if (!feedUrl || feedCredential(feedUrl, true)) {
    throw new Error(
      `${field} requires an HTTP(S) feed URL without credentials or a fragment${feedUrl ? feedPathHint(feedUrl) : ''}`,
    )
  }
}

const credentialValues = (feedUrl: string): string[] => {
  const values: string[] = []
  const add = (value: string): void => {
    // A one-character "secret" is noise to redact and would corrupt every
    // occurrence of that digit or letter in the diagnostic.
    if (value.length < 4) return
    values.push(value, safeDecode(value))
  }
  for (const [name, value] of rawQueryPairs(feedUrl)) {
    if (hiddenQueryParam(name, value)) add(value)
  }
  const url = URL.parse(feedUrl)
  if (url !== null) {
    for (const [name, value] of url.searchParams) if (hiddenQueryParam(name, value)) add(value)
    for (const segment of url.pathname.split('/')) {
      const decoded = safeDecode(segment)
      if (looksLikeCredentialValue(decoded)) add(decoded)
    }
    if (url.username !== '') add(url.username)
    if (url.password !== '') add(url.password)
  }
  return [...new Set(values)]
}

/** A message that may quote feed URLs, with every credential-bearing URL taken out longest-first. */
export const withoutFeedCredentials = (message: string, feedUrls: readonly (string | undefined)[]): string => {
  const replacements = new Map<string, string>()
  for (const raw of feedUrls) {
    if (raw === undefined) continue
    const trimmed = raw.trim()
    if (trimmed === '' || !feedCredential(trimmed)) continue
    // Errors quote a feed trimmed, raw, and through JSON.stringify, which escapes quotes or backslashes.
    for (const form of [raw, trimmed].flatMap((url) => [url, JSON.stringify(url).slice(1, -1)])) {
      if (form !== '') replacements.set(form, '<feed URL>')
    }
    for (const value of credentialValues(trimmed)) {
      for (const form of [value, JSON.stringify(value).slice(1, -1)]) {
        if (form !== '') replacements.set(form, '<redacted>')
      }
    }
  }
  return [...replacements.entries()]
    .sort(([left], [right]) => right.length - left.length)
    .reduce((text, [form, replacement]) => text.split(form).join(replacement), message)
}

/** A message that may quote `feedUrl`, with the URL taken out when it carries a credential. */
export const withoutFeedCredential = (message: string, feedUrl: string): string =>
  withoutFeedCredentials(message, [feedUrl])

/** Remove credentials from every feed URL a market row carries. */
export const withoutMarketFeedCredentials = (message: string, market: MarketFeedSource): string =>
  withoutFeedCredentials(message, [market.feedUrl, market.sellBaseFeedUrl, market.buyBaseFeedUrl])

/** Drop feed URL columns from a market payload before it enters durable audit history. */
export const withoutMarketFeedUrls = <T extends MarketFeedSource>(
  market: T,
): Omit<T, 'feedUrl' | 'sellBaseFeedUrl' | 'buyBaseFeedUrl'> => {
  const { feedUrl: _feedUrl, sellBaseFeedUrl: _sellBaseFeedUrl, buyBaseFeedUrl: _buyBaseFeedUrl, ...audited } = market
  return audited
}

export interface AssetMarketValidation {
  /** Startup only: refusing a row admitted under the old rule would down the whole solver, not just it. */
  allowPrivateFeedHost?: boolean
  /** Previously admitted feeds for the same oriented market. */
  storedMarket?: MarketFeedSource
}

type FeedValidation = Pick<AssetMarketValidation, 'allowPrivateFeedHost'> & {
  storedFeed?: ResolvedMarketFeed
  /** Names the URL field in a validation error; defaults to the shared `feedUrl`. */
  feedLabel?: string
  /** Names the pointer field in a validation error; defaults to the shared `pricePath`. */
  pathLabel?: string
}

export const pricesAssetMarketDirection = (market: AssetMarketConfig, direction: AssetMarketDirection): boolean => {
  const bounds = direction === 'sell_base' ? market.sellBase : market.buyBase
  const rfqOpen = direction === 'sell_base' ? market.rfqSellBase : market.rfqBuyBase
  return (
    bounds?.max !== 0n && (market.servesOffer || (market.servesRfq && rfqOpen && bounds !== null && bounds.max > 0n))
  )
}

/**
 * Refuse a market this solver must not act on, naming the reason. Throws;
 * returns nothing.
 *
 * Called from THREE places, deliberately:
 *
 * - before a write, so a refused market is never persisted. `routes/settings.ts`
 *   states the rule for overrides and it is the same one here: a stored market
 *   that is silently ignored on load is the worst of both, because the console
 *   shows it as configured while the solver prices on something else.
 * - at startup, because a row can outlive the rules that admitted it — a
 *   hand-edited database, or a bound this file tightened in a later release.
 * - in {@link assetMarketPolicy}, which is what startup actually calls.
 *
 * NO NETWORK. Whether the feed answers is a separate question with a separate
 * answer at each of those moments; see {@link assetMarketPolicy}.
 */
export const validateAssetMarket = (market: AssetMarketConfig, options: AssetMarketValidation = {}): void => {
  checkLeg('base', market.base)
  checkLeg('quote', market.quote)
  if (market.base === market.quote) {
    throw new Error(`a market names ${legName(market.base)} on both legs; the two legs must differ`)
  }
  checkDecimals('baseDecimals', market.baseDecimals)
  checkDecimals('quoteDecimals', market.quoteDecimals)
  checkBps('toleranceBps', market.toleranceBps)
  checkBps('feeBps', market.feeBps)
  if (market.sellBaseFeeBps !== undefined) checkBps('sellBaseFeeBps', market.sellBaseFeeBps)
  if (market.buyBaseFeeBps !== undefined) checkBps('buyBaseFeeBps', market.buyBaseFeeBps)
  checkFlatFee('sellBaseFeeFlat', market.sellBaseFeeFlat ?? 0n)
  checkFlatFee('buyBaseFeeFlat', market.buyBaseFeeFlat ?? 0n)
  checkBounds('sellBase', market.sellBase)
  checkBounds('buyBase', market.buyBase)
  checkServing(market)
  if (market.feedUrl.trim() || !(market.sellBaseFeedUrl?.trim() || market.buyBaseFeedUrl?.trim())) {
    validateFeed(market.feedUrl, market.pricePath, {
      allowPrivateFeedHost: options.allowPrivateFeedHost,
      storedFeed: options.storedMarket && sharedAssetFeed(options.storedMarket),
    })
  }
  validateDirectionalFeed(market, 'sell_base', options)
  validateDirectionalFeed(market, 'buy_base', options)
  for (const [url, flag] of MARKET_FEED_PUBLIC_FIELDS) {
    if (market[flag] === true) validatePublicFeed(market[url], flag)
  }

  // Last, because it is the only rule that is about the PAIR rather than a
  // field, and because `marketKeyForPair` throws with its own vocabulary — a
  // reader who got here has already been told about anything simpler.
  assetMarketKey(market.base, market.quote)
}

/** The feed half of {@link validateAssetMarket}, alone: the preview reads a draft's feed before the rest is valid. */
export const validateFeed = (rawFeedUrl: string, pricePath: string, options: FeedValidation = {}): void => {
  const feedLabel = options.feedLabel ?? 'feedUrl'
  const pathLabel = options.pathLabel ?? 'pricePath'
  const feedUrl = rawFeedUrl.trim()
  const safe = (message: string): string => withoutFeedCredential(message, rawFeedUrl)
  if (!feedUrl) throw new Error(`${feedLabel} is required: a configured market without one cannot be priced`)
  let parsed: URL
  try {
    parsed = new URL(feedUrl)
  } catch {
    throw new Error(`${feedLabel} must be an absolute URL, got <feed URL>`)
  }
  // `createPriceFeed` calls `fetch`, which speaks these two and nothing else. A
  // `file:` feed would also read the solver's own disk through an admin port
  // that has no authentication of its own.
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${feedLabel} must be http or https, got ${JSON.stringify(parsed.protocol)}`)
  }

  if (isPrivateFeedHost(parsed.hostname) && !options.allowPrivateFeedHost) {
    if (options.storedFeed?.feedUrl !== feedUrl) {
      throw new Error(
        safe(
          `${feedLabel} ${JSON.stringify(feedUrl)} names a private, loopback or link-local host; the admin port has no ` +
            'authentication of its own and fetches this URL before the market is stored',
        ),
      )
    }
    if (options.storedFeed.pricePath !== resolvedFeed(feedUrl, pricePath).pricePath) {
      throw new Error(`${pathLabel} must match the saved price path for a private feed`)
    }
  }

  // Shape first, so a pointer missing its leading slash is named as such rather
  // than reported as an underivable feed.
  validatePricePath(pricePath, options.pathLabel ?? 'price_path')
  if (pricePath === '' && defaultPricePath(feedUrl) === null) {
    throw new Error(safe(`${pathLabel} is required: it cannot be derived from ${JSON.stringify(feedUrl)}`))
  }
}

/** A direction inheriting a private shared feed must also match its saved effective feed. */
const validateDirectionalFeed = (
  market: AssetMarketConfig,
  direction: AssetMarketDirection,
  options: AssetMarketValidation,
): void => {
  const effective = assetMarketFeedFor(market, direction)
  if (effective.feedUrl === '' && !pricesAssetMarketDirection(market, direction)) return
  const prefix = direction === 'sell_base' ? 'sellBase' : 'buyBase'
  validateFeed(effective.feedUrl, effective.pricePath, {
    allowPrivateFeedHost: options.allowPrivateFeedHost,
    storedFeed: options.storedMarket && assetMarketFeedFor(options.storedMarket, direction),
    feedLabel: `${prefix}FeedUrl`,
    pathLabel: `${prefix}PricePath`,
  })
}

/**
 * A market as JSON: the console API's body and the config document's `markets` entry. `null` is the BTC leg.
 * Bounds and flat fees travel as DECIMAL STRINGS: `JSON.parse` has already rounded anything past 2^53.
 */
export interface AssetMarketBody {
  base?: unknown
  quote?: unknown
  baseDecimals?: unknown
  quoteDecimals?: unknown
  feedUrl?: unknown
  feedPublic?: unknown
  pricePath?: unknown
  sellBaseFeedUrl?: unknown
  sellBaseFeedPublic?: unknown
  sellBasePricePath?: unknown
  buyBaseFeedUrl?: unknown
  buyBaseFeedPublic?: unknown
  buyBasePricePath?: unknown
  toleranceBps?: unknown
  feeBps?: unknown
  sellBaseFeeFlat?: unknown
  buyBaseFeeFlat?: unknown
  sellBaseFeeBps?: unknown
  buyBaseFeeBps?: unknown
  sellBase?: unknown
  buyBase?: unknown
  enabled?: unknown
  symbol?: unknown
  servesOffer?: unknown
  servesRfq?: unknown
  rfqSellBase?: unknown
  rfqBuyBase?: unknown
  carrierMode?: unknown
}

const leg = (label: string, value: unknown): string | null => {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new Error(`${label} must be an asset id string or null for BTC`)
  const trimmed = value.trim()
  // "BTC" is what an operator types; null is the sats leg's identity everywhere else, so one pair cannot be stored twice.
  if (trimmed === '' || trimmed.toUpperCase() === 'BTC') return null
  return trimmed
}

const int = (label: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${label} must be an integer`)
  return value
}

const optionalInt = (label: string, value: unknown): number | undefined =>
  value === undefined || value === null ? undefined : int(label, value)

const optionalText = (label: string, value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

// ABSENT takes the default; anything else must be a real boolean. Coerced, the string "true" —
// the truthiest spelling a client has — reads as false and silently CLOSES a direction.
const bool = (label: string, value: unknown, fallback: boolean): boolean => {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new Error(`${label} must be true or false`)
  return value
}

const optionalBool = (label: string, value: unknown): boolean | undefined =>
  value === undefined ? undefined : bool(label, value, false)

const atomic = (label: string, value: unknown): bigint => {
  if (value === undefined || value === null) return 0n
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw new Error(`${label} must be a decimal string of atomic units`)
  }
  return BigInt(value)
}

const bounds = (label: string, value: unknown): AssetMarketBounds | null => {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object') throw new Error(`${label} must be an object with min and max, or null`)
  const { min, max } = value as { min?: unknown; max?: unknown }
  // BOTH OR NEITHER: a lone maximum leaves the floor at zero, which fills dust; a lone minimum leaves the ceiling open.
  if (typeof min !== 'string' || typeof max !== 'string') {
    throw new Error(`${label}.min and ${label}.max must both be decimal strings of atomic units`)
  }
  if (!/^[0-9]+$/.test(min) || !/^[0-9]+$/.test(max)) {
    throw new Error(`${label}.min and ${label}.max must be decimal integers of atomic units`)
  }
  return { min: BigInt(min), max: BigInt(max) }
}

const CARRIER_MODES: readonly CarrierMode[] = ['inherit', 'off', 'priced']

const carrierMode = (value: unknown): CarrierMode => {
  if (value === undefined || value === null) return 'inherit'
  if (!CARRIER_MODES.includes(value as CarrierMode)) {
    throw new Error(`carrierMode must be one of ${CARRIER_MODES.join(', ')}`)
  }
  return value as CarrierMode
}

/** The body as a market, or an Error naming the field that was wrong. Structure only: see {@link validateAssetMarket}. */
export const assetMarketFrom = (body: AssetMarketBody): AssetMarketConfig => ({
  ...DEFAULT_SERVING,
  symbol: body.symbol === undefined || body.symbol === null ? null : String(body.symbol).trim().toUpperCase() || null,
  servesOffer: bool('servesOffer', body.servesOffer, false),
  // Enabled unless explicitly switched off, matching `enabled` below: configuring a market IS the opt-in.
  servesRfq: bool('servesRfq', body.servesRfq, true),
  rfqSellBase: bool('rfqSellBase', body.rfqSellBase, true),
  rfqBuyBase: bool('rfqBuyBase', body.rfqBuyBase, true),
  carrierMode: carrierMode(body.carrierMode),
  base: leg('base', body.base),
  quote: leg('quote', body.quote),
  baseDecimals: int('baseDecimals', body.baseDecimals),
  quoteDecimals: int('quoteDecimals', body.quoteDecimals),
  feedUrl: typeof body.feedUrl === 'string' ? body.feedUrl.trim() : '',
  feedPublic: optionalBool('feedPublic', body.feedPublic),
  // Absent means "derive it from the feed URL"; it must not become the string "undefined" and reach a feed.
  pricePath: body.pricePath === undefined || body.pricePath === null ? '' : String(body.pricePath).trim(),
  sellBaseFeedUrl: optionalText('sellBaseFeedUrl', body.sellBaseFeedUrl),
  sellBaseFeedPublic: optionalBool('sellBaseFeedPublic', body.sellBaseFeedPublic),
  sellBasePricePath: optionalText('sellBasePricePath', body.sellBasePricePath),
  buyBaseFeedUrl: optionalText('buyBaseFeedUrl', body.buyBaseFeedUrl),
  buyBaseFeedPublic: optionalBool('buyBaseFeedPublic', body.buyBaseFeedPublic),
  buyBasePricePath: optionalText('buyBasePricePath', body.buyBasePricePath),
  toleranceBps: int('toleranceBps', body.toleranceBps),
  feeBps: int('feeBps', body.feeBps),
  sellBaseFeeFlat: atomic('sellBaseFeeFlat', body.sellBaseFeeFlat),
  buyBaseFeeFlat: atomic('buyBaseFeeFlat', body.buyBaseFeeFlat),
  sellBaseFeeBps: optionalInt('sellBaseFeeBps', body.sellBaseFeeBps),
  buyBaseFeeBps: optionalInt('buyBaseFeeBps', body.buyBaseFeeBps),
  sellBase: bounds('sellBase', body.sellBase),
  buyBase: bounds('buyBase', body.buyBase),
  enabled: body.enabled === undefined ? true : body.enabled === true,
})

/** The inverse of {@link assetMarketFrom}. */
export const assetMarketJson = (market: AssetMarketConfig) => ({
  base: market.base,
  quote: market.quote,
  baseDecimals: market.baseDecimals,
  quoteDecimals: market.quoteDecimals,
  feedUrl: market.feedUrl,
  ...(market.feedPublic === true ? { feedPublic: true } : {}),
  pricePath: market.pricePath,
  ...(market.sellBaseFeedUrl === undefined ? {} : { sellBaseFeedUrl: market.sellBaseFeedUrl }),
  ...(market.sellBaseFeedPublic === true ? { sellBaseFeedPublic: true } : {}),
  ...(market.sellBasePricePath === undefined ? {} : { sellBasePricePath: market.sellBasePricePath }),
  ...(market.buyBaseFeedUrl === undefined ? {} : { buyBaseFeedUrl: market.buyBaseFeedUrl }),
  ...(market.buyBaseFeedPublic === true ? { buyBaseFeedPublic: true } : {}),
  ...(market.buyBasePricePath === undefined ? {} : { buyBasePricePath: market.buyBasePricePath }),
  toleranceBps: market.toleranceBps,
  feeBps: market.feeBps,
  sellBaseFeeFlat: String(market.sellBaseFeeFlat ?? 0n),
  buyBaseFeeFlat: String(market.buyBaseFeeFlat ?? 0n),
  sellBaseFeeBps: market.sellBaseFeeBps ?? null,
  buyBaseFeeBps: market.buyBaseFeeBps ?? null,
  sellBase: market.sellBase === null ? null : { min: String(market.sellBase.min), max: String(market.sellBase.max) },
  buyBase: market.buyBase === null ? null : { min: String(market.buyBase.min), max: String(market.buyBase.max) },
  enabled: market.enabled,
  symbol: market.symbol,
  servesOffer: market.servesOffer,
  servesRfq: market.servesRfq,
  rfqSellBase: market.rfqSellBase,
  rfqBuyBase: market.rfqBuyBase,
  carrierMode: market.carrierMode,
})

/** The unordered pair `ops/assetOffers.ts` matches an offer's legs against. `null` is BTC. */
export interface AssetMarketPair {
  readonly a: string | null
  readonly b: string | null
}

/** One market's pricing, in the shape `AssetOfferService` consumes. */
export interface AssetMarketPricingView extends MarketFeedSource {
  readonly base: string | null
  readonly quote: string | null
  readonly baseDecimals: number
  readonly quoteDecimals: number
  readonly toleranceBps: number
  readonly feeBps: number
  /** Resolved by `assetMarketPolicy`; consumers still fall back to `feeBps`. */
  readonly sellBaseFeeBps?: number
  readonly buyBaseFeeBps?: number
  readonly sellBaseFeeFlat: bigint
  readonly buyBaseFeeFlat: bigint
  readonly sellBase?: AssetMarketBounds
  readonly buyBase?: AssetMarketBounds
  readonly symbol: string | null
  readonly servesOffer: boolean
  readonly servesRfq: boolean
  readonly rfqSellBase: boolean
  readonly rfqBuyBase: boolean
  readonly carrierMode: CarrierMode
  /** Card-only policy flag: a served offer or RFQ path charges the delivered carrier. */
  readonly chargesDeliveredCarrier?: boolean
}

/**
 * The two lists the offer path needs, from the stored rows. Together, always.
 *
 * `AssetOfferService` reads them separately:
 *
 * - `markets` empty means no offer matches a served pair, so everything is
 *   refused.
 * - `pricing` supplies that pair's feed, bounds, and fees. When configured but
 *   empty, the price gate refuses rather than treating it as an opt-out.
 *
 * Deriving both from one enabled-row filter keeps admission and economics in
 * sync. Disabled rows leave both lists.
 */
export const assetMarketPolicy = (
  markets: readonly AssetMarketConfig[],
): { pairs: readonly AssetMarketPair[]; pricing: readonly AssetMarketPricingView[] } => {
  // Validated BEFORE the enabled filter, so a disabled row that has gone bad is
  // still reported. A market an operator paused is one they intend to resume,
  // and discovering on that morning that it never loaded is discovering it at
  // the worst moment.
  for (const market of markets) validateAssetMarket(market, { allowPrivateFeedHost: true })

  const seen = new Set<string>()
  const symbols = new Set<string>()
  for (const market of markets) {
    const key = assetMarketKey(market.base, market.quote)
    // The store's primary key already forbids this. Re-checked because startup
    // reads whatever is on disk, and `pricing.find()` resolving a duplicate by
    // row order is the silent misprice this file exists to prevent — a
    // hand-edited database must not be able to reach it.
    if (seen.has(key)) throw new Error(`two markets share the key ${key}; a pair may be configured only once`)
    seen.add(key)
    if (market.symbol === null) continue
    // Per-market validation cannot see a sibling; a repeated symbol collides the env stems AND the registry's keys.
    if (symbols.has(market.symbol)) {
      throw new Error(`two markets share the symbol ${market.symbol}; a symbol names one market`)
    }
    symbols.add(market.symbol)
  }

  const served = markets.filter((market) => market.enabled)
  return {
    pairs: served.map((market) => ({ a: market.base, b: market.quote })),
    pricing: served.map((market) => ({
      base: market.base,
      quote: market.quote,
      baseDecimals: market.baseDecimals,
      quoteDecimals: market.quoteDecimals,
      feedUrl: market.feedUrl,
      ...(market.feedPublic === true ? { feedPublic: true } : {}),
      pricePath: market.pricePath,
      ...(market.sellBaseFeedUrl === undefined ? {} : { sellBaseFeedUrl: market.sellBaseFeedUrl }),
      ...(market.sellBaseFeedPublic === true ? { sellBaseFeedPublic: true } : {}),
      ...(market.sellBasePricePath === undefined ? {} : { sellBasePricePath: market.sellBasePricePath }),
      ...(market.buyBaseFeedUrl === undefined ? {} : { buyBaseFeedUrl: market.buyBaseFeedUrl }),
      ...(market.buyBaseFeedPublic === true ? { buyBaseFeedPublic: true } : {}),
      ...(market.buyBasePricePath === undefined ? {} : { buyBasePricePath: market.buyBasePricePath }),
      toleranceBps: market.toleranceBps,
      feeBps: market.feeBps,
      sellBaseFeeBps: market.sellBaseFeeBps ?? market.feeBps,
      buyBaseFeeBps: market.buyBaseFeeBps ?? market.feeBps,
      sellBaseFeeFlat: market.sellBaseFeeFlat ?? 0n,
      buyBaseFeeFlat: market.buyBaseFeeFlat ?? 0n,
      symbol: market.symbol,
      servesOffer: market.servesOffer,
      servesRfq: market.servesRfq,
      rfqSellBase: market.rfqSellBase,
      rfqBuyBase: market.rfqBuyBase,
      carrierMode: market.carrierMode,
      ...(market.sellBase === null ? {} : { sellBase: market.sellBase }),
      ...(market.buyBase === null ? {} : { buyBase: market.buyBase }),
    })),
  }
}
