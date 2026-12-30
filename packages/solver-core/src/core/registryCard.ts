/**
 * The solver's own solver-registry card: the corridor card advertising the
 * send leg (deposit Arkade BTC, receive Lightning BTC), generated from the
 * SAME config the service runs with so the published listing can never drift
 * from what the deployment actually enforces.
 *
 * Exists because `solverd` cannot emit corridor cards yet
 * (arkade-os/solver-registry#13), so the registry's documented path for a corridor
 * solver is a hand-written card.
 *
 * Canonical form per docs/arkade-discovery-spec.md: serialize with `sig` removed, keys
 * sorted lexicographically and recursively, no whitespace, UTF-8; sha256; BIP340-sign
 * with the discovery key. That key is the wallet identity — the same x-only pubkey
 * makers address RFQs to — so the card's rendezvous data is signed by the key it
 * advertises.
 */

import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { ASSET_ID_HEX, ASSET_ID_HEX_LENGTH, ASSETS } from './marketKey.js'
import { isSwapNetwork } from './networks.js'
import { defaultPricePath } from './priceFeed.js'
import {
  assetMarketFeedFor,
  feedCredential,
  feedPathHint,
  marketFeedIsPublic,
  type AssetMarketDirection,
  type AssetMarketPricingView,
} from './assetMarketConfig.js'
import { payoutSatsFor, type Corridor, type Fee } from './corridorPolicy.js'
import type { Limits } from './limits.js'
import type { SwapNetwork } from './networks.js'

/** Mirrors the registry card schema's `name` rule (must equal the filename). */
const NAME = /^[a-z0-9-]+$/
/** Mirrors the registry schemas' relay item rule and bound. */
const RELAY = /^wss?:\/\/[^\s]+$/
const MAX_RELAYS = 8
/** The registry's ceiling on an asset's `decimals` AND on `price_decimals`. */
const MAX_DECIMALS = 18
/** Label width for an asset leg without a symbol; labels are decoration, clients group and price by `id`. */
const LABEL_CHARS = 8

// CAIP-19 ids, mirroring solver-registry's `discovery-client/src/validate.ts`
// and `schema/card.schema.json` (`feat/evm-corridor-markets`, arkade-os/solver-registry#23).
const ARKADE = 'arkade'
const CHAIN_NAMESPACE = { arkade: ARKADE, lightning: 'bolt11', onchain: 'bitcoin' } as const
type ChainNamespace = (typeof CHAIN_NAMESPACE)[keyof typeof CHAIN_NAMESPACE]

// BTC-only rails, so the coin type is fixed by the network rather than open the
// way eip155's is: an open `slip44:<n>` would admit `arkade:bitcoin/slip44:60`.
const btcSlip44Ref = (network: SwapNetwork): string =>
  network === 'bitcoin' ? 'bitcoin/slip44:0' : `${network}/slip44:1`

const btcAsset = (namespace: ChainNamespace, network: SwapNetwork): Record<string, unknown> => ({
  id: `${namespace}:${btcSlip44Ref(network)}`,
  name: ASSETS.BTC!.name,
  ticker: 'BTC',
  decimals: ASSETS.BTC!.decimals,
})

export interface SolverCardInputs {
  /** Registry listing name; becomes `solvers/<network>/<name>.json`. */
  name: string
  /** The network every asset id names, which must be the directory the card is
   * filed under — a CAIP-19 id can now contradict its own path. */
  network: SwapNetwork
  /** x-only hex pubkey makers address RFQs to — the wallet identity. */
  discoveryPubkey: string
  /** Relay URLs the service actually listens on (outbound subscriptions). */
  relays: string[]
  /**
   * Which corridors this deployment actually serves, and each one's bounds.
   *
   * The card used to hardcode a single Lightning market, so a deployment
   * serving onchain — or serving Lightning in the other direction — published
   * a card describing something else. Discovery is the one place a solver
   * makes a claim nobody can check against its config, so the claim has to
   * come FROM the config.
   */
  corridors: Readonly<Partial<Record<Corridor, { limits: Limits; fee: Fee }>>>
  /**
   * The Arkade asset markets this deployment serves. Separate from `corridors`
   * because an asset corridor names a 68-hex asset id, which that record cannot
   * express. OPTIONAL, so a deployment with none publishes the card it did before.
   */
  assetMarkets?: readonly AssetCardMarket[]
  evmMarkets?: readonly EvmCardMarket[]
}

export interface EvmCardMarket {
  chainId: number
  token: { address: string; symbol: string; decimals: number }
  priceFeed: string
  priceFeedPublic?: boolean
  pricePath: string
  send?: { limits: Limits; fee: Fee; tokenLimits?: { minUnits: bigint; maxUnits: bigint } }
  receive?: { limits: Limits; fee: Fee; tokenLimits?: { minUnits: bigint; maxUnits: bigint } }
}

/** As `assetMarketPolicy` produces it. Both legs are on the unmarked arkade corridor. */
export interface AssetCardMarket {
  base: string | null
  quote: string | null
  baseDecimals: number
  quoteDecimals: number
  symbol?: string | null
  feedUrl: string
  feedPublic?: boolean
  /** RFC 6901 pointer, ALREADY resolved: `''` reads as the whole document to a client. */
  pricePath: string
  feeBps: number
  sellBaseFeeBps?: number
  buyBaseFeeBps?: number
  sellBaseFeeFlat?: bigint
  buyBaseFeeFlat?: bigint
  /** Maker sells base, so it RECEIVES quote — this bounds the QUOTE side. */
  sellBase?: { min: bigint; max: bigint } | null
  /** Maker buys base, so it RECEIVES base — this bounds the BASE side. */
  buyBase?: { min: bigint; max: bigint } | null
  chargesDeliveredCarrier?: boolean
}

/**
 * The card's v0 transport map: rendezvous keyed by PROTOCOL, not a bare list
 * of URLs. `nostr` is the only key the schema admits today, and it is required
 * within the map — a second transport becomes a second key rather than a
 * reinterpretation of the same strings.
 *
 * It replaced a top-level `relays: string[]`, and the schema is
 * `additionalProperties: false`, so a card still carrying the old field is rejected
 * outright rather than merged. It is also the extension point: adding a non-Nostr
 * bus is a new key here plus a codec, and nothing above the codec moves.
 */
export interface SolverCardTransports {
  nostr: { relays: string[] }
}

export interface SolverCard {
  /** EVM markets require version 1; BTC and Arkade-only cards retain version 0. */
  version: 0 | 1
  name: string
  discovery_pubkey: string
  transports: SolverCardTransports
  markets: Array<Record<string, unknown>>
  sig?: string
}

export class NoPublishableMarketsError extends Error {
  constructor() {
    super('no corridor is enabled, so there is no honest card to publish')
    this.name = 'NoPublishableMarketsError'
  }
}

/**
 * The markets a card can advertise, and the two corridors each is made of.
 *
 * A registry market is NON-DIRECTIONAL — it names a pair, not a trade
 * direction — so the four corridors collapse into two markets. Direction is
 * carried by the bounds instead: they describe what the maker RECEIVES on a
 * side, so the arkade-receiving corridor sets the BASE bounds and the
 * arkade-sending one sets the QUOTE bounds. A side the deployment does not
 * serve is published as the schema's `"0"`/`"0"` rather than omitted.
 */
const MARKETS = [
  {
    quoteNamespace: CHAIN_NAMESPACE.lightning,
    /** Maker receives on the quote side. */
    quoteFrom: 'arkade:BTC->lightning:BTC',
    /** Maker receives on the base (arkade) side. */
    baseFrom: 'lightning:BTC->arkade:BTC',
  },
  {
    quoteNamespace: CHAIN_NAMESPACE.onchain,
    quoteFrom: 'arkade:BTC->onchain:BTC',
    baseFrom: null,
  },
] as const satisfies readonly { quoteNamespace: ChainNamespace; quoteFrom: Corridor; baseFrom: Corridor | null }[]

const cardAsset = (
  leg: string | null,
  decimals: number,
  network: SwapNetwork,
  symbol?: string | null,
): Record<string, unknown> => {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new Error(`an asset leg's decimals must be an integer in 0..${MAX_DECIMALS} to publish, got ${decimals}`)
  }
  if (leg === null) {
    // Bounds are atomic units of the declared precision: a BTC leg that is not
    // in sats publishes bounds an order of magnitude off.
    if (decimals !== ASSETS.BTC!.decimals) {
      throw new Error(`the BTC leg is ${ASSETS.BTC!.decimals} decimals (sats), got ${decimals}`)
    }
    return btcAsset(ARKADE, network)
  }
  if (!ASSET_ID_HEX.test(leg)) {
    throw new Error(
      `an asset leg must be null for BTC or a lowercase ${ASSET_ID_HEX_LENGTH}-character asset id, ` +
        `got ${JSON.stringify(leg)}`,
    )
  }
  const label = leg.slice(0, LABEL_CHARS)
  return {
    id: `${ARKADE}:${network}/asset:${leg}`,
    name: symbol || `Arkade asset ${label}`,
    ticker: symbol || label,
    decimals,
  }
}

/** A side's bounds. Absent or zeroed is the schema's disabled `"0"`/`"0"`. */
const cardAmounts = (label: string, bound?: { min: bigint; max: bigint } | null): { min: string; max: string } => {
  if (!bound || bound.max === 0n) return { min: '0', max: '0' }
  if (bound.min <= 0n) throw new Error(`${label} min must be at least 1 on an enabled side, got ${bound.min}`)
  if (bound.min > bound.max) throw new Error(`${label} min ${bound.min} must not exceed its max ${bound.max}`)
  return { min: String(bound.min), max: String(bound.max) }
}

/** Order-free, so one pair cannot be published twice with its legs swapped. */
const legPairKey = (market: AssetCardMarket): string => [market.base ?? 'btc', market.quote ?? 'btc'].sort().join('/')

interface SolverFeeSide {
  flat: bigint
  bps: number
}

type CardMarketDirection = 'sell' | 'buy' | 'both'

interface SeenAssetMarket {
  order: string
  baseDecimals: number
  quoteDecimals: number
  symbol: string | null
  direction: CardMarketDirection
}

const sameAssetMarketShape = (a: SeenAssetMarket, b: SeenAssetMarket): boolean =>
  a.order === b.order &&
  a.baseDecimals === b.baseDecimals &&
  a.quoteDecimals === b.quoteDecimals &&
  a.symbol === b.symbol

/** Keyed by the side DEPOSITED. When the spreads differ BOTH are stated, even
 * the one equal to `fee_bps`: the registry requires `fee_bps` to equal the widest
 * spread declared, so stating only the narrower gets the card refused. */
const solverFeeField = (base: SolverFeeSide, quote: SolverFeeSide): Record<string, unknown> => {
  const directional = base.bps !== quote.bps
  const side = (s: SolverFeeSide): Record<string, unknown> | null => {
    const entry = { ...(directional ? { bps: s.bps } : {}), ...(s.flat > 0n ? { flat: String(s.flat) } : {}) }
    return Object.keys(entry).length === 0 ? null : entry
  }
  const [baseSide, quoteSide] = [side(base), side(quote)]
  const entries = { ...(baseSide ? { base: baseSide } : {}), ...(quoteSide ? { quote: quoteSide } : {}) }
  return Object.keys(entries).length === 0 ? {} : { solver_fee: entries }
}

// Published schemas require a lowercase scheme. Keep the path and query verbatim.
const cardPriceFeedUrl = (url: string): string => url.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase())

const assetMarketEntry = (
  market: AssetCardMarket,
  seen: Map<string, SeenAssetMarket[]>,
  network: SwapNetwork,
): Record<string, unknown> => {
  if (market.base === market.quote) {
    throw new Error(`an asset market names ${market.base ?? 'BTC'} on both legs; the two legs must differ`)
  }
  // A two-asset market's symbol names the pair, not either leg.
  const symbol = market.base === null || market.quote === null ? market.symbol : null
  const baseAsset = cardAsset(market.base, market.baseDecimals, network, symbol)
  const quoteAsset = cardAsset(market.quote, market.quoteDecimals, network, symbol)
  // The CONFIGURED leg order, base then quote, is what the card publishes —
  // while `marketKeyForPair` sorts its two arkade legs, so the two disagree
  // for an asset id sorting before `btc`. Pre-existing; reachability is
  // unaffected, because a directed RFQ goes to `discovery_pubkey`.
  const pair = `${baseAsset.ticker}/${quoteAsset.ticker}`

  // Every spread the card can carry: a caller hands us an AssetCardMarket, so a
  // bad directional value would reach `Math.max` and publish a bad fee_bps.
  for (const [label, value] of [
    ['fee_bps', market.feeBps],
    ['sell_base_fee_bps', market.sellBaseFeeBps],
    ['buy_base_fee_bps', market.buyBaseFeeBps],
  ] as const) {
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 0 || value > 10000) {
      throw new Error(`${pair} ${label} must be an integer in [0, 10000], got ${value}`)
    }
  }
  if (!market.feedUrl.trim()) {
    throw new Error(`${pair} carries different assets, so it must publish a price_feed`)
  }
  if (feedCredential(market.feedUrl, market.feedPublic === true)) {
    throw new Error(
      `${pair} price_feed carries a credential or uses an unrecognized query parameter${feedPathHint(market.feedUrl)}`,
    )
  }
  if (!market.pricePath) {
    throw new Error(`${pair} price_path must be resolved before publishing; "" reads as the whole feed document`)
  }
  // Feed is quote-DISPLAY per base-DISPLAY; the registry wants atomic per atomic.
  const priceDecimals = market.baseDecimals - market.quoteDecimals
  if (priceDecimals < 0 || priceDecimals > MAX_DECIMALS) {
    throw new Error(
      `${pair} needs price_decimals ${priceDecimals}, outside the registry's 0..${MAX_DECIMALS}: a feed ` +
        `quoting a finer asset per a coarser one cannot be published until arkade-os/solver-registry#26 lands`,
    )
  }
  const base = cardAmounts(`${pair} buyBase`, market.buyBase)
  const quote = cardAmounts(`${pair} sellBase`, market.sellBase)
  const sellBaseFeeFlat = market.sellBaseFeeFlat ?? 0n
  const buyBaseFeeFlat = market.buyBaseFeeFlat ?? 0n
  const sellBaseFeeBps = market.sellBaseFeeBps ?? market.feeBps
  const buyBaseFeeBps = market.buyBaseFeeBps ?? market.feeBps
  if (sellBaseFeeFlat < 0n || buyBaseFeeFlat < 0n) {
    throw new Error(`${pair} flat fees must be non-negative atomic-unit amounts`)
  }
  if (base.max === '0' && quote.max === '0') {
    // Never stated is a different fault from deliberately closed.
    if (market.buyBase === undefined && market.sellBase === undefined) {
      throw new Error(
        `${pair} states no bounds of its own and there is no deployment-wide pair to inherit: give the ` +
          `market its own min/max amounts in the console, or set offers.minFillAmount and ` +
          `offers.maxFillAmount, which are only read when offers.markets names a market`,
      )
    }
    throw new Error(`${pair} enables neither side, and the registry requires at least one`)
  }
  const direction: CardMarketDirection = base.max === '0' ? 'sell' : quote.max === '0' ? 'buy' : 'both'
  const key = legPairKey(market)
  const prior = seen.get(key) ?? []
  const current: SeenAssetMarket = {
    order: `${market.base ?? 'BTC'}/${market.quote ?? 'BTC'}`,
    baseDecimals: market.baseDecimals,
    quoteDecimals: market.quoteDecimals,
    symbol: symbol ?? null,
    direction,
  }
  const complementary =
    prior.length === 1 &&
    sameAssetMarketShape(prior[0]!, current) &&
    prior[0]!.direction !== 'both' &&
    direction !== 'both' &&
    prior[0]!.direction !== direction
  if (prior.length > 0 && !complementary) {
    throw new Error(`${pair} is configured twice; one pair may publish one shared row or complementary one-sided rows`)
  }
  seen.set(key, [...prior, current])
  return {
    base_asset: baseAsset,
    quote_asset: quoteAsset,
    // The WIDEST, which the registry requires: an old reader applies this both
    // ways, and understating it would price a payout we refuse once funded.
    fee_bps: Math.max(sellBaseFeeBps, buyBaseFeeBps),
    // Kept for readers predating `solver_fee`, which supersedes it.
    ...(base.max !== '0' && buyBaseFeeFlat > 0n ? { fee_flat: String(buyBaseFeeFlat) } : {}),
    ...solverFeeField(
      { flat: quote.max !== '0' ? sellBaseFeeFlat : 0n, bps: sellBaseFeeBps },
      { flat: base.max !== '0' ? buyBaseFeeFlat : 0n, bps: buyBaseFeeBps },
    ),
    price_feed: cardPriceFeedUrl(market.feedUrl),
    price_feed_schema: { type: 'json', price_path: market.pricePath },
    price_decimals: priceDecimals,
    min_base_amount: base.min,
    max_base_amount: base.max,
    min_quote_amount: quote.min,
    max_quote_amount: quote.max,
    ...(market.chargesDeliveredCarrier === true ? { charges_delivered_carrier: true } : {}),
  }
}

const assetMarketEntries = (
  markets: readonly AssetCardMarket[],
  network: SwapNetwork,
): Array<Record<string, unknown>> => {
  const seen = new Map<string, SeenAssetMarket[]>()
  return markets.map((market) => assetMarketEntry(market, seen, network))
}

/**
 * Resolves the two things the store leaves open — the price pointer and an
 * inherited bound. Shared: `cli card` and `/api/card` must print one card.
 * Two open directions with different feeds become complementary one-sided
 * rows, because each card row carries only one price feed.
 */
export const assetCardMarkets = (
  markets: readonly AssetMarketPricingView[],
  inherited: { min: bigint; max: bigint },
): AssetCardMarket[] => {
  // A zeroed pair is UNSET, not a bound: `config.ts` leaves both at 0n when
  // OFFER_MARKETS names nothing — "zeroes here are unread, not permissive".
  const fallback = inherited.max === 0n ? undefined : inherited
  return markets.flatMap((market) => {
    const sellBase = market.sellBase ?? fallback
    const buyBase = market.buyBase ?? fallback
    const openSell = sellBase !== undefined && sellBase.max > 0n
    const openBuy = buyBase !== undefined && buyBase.max > 0n
    const cardFeedFor = (direction: AssetMarketDirection) => {
      const { feedUrl, pricePath } = assetMarketFeedFor(market, direction)
      return { feedUrl, pricePath, ...(marketFeedIsPublic(market, feedUrl) ? { feedPublic: true } : {}) }
    }
    const sellFeed = cardFeedFor('sell_base')
    const buyFeed = cardFeedFor('buy_base')
    const card = {
      base: market.base,
      quote: market.quote,
      baseDecimals: market.baseDecimals,
      quoteDecimals: market.quoteDecimals,
      symbol: market.symbol,
      feeBps: market.feeBps,
      sellBaseFeeBps: market.sellBaseFeeBps,
      buyBaseFeeBps: market.buyBaseFeeBps,
      sellBaseFeeFlat: market.sellBaseFeeFlat,
      buyBaseFeeFlat: market.buyBaseFeeFlat,
      ...(market.chargesDeliveredCarrier === true ? { chargesDeliveredCarrier: true } : {}),
      // Blank inherits where it can and otherwise stays blank; neither is unserved.
      sellBase,
      buyBase,
    }
    // A card row carries one feed; mixed-feed directions must be split.
    const feedsDiffer = sellFeed.feedUrl !== buyFeed.feedUrl || sellFeed.pricePath !== buyFeed.pricePath
    if (!openSell || !openBuy || !feedsDiffer) {
      const feed = openSell && !openBuy ? sellFeed : openBuy && !openSell ? buyFeed : sellFeed
      return [{ ...card, ...feed }]
    }
    const sellBps = market.sellBaseFeeBps ?? market.feeBps
    const buyBps = market.buyBaseFeeBps ?? market.feeBps
    return [
      {
        ...card,
        feeBps: sellBps,
        sellBaseFeeBps: sellBps,
        buyBaseFeeBps: sellBps,
        sellBaseFeeFlat: market.sellBaseFeeFlat,
        buyBaseFeeFlat: 0n,
        ...sellFeed,
        sellBase,
        buyBase: { min: 0n, max: 0n },
      },
      {
        ...card,
        feeBps: buyBps,
        sellBaseFeeBps: buyBps,
        buyBaseFeeBps: buyBps,
        sellBaseFeeFlat: 0n,
        buyBaseFeeFlat: market.buyBaseFeeFlat,
        ...buyFeed,
        sellBase: { min: 0n, max: 0n },
        buyBase,
      },
    ]
  })
}

/** Full legs, not the 8-char ticker slice, which two markets can share. */
const marketLegs = (market: AssetCardMarket): string => `${market.base ?? 'BTC'}/${market.quote ?? 'BTC'}`

/**
 * The asset markets a card can carry, and a named reason for every one it
 * cannot — `unpublishableCorridors`' contract, for the reason its docblock
 * gives. Built on trial rather than on a second copy of the rules.
 */
export const publishableAssetMarkets = (
  markets: readonly AssetCardMarket[],
  network: SwapNetwork,
): { publishable: AssetCardMarket[]; omitted: string[] } => {
  const publishable: AssetCardMarket[] = []
  const omitted: string[] = []
  const seen = new Map<string, SeenAssetMarket[]>()
  for (const market of markets) {
    try {
      assetMarketEntry(market, seen, network)
      publishable.push(market)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      omitted.push(`${marketLegs(market)} is served but cannot be advertised, so the card omits it: ${reason}`)
    }
  }
  return { publishable, omitted }
}

const evmMarketEntry = (market: EvmCardMarket, network: SwapNetwork): Record<string, unknown> => {
  if (!Number.isSafeInteger(market.chainId) || market.chainId <= 0) throw new Error('EVM chain id must be positive')
  if (!/^0x[0-9a-f]{40}$/.test(market.token.address)) throw new Error('ERC20 address must be canonical lowercase hex')
  if (!Number.isInteger(market.token.decimals) || market.token.decimals < 0 || market.token.decimals > 8) {
    throw new Error('the feed needs a non-negative price_decimals value; ERC20 decimals above 8 are not representable')
  }
  if (market.receive && market.receive.fee.flatSats > 0) {
    throw new Error('the receive flat fee is in BTC output units and cannot be stated as an ERC20 input flat fee')
  }
  const receive = market.receive
  const send = market.send
  if (!receive && !send) throw new Error('neither EVM direction is enabled')
  if (!market.priceFeed.trim() || !(market.pricePath || defaultPricePath(market.priceFeed)))
    throw new Error('EVM price feed and resolved pointer are required')
  if (feedCredential(market.priceFeed, market.priceFeedPublic === true))
    throw new Error(
      `a private price-feed credential or an unrecognized query parameter cannot be published${feedPathHint(market.priceFeed)}`,
    )
  for (const direction of [receive, send]) {
    if (!direction) continue
    if (
      !Number.isSafeInteger(direction.limits.minSats) ||
      !Number.isSafeInteger(direction.limits.maxSats) ||
      direction.limits.minSats <= 0 ||
      direction.limits.maxSats < direction.limits.minSats
    )
      throw new Error('EVM BTC limits must be positive safe integers in order')
    if (
      !Number.isInteger(direction.fee.bps) ||
      direction.fee.bps < 0 ||
      direction.fee.bps >= 10_000 ||
      !Number.isSafeInteger(direction.fee.flatSats) ||
      direction.fee.flatSats < 0
    )
      throw new Error('EVM fees must be non-negative and representable')
  }
  // Registry amount fields admit at most thirty decimal digits, below the ERC20 uint256 limit.
  const cardAmountMax = 10n ** 30n - 1n
  const configuredTokenMax = send?.tokenLimits?.maxUnits ?? cardAmountMax
  const quote = cardAmounts(
    'EVM send',
    send
      ? {
          min: send.tokenLimits?.minUnits ?? 1n,
          max: configuredTokenMax < cardAmountMax ? configuredTokenMax : cardAmountMax,
        }
      : undefined,
  )
  const base = cardAmounts(
    'EVM receive',
    receive
      ? {
          min: BigInt(Math.max(1, payoutSatsFor(receive.limits.minSats, receive.fee))),
          max: BigInt(payoutSatsFor(receive.limits.maxSats, receive.fee)),
        }
      : undefined,
  )
  return {
    base_asset: btcAsset(ARKADE, network),
    quote_asset: {
      id: `eip155:${market.chainId}/erc20:${market.token.address}`,
      name: market.token.symbol,
      ticker: market.token.symbol,
      decimals: market.token.decimals,
    },
    fee_bps: Math.max(send?.fee.bps ?? 0, receive?.fee.bps ?? 0),
    ...solverFeeField(
      { bps: send?.fee.bps ?? 0, flat: BigInt(send?.fee.flatSats ?? 0) },
      { bps: receive?.fee.bps ?? 0, flat: 0n },
    ),
    price_feed: cardPriceFeedUrl(market.priceFeed),
    price_feed_schema: { type: 'json', price_path: market.pricePath || defaultPricePath(market.priceFeed) || '' },
    price_decimals: 8 - market.token.decimals,
    min_base_amount: base.min,
    max_base_amount: base.max,
    min_quote_amount: quote.min,
    max_quote_amount: quote.max,
  }
}

export const publishableEvmMarkets = (
  markets: readonly EvmCardMarket[],
  network: SwapNetwork,
): { publishable: EvmCardMarket[]; omitted: string[] } => {
  const publishable: EvmCardMarket[] = []
  const omitted: string[] = []
  for (const market of markets) {
    const candidate = { ...market }
    if (candidate.receive && candidate.receive.fee.flatSats > 0) {
      omitted.push(
        `ethereum:${market.token.address}->arkade:BTC is served but cannot be advertised: its BTC-output flat fee cannot be stated as an ERC20-input flat fee`,
      )
      delete candidate.receive
    }
    if (!candidate.send && !candidate.receive) continue
    try {
      evmMarketEntry(candidate, network)
      publishable.push(candidate)
    } catch (error) {
      omitted.push(
        `eip155:${market.chainId}/erc20:${market.token.address} is served but cannot be advertised: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return { publishable, omitted }
}

/** @deprecated Bare corridor names lack the metadata required by publishableEvmMarkets. */
export const unpublishableCorridors = (corridors: readonly string[]): string[] =>
  corridors.map(
    (corridor) =>
      `${corridor} cannot be advertised from its name alone: EVM chain, token precision, feed and directional limits are required.`,
  )

/**
 * The unsigned card, describing the corridors this deployment actually serves.
 *
 * Bounds apply to what the maker RECEIVES on a side, so an unserved direction
 * is disabled with the schema's `"0"`/`"0"` rather than dropped — the market is
 * still real, one way round. A market with neither direction served is omitted
 * entirely, and a card with no markets at all is refused: there is nothing
 * honest to publish.
 *
 * Same asset on both sides of every market here, so the feed fields are
 * forbidden rather than optional.
 */
export const buildSolverCard = (inputs: SolverCardInputs): SolverCard => {
  if (!NAME.test(inputs.name)) {
    throw new Error(`card name must match ${NAME}, got ${JSON.stringify(inputs.name)}`)
  }
  if (!/^[0-9a-f]{64}$/.test(inputs.discoveryPubkey)) {
    throw new Error('discovery pubkey must be 64 lowercase hex chars (x-only)')
  }
  // An unrecognised network is not one bad field but a whole card of malformed ids.
  if (!isSwapNetwork(inputs.network)) {
    throw new Error(`card network must be a known Arkade network, got ${JSON.stringify(inputs.network)}`)
  }
  const relays = [...new Set(inputs.relays)]
  if (relays.length === 0) {
    throw new Error('a corridor card needs at least one wss:// relay — set relay.url (or relay.cardRelays)')
  }
  if (relays.length > MAX_RELAYS) {
    throw new Error(`at most ${MAX_RELAYS} relays, got ${relays.length}`)
  }
  for (const relay of relays) {
    if (!RELAY.test(relay)) throw new Error(`relays must be wss:// URLs, got ${relay}`)
  }
  // Per corridor, not once: each publishes its own bounds, and a single bad one must
  // not ride along inside a card the rest of which validates. Failing here beats
  // printing a card the operator files and the registry bounces at CI.
  for (const [corridor, entry] of Object.entries(inputs.corridors)) {
    if (!entry) continue
    const { limits, fee } = entry
    if (!Number.isInteger(fee.bps) || fee.bps < 0 || fee.bps > 10000) {
      throw new Error(`${corridor} fee_bps must be an integer in [0, 10000], got ${fee.bps}`)
    }
    if (!Number.isInteger(fee.flatSats) || fee.flatSats < 0) {
      throw new Error(`${corridor} fee_flat must be a non-negative integer, got ${fee.flatSats}`)
    }
    for (const [label, value] of [
      ['minSats', limits.minSats],
      ['maxSats', limits.maxSats],
    ] as const) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`${corridor} limits.${label} must be a positive integer to publish, got ${value}`)
      }
    }
    if (limits.minSats > limits.maxSats) {
      throw new Error(`${corridor} limits.minSats (${limits.minSats}) must be <= maxSats (${limits.maxSats})`)
    }
  }
  const assetMarkets = assetMarketEntries(inputs.assetMarkets ?? [], inputs.network)
  const evmMarkets = (inputs.evmMarkets ?? []).map((market) => evmMarketEntry(market, inputs.network))
  const markets = MARKETS.flatMap((market) => {
    const base = market.baseFrom === null ? undefined : inputs.corridors[market.baseFrom]
    const quote = inputs.corridors[market.quoteFrom]
    if (!base && !quote) return []
    // A market's fee is the HIGHER of its two directions, because one card entry
    // stands for both and overstating is the safe direction. Taken per market rather
    // than once for the card: an onchain corridor typically carries a flat charge for
    // miner fees that Lightning does not, and publishing Lightning's fee on the
    // onchain market would describe a quote the taker will not receive.
    const fees = [base?.fee, quote?.fee].filter((fee): fee is Fee => fee !== undefined)
    const feeBps = Math.max(...fees.map((fee) => fee.bps))
    const feeFlat = Math.max(...fees.map((fee) => fee.flatSats))
    return [
      {
        base_asset: btcAsset(ARKADE, inputs.network),
        quote_asset: btcAsset(market.quoteNamespace, inputs.network),
        fee_bps: feeBps,
        // Optional in the registry schema, absent meaning none — so a
        // deployment charging no flat fee publishes a card byte-identical to
        // the one it published before the field existed.
        ...(feeFlat > 0 ? { fee_flat: String(feeFlat) } : {}),
        min_base_amount: base ? String(base.limits.minSats) : '0',
        max_base_amount: base ? String(base.limits.maxSats) : '0',
        min_quote_amount: quote ? String(quote.limits.minSats) : '0',
        max_quote_amount: quote ? String(quote.limits.maxSats) : '0',
      },
    ]
  })
  if (markets.length === 0 && assetMarkets.length === 0 && evmMarkets.length === 0) {
    throw new NoPublishableMarketsError()
  }

  return {
    version: evmMarkets.length ? 1 : 0,
    name: inputs.name,
    discovery_pubkey: inputs.discoveryPubkey,
    transports: { nostr: { relays } },
    // Corridor markets first: adding one must not reorder, and so resign, the rest.
    markets: [...markets, ...assetMarkets, ...evmMarkets],
  }
}

/** Recursively key-sort so the serialization is byte-deterministic. */
const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    // Null prototype, as the registry client verifier (solver-registry#40): on `{}` a parsed `__proto__` key would vanish from the digest.
    const out: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

export const canonicalCardJson = (card: object): string => {
  const { sig: _sig, ...rest } = card as Record<string, unknown>
  return JSON.stringify(canonicalize(rest))
}

export const cardDigest = (card: object): Uint8Array => sha256(new TextEncoder().encode(canonicalCardJson(card)))

/** BIP340-signs a 32-byte digest. The identity's `signMessage(d, 'schnorr')` fits. */
export type DigestSigner = (digest: Uint8Array) => Promise<Uint8Array>

/** A registry entry naming a solver whose markets ride its own transports: the card with no `markets`. */
export type SolverCardPointer = Omit<SolverCard, 'markets'>

export const cardPointer = ({ markets: _markets, sig: _sig, ...pointer }: SolverCard): SolverCardPointer => pointer

/**
 * Sign the card with the discovery key and return a new card carrying `sig`.
 * Verifies the result against the card's own `discovery_pubkey` before
 * returning: if that pubkey was derived any other way than BIP340
 * x-only-of-the-signing-key (a tweak, a different path), the mismatch
 * surfaces here as an error instead of as a registry-rejected — or worse,
 * merged-but-dead — listing.
 */
export const signSolverCard = async <T extends SolverCardPointer>(card: T, sign: DigestSigner): Promise<T> => {
  const signed = { ...card, sig: bytesToHex(await sign(cardDigest(card))) }
  if (!verifyCardSig(signed)) {
    throw new Error('card signature does not verify against discovery_pubkey — is the pubkey derived from this key?')
  }
  return signed
}

export const verifyCardSig = (card: SolverCardPointer): boolean => {
  if (!card.sig) return false
  try {
    return schnorr.verify(hexToBytes(card.sig), cardDigest(card), hexToBytes(card.discovery_pubkey))
  } catch {
    return false
  }
}
