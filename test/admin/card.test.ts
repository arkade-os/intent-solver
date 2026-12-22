import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { buildAdminApp } from '@arkade-os/solver-app/admin/server.js'
import { cardErrors, validateCard } from '@arkade-os/solver-discovery'
import {
  cardOmissions,
  deploymentCard,
  publishableDeploymentCard,
  type CardSource,
} from '@arkade-os/solver-app/admin/routes/card.js'
import { openRfqPairs } from '@arkade-os/solver-app/ops/openRfq.js'
import {
  RFQ_ASSET_SWAP_DIRECTED,
  RFQ_ASSET_SWAP_DIRECTED_NONCE,
  RFQ_ASSET_SWAP_DIRECTED_NONCE_V2,
  RFQ_CONTRACT_VERSIONS,
  RFQ_LIGHTNING_SEND_V2,
  RFQ_UNIFIED_HTLC_V1,
} from '@arkade-os/solver-core/core/rfqContract.js'
import { verifyCardSig, type SolverCard } from '@arkade-os/solver-core/core/registryCard.js'
import { AdPublisher, type AdPublishMode } from '@arkade-os/solver-transport/relay/adPublisher.js'

// BIP340 test vector 1, as `test/core/registryCard.test.ts` uses it. The
// console signs with the WALLET identity, so `providerPubkey` below must be
// this key's x-only pubkey or `signSolverCard` refuses the card outright —
// which is what makes the round-trip assertion below a real one.
const SECRET = hexToBytes('B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF'.toLowerCase())
const PUBKEY = 'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659'
const EMULATOR_PUBKEY = bytesToHex(schnorr.getPublicKey(hexToBytes('11'.repeat(32))))

const allCorridors = <T>(value: T) => ({
  'arkade:BTC->lightning:BTC': value,
  'lightning:BTC->arkade:BTC': value,
  'arkade:BTC->onchain:BTC': value,
})

const STUB_CARD = {
  version: 0,
  name: 'test-solver',
  discovery_pubkey: PUBKEY,
  transports: { nostr: { relays: ['wss://relay.example'] } },
  markets: [],
} as SolverCard

const publisher = (
  mode: AdPublishMode,
  publish = vi.fn(async () => {}),
  buildAd = async (): Promise<SolverCard> => STUB_CARD,
) =>
  new AdPublisher({
    mode,
    buildAd,
    publish,
    withdraw: vi.fn(async () => {}),
    now: () => 1_800_000_000,
    heartbeatSeconds: 1800,
  })

/**
 * A COMPLETE service double — every member the card route actually reaches,
 * including the identity it signs with.
 *
 * `as never` means `tsc` cannot catch a missing member, so completeness is held
 * in place by the round-trip assertion in the first test: a double missing
 * `arkade.identity` would surface there as a reported `cardError` rather than
 * as a green run over a card that was never built. That failure mode is not
 * hypothetical on this branch — a double missing `onchain.getBalance` once let
 * three diagnostics tests run a FAILING probe and pass anyway.
 */
const makeDeps = (
  over: {
    lnSendEnabled?: boolean
    allDisabled?: boolean
    lnSendFlatSats?: number
    relayUrl?: string | null
    relayUrls?: string[]
    solverName?: string | null
    cardRelays?: string[]
    nostrAdPublish?: AdPublishMode
    adPublisher?: AdPublisher
    assetMarkets?: unknown[]
    assetRfqMarkets?: unknown[]
    offerMarkets?: Array<{ a: string | null; b: string | null }>
    rfqContractVersions?: string[]
    evmCorridors?: { corridor: string; enabled: boolean }[]
    offerFill?: { min: bigint; max: bigint }
    livePolicy?: Record<string, unknown>
    /** Collects the audit rows the route writes, so they can be asserted. */
    audit?: Record<string, unknown>[]
  } = {},
) => {
  const bootPolicy = {
    rfqContractVersions: over.rfqContractVersions ?? [...RFQ_CONTRACT_VERSIONS],
    corridorEnabled: over.allDisabled
      ? allCorridors(false)
      : { ...allCorridors(true), 'arkade:BTC->lightning:BTC': over.lnSendEnabled ?? true },
    corridorLimits: allCorridors({ minSats: 1_000, maxSats: 50_000 }),
    corridorFees: {
      ...allCorridors({ bps: 0, flatSats: 0 }),
      'arkade:BTC->lightning:BTC': { bps: 30, flatSats: over.lnSendFlatSats ?? 0 },
      'lightning:BTC->arkade:BTC': { bps: 10, flatSats: 0 },
    },
    evmCorridors: over.evmCorridors ?? [],
    offerMarkets: over.offerMarkets ?? [],
    offerMinFillAmount: over.offerFill?.min ?? 5_000n,
    offerMaxFillAmount: over.offerFill?.max ?? 900_000n,
    assetCarrierPricing: false,
  }
  return {
    services: {
      config: {
        relayUrl: over.relayUrl === undefined ? 'wss://relay.example' : over.relayUrl,
        relayUrls: over.relayUrls ?? (over.relayUrl === null ? [] : [over.relayUrl ?? 'wss://relay.example']),
        solverName: over.solverName === undefined ? 'test-solver' : over.solverName,
        cardRelays: over.cardRelays ?? [],
        lockupTimeoutSeconds: 600,
        limits: { minSats: 1_000, maxSats: 50_000 },
        network: 'mutinynet',
        // What the OPERATOR configured, which is the only source for the
        // reported mode — see the `publish` tests below.
        nostrAdPublish: over.nostrAdPublish ?? 'off',
      },
      policy: { ...bootPolicy, ...(over.livePolicy ?? {}) },
      bootPolicy,
      assetMarkets: over.assetMarkets ?? [],
      liveOfferMarkets: over.offerMarkets ?? [],
      assetRfqMarkets: over.assetRfqMarkets ?? [],
      providerPubkey: PUBKEY,
      emulatorPubkey: EMULATOR_PUBKEY,
      arkade: {
        identity: {
          signMessage: async (digest: Uint8Array): Promise<Uint8Array> => schnorr.sign(digest, SECRET),
        },
      },
      adminStore: {
        recordAction: async (entry: Record<string, unknown>): Promise<void> => {
          over.audit?.push(entry)
        },
      },
    },
    startedAt: 1_800_000_000,
    mode: 'relay',
    now: () => 1_800_000_060,
    ...(over.adPublisher ? { adPublisher: over.adPublisher } : {}),
  } as never
}

const ASSET = `${'9c'.repeat(32)}0001`
const GUCCI = `f394dcbf${'e9'.repeat(30)}`
const CUSTOM_FEED = 'https://feed.example/price?venue=retail,spot&format=json'

const BOLT11_BTC = 'bolt11:mutinynet/slip44:1'
const ONCHAIN_BTC = 'bitcoin:mutinynet/slip44:1'
const quoteId = (m: Record<string, unknown>): unknown => (m.quote_asset as Record<string, unknown>).id

interface CardBody {
  card: SolverCard | null
  cardError: string | null
  cardOmitted: string[]
  publish: { mode: string; publisher: boolean; lastPublishedAt: number | null; lastError: string | null }
}

/**
 * Through the ASSEMBLED app, never a bare `Hono`.
 *
 * Every route on this console has been mountable on a bare router, and a suite
 * that only did that stayed green while the route 404'd in production. For
 * `/api/actions/post-ad` it is worse than a missed registration: the actions
 * route claims `/api/actions/:name`, which matches this path too, so mounting
 * the card routes in isolation tests a router the console does not have.
 */
const getCard = async (deps: ReturnType<typeof makeDeps>): Promise<{ status: number; body: CardBody }> => {
  const response = await buildAdminApp(deps).fetch(new Request('http://admin/api/card'))
  return { status: response.status, body: (await response.json()) as CardBody }
}

const postAd = async (deps: ReturnType<typeof makeDeps>) => {
  const response = await buildAdminApp(deps).fetch(
    new Request('http://admin/api/actions/post-ad', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

describe('GET /api/card', () => {
  /**
   * The whole point of the route: an operator can copy a card out of the
   * console that the registry will accept. A card that does not verify is a
   * card that gets bounced, so verification — not merely presence — is the
   * assertion.
   */
  it('hands out a card signed by the wallet identity, and it verifies', async () => {
    const { status, body } = await getCard(makeDeps())
    expect(status).toBe(200)
    expect(body.cardError).toBeNull()
    expect(body.card).not.toBeNull()
    expect(verifyCardSig(body.card!)).toBe(true)
    expect(body.card!.discovery_pubkey).toBe(PUBKEY)
    expect(body.card!.transports.nostr.relays).toEqual(['wss://relay.example'])
    // The HIGHER of the two Lightning spreads, as `cli card` publishes it:
    // overstating a fee is the safe direction, understating one is a lie.
    expect(body.card!.markets[0]).toMatchObject({ fee_bps: 30 })
  })

  it.each([
    { feedUrl: 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT', pricePath: '', feedPublic: false },
    {
      feedUrl: CUSTOM_FEED.replace('https:', 'HTTPS:'),
      pricePath: '/price',
      feedPublic: true,
      cardUrl: CUSTOM_FEED,
    },
  ])('advertises a configured market with feed $feedUrl', async ({ feedUrl, pricePath, feedPublic, cardUrl }) => {
    // A market the deployment serves and the card omits is the whole bug.
    const { body } = await getCard(
      makeDeps({
        offerMarkets: [{ a: null, b: ASSET }],
        assetMarkets: [
          {
            base: null,
            quote: ASSET,
            baseDecimals: 8,
            quoteDecimals: 6,
            feedUrl,
            feedPublic,
            pricePath,
            toleranceBps: 10,
            feeBps: 25,
            sellBase: { min: 1_000_000n, max: 500_000_000n },
          },
        ],
      }),
    )
    expect(body.cardError).toBeNull()
    const asset = body.card!.markets.find((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)!
    expect(asset).toMatchObject({
      price_feed: cardUrl ?? feedUrl,
      fee_bps: 25,
      price_decimals: 2,
      min_quote_amount: '1000000',
    })
    expect(asset.price_feed_schema).toEqual({ type: 'json', price_path: '/price' })
    expect(asset.min_base_amount).toBe('5000')
    expect(asset.max_base_amount).toBe('900000')
    expect(cardErrors(body.card!, 'mutinynet')).toEqual([])
    // The signature must cover the added market, not a card built before it.
    expect(verifyCardSig(body.card!)).toBe(true)
  })

  it('advertises directional feeds as two one-sided rows in one version-0 card', async () => {
    const configured = {
      base: null,
      quote: ASSET,
      baseDecimals: 8,
      quoteDecimals: 6,
      feedUrl: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd',
      pricePath: '/bitcoin/usd',
      sellBaseFeedUrl: 'https://feed.test/price?price=99000',
      sellBasePricePath: '/price/0',
      buyBaseFeedUrl: 'https://feed.test/price?price=101000',
      buyBasePricePath: '/price/0',
      toleranceBps: 10,
      feeBps: 25,
      sellBaseFeeBps: 10,
      buyBaseFeeBps: 900,
      sellBaseFeeFlat: 330n,
      buyBaseFeeFlat: 1_000_000n,
      sellBase: { min: 1_000_000n, max: 500_000_000n },
      buyBase: { min: 10_000n, max: 2_000_000n },
    }
    const { status, body } = await getCard(
      makeDeps({
        assetMarkets: [configured],
        assetRfqMarkets: [{ ...configured, symbol: 'ASSET' }],
      }),
    )
    expect(status).toBe(200)
    expect(body.cardError).toBeNull()
    expect(body.cardOmitted).toEqual([])
    expect(body.card!.version).toBe(0)
    const asset = body.card!.markets.filter((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)
    expect(asset).toHaveLength(2)
    expect(asset[0]).toMatchObject({
      price_feed: configured.sellBaseFeedUrl,
      price_feed_schema: { price_path: '/price/0' },
      fee_bps: 10,
      min_base_amount: '0',
      max_base_amount: '0',
      min_quote_amount: '1000000',
      max_quote_amount: '500000000',
      solver_fee: { base: { flat: '330' } },
    })
    expect(asset[1]).toMatchObject({
      price_feed: configured.buyBaseFeedUrl,
      price_feed_schema: { price_path: '/price/0' },
      fee_bps: 900,
      fee_flat: '1000000',
      min_base_amount: '10000',
      max_base_amount: '2000000',
      min_quote_amount: '0',
      max_quote_amount: '0',
      solver_fee: { quote: { flat: '1000000' } },
    })
    expect(asset.every((m) => !('price_feeds' in m))).toBe(true)
    expect(validateCard(body.card).ok).toBe(true)
    expect(cardErrors(body.card!, 'mutinynet')).toEqual([])
    expect(verifyCardSig(body.card!)).toBe(true)
  })

  it('publishes only the asset directions enabled by the effective RFQ policy', async () => {
    const configured = {
      base: null,
      quote: ASSET,
      baseDecimals: 8,
      quoteDecimals: 6,
      feedUrl: '',
      pricePath: '',
      buyBaseFeedUrl: 'https://feed.test/buy?price=101000',
      buyBasePricePath: '/price/0',
      toleranceBps: 10,
      feeBps: 25,
      sellBaseFeeFlat: 330n,
      buyBaseFeeFlat: 1_000_000n,
      sellBase: { min: 1n, max: 100n },
      buyBase: { min: 2n, max: 200n },
    }
    const { body } = await getCard(
      makeDeps({
        assetMarkets: [configured],
        assetRfqMarkets: [{ ...configured, symbol: 'ASSET', sellBase: { min: 0n, max: 0n } }],
      }),
    )
    expect(body.cardOmitted).toEqual([])
    const asset = body.card!.markets.find((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)!
    expect(asset).toMatchObject({
      fee_flat: '1000000',
      price_feed: configured.buyBaseFeedUrl,
      min_quote_amount: '0',
      max_quote_amount: '0',
    })

    const withoutContractVersion = async (market: typeof configured) =>
      (
        await getCard(
          makeDeps({
            assetMarkets: [market],
            assetRfqMarkets: [{ ...market, symbol: 'ASSET', sellBase: { min: 0n, max: 0n } }],
            rfqContractVersions: RFQ_CONTRACT_VERSIONS.filter((version) => !version.startsWith('asset-swap-')),
          }),
        )
      ).body
    const off = await withoutContractVersion(configured)
    expect(off.card!.markets.some((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)).toBe(false)
    expect(off.cardOmitted).toEqual([
      `asset RFQ markets are omitted: none of ${RFQ_ASSET_SWAP_DIRECTED_NONCE}, ${RFQ_ASSET_SWAP_DIRECTED}, ${RFQ_ASSET_SWAP_DIRECTED_NONCE_V2} is in rfq.contractVersions`,
    ])
    const faulty = await withoutContractVersion({ ...configured, baseDecimals: 6 })
    expect(faulty.cardOmitted.join(' ')).toContain('the BTC leg is 8 decimals (sats), got 6')

    const servingOnly = async (rfqContractVersions: string[]) =>
      (
        await getCard(
          makeDeps({
            assetMarkets: [configured],
            assetRfqMarkets: [{ ...configured, symbol: 'ASSET', sellBase: { min: 0n, max: 0n } }],
            rfqContractVersions,
          }),
        )
      ).body
    for (const version of [RFQ_ASSET_SWAP_DIRECTED_NONCE, RFQ_ASSET_SWAP_DIRECTED, RFQ_ASSET_SWAP_DIRECTED_NONCE_V2]) {
      const directedOnly = await servingOnly([version])
      expect(directedOnly.card!.markets.some((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)).toBe(true)
      expect(directedOnly.cardOmitted.join(' ')).not.toContain('asset RFQ markets are omitted')
    }
    // An operator list written before the directed covenant, as the old example config shipped it.
    const legacyList = await servingOnly([
      ...RFQ_CONTRACT_VERSIONS.filter((version) => !version.startsWith('asset-swap-')),
      'asset-swap-v2',
      'asset-swap-v3',
    ])
    expect(legacyList.card!.markets.some((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)).toBe(false)
    expect(legacyList.cardOmitted.join(' ')).toContain('asset RFQ markets are omitted')
  })

  it('publishes a two-asset market only with nonce RFQs enabled', async () => {
    const market = {
      base: GUCCI,
      quote: ASSET,
      baseDecimals: 6,
      quoteDecimals: 6,
      feedUrl: 'https://feed.test/price',
      pricePath: '/price',
      feeBps: 25,
      sellBase: { min: 1n, max: 100n },
      buyBase: { min: 2n, max: 200n },
      carrierMode: 'priced',
    }
    const read = async (version: string, relayUrl: string | null = 'wss://relay.example') =>
      (
        await getCard(
          makeDeps({
            assetMarkets: [market],
            assetRfqMarkets: [{ ...market, symbol: 'GUCCIASSET', buyBase: { min: 0n, max: 0n } }],
            offerMarkets: [{ a: GUCCI, b: ASSET }],
            relayUrl,
            cardRelays: ['wss://hint.example'],
            rfqContractVersions: [...RFQ_CONTRACT_VERSIONS.filter((v) => !v.startsWith('asset-swap-')), version],
          }),
        )
      ).body
    const off = await read(RFQ_ASSET_SWAP_DIRECTED)
    expect(off.card!.markets.some((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)).toBe(false)
    expect(off.cardOmitted.join(' ')).toContain(RFQ_ASSET_SWAP_DIRECTED_NONCE)
    const hintOnly = await read(RFQ_ASSET_SWAP_DIRECTED_NONCE, null)
    expect(hintOnly.card!.markets.some((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)).toBe(false)
    expect(hintOnly.cardOmitted.join(' ')).toContain('relay.url is not set')
    const singleKey = await read(RFQ_ASSET_SWAP_DIRECTED_NONCE_V2)
    expect(singleKey.card!.markets.some((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)).toBe(true)
    const on = await read(RFQ_ASSET_SWAP_DIRECTED_NONCE)
    expect(validateCard(on.card).ok).toBe(true)
    expect(cardErrors(on.card!, 'mutinynet')).toEqual([])
    const advertised = on.card!.markets.find((m) => quoteId(m) === `arkade:mutinynet/asset:${ASSET}`)
    expect(advertised).toMatchObject({
      base_asset: { id: `arkade:mutinynet/asset:${GUCCI}` },
      max_base_amount: '0',
      max_quote_amount: '100',
    })
    expect(advertised!.charges_delivered_carrier).toBeUndefined()
  })

  /**
   * The mutinynet report: every BTC corridor served, one asset market saved with
   * every bound blank, and no OFFER_MARKETS — so the card used to die whole.
   */
  it('publishes the three BTC corridors without advertising an unserved saved asset market', async () => {
    const { status, body } = await getCard(
      makeDeps({
        offerFill: { min: 0n, max: 0n },
        assetMarkets: [
          {
            base: null,
            quote: GUCCI,
            baseDecimals: 8,
            quoteDecimals: 6,
            feedUrl: 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT',
            pricePath: '/price',
            toleranceBps: 10,
            feeBps: 5,
          },
        ],
      }),
    )
    expect(status).toBe(200)
    expect(body.cardError).toBeNull()
    expect(body.card).not.toBeNull()
    expect(body.card!.markets.map(quoteId)).toEqual([BOLT11_BTC, ONCHAIN_BTC])
    for (const market of body.card!.markets) {
      expect([market.min_quote_amount, market.max_quote_amount]).toEqual(['1000', '50000'])
    }
    const [lightning, onchain] = body.card!.markets
    expect([lightning!.min_base_amount, lightning!.max_base_amount]).toEqual(['1000', '50000'])
    expect([onchain!.min_base_amount, onchain!.max_base_amount]).toEqual(['0', '0'])
    expect(verifyCardSig(body.card!)).toBe(true)
    expect(body.cardOmitted).toEqual([])
    expect(JSON.stringify(body.card)).not.toContain(GUCCI)
  })

  it('reports a served ERC20 corridor the card cannot name', async () => {
    const { body } = await getCard(
      makeDeps({ evmCorridors: [{ corridor: 'arkade:BTC->ethereum:0xdac1', enabled: true }] }),
    )
    expect(body.cardOmitted).toHaveLength(1)
    expect(body.cardOmitted[0]).toContain('arkade:BTC->ethereum:0xdac1')
    // And absent from the card: it would take the Lightning markets with it.
    expect(JSON.stringify(body.card)).not.toContain('ethereum')
  })

  it('says nothing about a disabled ERC20 corridor, which is not served either', async () => {
    const { body } = await getCard(
      makeDeps({ evmCorridors: [{ corridor: 'arkade:BTC->ethereum:0xdac1', enabled: false }] }),
    )
    expect(body.cardOmitted).toEqual([])
  })

  // `replacePolicy` rewrites `policy` from EVERY stored override, so a pending knob lands there on a LIVE flip.
  it('advertises the bounds the corridor enforces, not a pending override', async () => {
    const { body } = await getCard(
      makeDeps({ livePolicy: { corridorLimits: allCorridors({ minSats: 1_000, maxSats: 500_000 }) } }),
    )
    expect(body.cardError).toBeNull()
    for (const market of body.card!.markets) {
      expect([market.min_quote_amount, market.max_quote_amount]).toEqual(['1000', '50000'])
    }
    const lightning = body.card!.markets.find((m) => quoteId(m) === BOLT11_BTC)!
    expect([lightning.min_base_amount, lightning.max_base_amount]).toEqual(['1000', '50000'])
  })

  it('advertises no corridor a pending toggle would have switched on', async () => {
    const { body } = await getCard(
      makeDeps({ lnSendEnabled: false, livePolicy: { corridorEnabled: allCorridors(true) } }),
    )
    expect(body.card!.markets.find((m) => quoteId(m) === BOLT11_BTC)).toMatchObject({ max_quote_amount: '0' })
  })

  it('still follows the LIVE policy for a field `rebuild` really does re-read', async () => {
    const { body } = await getCard(
      makeDeps({ livePolicy: { evmCorridors: [{ corridor: 'arkade:BTC->ethereum:0xdac1', enabled: true }] } }),
    )
    expect(body.cardOmitted).toHaveLength(1)
    expect(body.cardOmitted[0]).toContain('arkade:BTC->ethereum:0xdac1')
  })

  it('adds SOLVER_CARD_RELAYS beyond RELAY_URL, exactly as `cli card` does', async () => {
    const { body } = await getCard(makeDeps({ cardRelays: ['wss://second.example', 'wss://third.example'] }))
    expect(body.card?.transports.nostr.relays).toEqual([
      'wss://relay.example',
      'wss://second.example',
      'wss://third.example',
    ])
  })

  it('advertises every active relay before the card-only relays', async () => {
    const { body } = await getCard(
      makeDeps({ relayUrls: ['wss://relay.example', 'wss://second.example'], cardRelays: ['wss://third.example'] }),
    )
    expect(body.card?.transports.nostr.relays).toEqual([
      'wss://relay.example',
      'wss://second.example',
      'wss://third.example',
    ])
  })

  it('strips credentials from a relay URL before advertising it', async () => {
    const { body } = await getCard(makeDeps({ cardRelays: ['wss://user:pw@second.example/nostr?token=secret'] }))
    expect(body.card?.transports.nostr.relays).toEqual(['wss://relay.example', 'wss://second.example/nostr'])
  })

  /**
   * AN UNBUILDABLE CARD MUST NOT BLANK THE PAGE.
   *
   * The same rule the rest of this console runs on. The rest of the answer
   * is still worth showing, and 500-ing over an unset environment variable is
   * the failure the console exists to end.
   */
  it('reports why a card could not be built instead of failing the request', async () => {
    const { status, body } = await getCard(makeDeps({ solverName: null }))
    expect(status).toBe(200)
    expect(body.card).toBeNull()
    expect(body.cardError).toContain('name is not set')
  })

  // An unset SOLVER_NAME reaches the card's own /^[a-z0-9-]+$/ rule as the
  // string "undefined", which matches — so without an explicit guard this
  // route would hand out a perfectly valid card named `undefined`.
  it('never files a card called `undefined`', async () => {
    const { body } = await getCard(makeDeps({ solverName: null }))
    expect(body.card?.name).not.toBe('undefined')
  })

  // This used to assert a refusal, because the card hardcoded the Lightning
  // SEND market and had nothing else to say. Now the card describes whatever
  // is served, so disabling one direction narrows the listing instead of
  // withdrawing it — a deployment doing onchain work was previously invisible
  // to discovery for a reason that had nothing to do with onchain.
  it('narrows the listing rather than withdrawing it when a direction is disabled', async () => {
    const { body } = await getCard(makeDeps({ lnSendEnabled: false }))
    expect(body.cardError).toBeNull()
    const markets = body.card!.markets as Record<string, unknown>[]
    const lightning = markets.find((m) => quoteId(m) === BOLT11_BTC)!
    // The arkade-SENDING direction is off, so the quote side is disabled...
    expect(lightning).toMatchObject({ min_quote_amount: '0', max_quote_amount: '0' })
    // ...while the receiving direction it still serves keeps its bounds.
    expect(lightning).toMatchObject({ min_base_amount: '1000', max_base_amount: '50000' })
    // And the onchain market it also serves is now listed at all.
    expect(markets.map(quoteId)).toContain(ONCHAIN_BTC)
  })

  it('still refuses when the deployment serves nothing at all', async () => {
    // The honest refusal survives: silence beats a card promising markets that
    // will refuse every request.
    const { body } = await getCard(makeDeps({ allDisabled: true }))
    expect(body.card).toBeNull()
    expect(body.cardError).toContain('no corridor is enabled')
  })

  it('turns the empty-card refusal into a withdrawal for the publisher, but keeps other refusals', async () => {
    const empty = (makeDeps({ allDisabled: true }) as unknown as { services: CardSource }).services
    await expect(publishableDeploymentCard(empty)).resolves.toBeNull()
    const unnamed = (makeDeps({ solverName: null }) as unknown as { services: CardSource }).services
    await expect(publishableDeploymentCard(unnamed)).rejects.toThrow(/name is not set/)
  })

  it('withdraws when credential-bearing directional feeds leave no publishable last market', async () => {
    const configured = {
      base: null,
      quote: ASSET,
      baseDecimals: 8,
      quoteDecimals: 6,
      feedUrl: 'https://feed.test/price?apikey=shared-secret',
      pricePath: '/price',
      sellBaseFeedUrl: 'https://feed.test/sell?apikey=sell-secret',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: 'https://feed.test/buy?apikey=buy-secret',
      buyBasePricePath: '/buy',
      toleranceBps: 10,
      feeBps: 25,
      sellBaseFeeFlat: 0n,
      buyBaseFeeFlat: 0n,
      sellBase: { min: 1n, max: 100n },
      buyBase: { min: 2n, max: 200n },
    }
    const source = (
      makeDeps({
        allDisabled: true,
        assetMarkets: [configured],
        assetRfqMarkets: [{ ...configured, symbol: 'ASSET' }],
      }) as unknown as { services: CardSource }
    ).services
    await expect(deploymentCard(source)).rejects.toThrow(/no corridor is enabled/)
    await expect(publishableDeploymentCard(source)).resolves.toBeNull()
  })

  // This used to assert a refusal, on the premise that the card could carry
  // `fee_bps` and nothing else. The schema has carried an optional `fee_flat`
  // per market since solver-registry#20, so refusing was declining to publish
  // over a limitation that did not exist — and it cost the deployment its
  // corridor listing, silently, for the whole time a flat fee was configured.
  it('publishes a card for a corridor charging a flat fee', async () => {
    const { body } = await getCard(makeDeps({ lnSendFlatSats: 50 }))
    expect(body.cardError).toBeNull()
    expect(body.card).not.toBeNull()
    expect(body.card!.markets[0]!.fee_flat).toBe('50')
  })

  it('answers with the card and its nostr publish state, and no second document', async () => {
    for (const deps of [makeDeps(), makeDeps({ nostrAdPublish: 'manual', adPublisher: publisher('manual') })]) {
      const { body } = await getCard(deps)
      expect(Object.keys(body).sort()).toEqual(['card', 'cardError', 'cardOmitted', 'publish'])
    }
  })

  it('reports no publisher as off rather than as a fault', async () => {
    const { body } = await getCard(makeDeps())
    expect(body.publish).toEqual({ mode: 'off', publisher: false, lastPublishedAt: null, lastError: null })
  })

  it('reports the publish mode when a publisher is present', async () => {
    const { body } = await getCard(makeDeps({ nostrAdPublish: 'manual', adPublisher: publisher('manual') }))
    expect(body.publish.mode).toBe('manual')
  })

  /**
   * THE MODE IS WHAT THE OPERATOR CONFIGURED, not what happens to be wired.
   *
   * `mode` was previously hardcoded to `off` whenever no publisher existed —
   * which is every mode today, since nothing constructs one yet. So an operator
   * who set `NOSTR_AD_PUBLISH=auto`, restarted, and opened the discovery panel
   * read "off" and would reasonably conclude the setting had not taken. That is
   * worse than reporting nothing: it looks like a bug in the very thing they
   * just configured.
   */
  it('reports the mode the operator configured, with nothing wired to publish', async () => {
    for (const mode of ['off', 'manual', 'auto'] as const) {
      const { body } = await getCard(makeDeps({ nostrAdPublish: mode }))
      expect(body.publish.mode).toBe(mode)
    }
  })

  /**
   * Two different facts, two different fields.
   *
   * "What did I configure" and "can anything actually publish right now" were
   * collapsed into one string, which is why reporting either one honestly was
   * impossible. Separated, both are true at once.
   */
  it('separates the configured mode from whether anything can publish', async () => {
    const { body } = await getCard(makeDeps({ nostrAdPublish: 'auto' }))
    expect(body.publish).toEqual({ mode: 'auto', publisher: false, lastPublishedAt: null, lastError: null })

    const { body: wired } = await getCard(makeDeps({ nostrAdPublish: 'auto', adPublisher: publisher('auto') }))
    expect(wired.publish).toEqual({ mode: 'auto', publisher: true, lastPublishedAt: null, lastError: null })
  })

  /**
   * `publisher` and the `no_publisher` refusal are the same fact, so they must
   * never disagree — a panel saying a publisher exists while the button it
   * enables answers 409 `no_publisher` is the same class of lie this fix is
   * removing, one layer down.
   */
  it('agrees with what post-ad actually does about a missing publisher', async () => {
    const missing = makeDeps({ nostrAdPublish: 'auto' })
    expect((await getCard(missing)).body.publish.publisher).toBe(false)
    expect((await postAd(missing)).body['error']).toBe('no_publisher')

    const wired = makeDeps({ nostrAdPublish: 'auto', adPublisher: publisher('auto') })
    expect((await getCard(wired)).body.publish.publisher).toBe(true)
    expect((await postAd(wired)).body['error']).toBeUndefined()
  })

  it('refuses to publish without SOLVER_NAME, and says why in the publish state', async () => {
    const deps = makeDeps({ nostrAdPublish: 'manual', solverName: null }) as {
      services: CardSource
      adPublisher?: AdPublisher
    }
    const publish = vi.fn(async () => {})
    deps.adPublisher = publisher('manual', publish, () => deploymentCard(deps.services))

    const posted = await postAd(deps as never)
    expect(posted.status).toBe(409)
    expect(String(posted.body['detail'])).toContain('name is not set')
    expect(publish).not.toHaveBeenCalled()
    const { status, body } = await getCard(deps as never)
    expect(status).toBe(200)
    expect(body.publish.lastError).toContain('name is not set')
  })
})

describe('POST /api/actions/post-ad', () => {
  /**
   * The route the `/api/actions/:name` wildcard would swallow.
   *
   * Registered before the actions route for exactly this reason. A 404 here
   * with `unknown_action` means the ordering in `buildAdminApp` was changed and
   * every post-ad request is now being handed to the ACTIONS table.
   */
  it('is not swallowed by the /api/actions/:name wildcard', async () => {
    const publish = vi.fn(async () => {})
    const { status, body } = await postAd(
      makeDeps({ nostrAdPublish: 'manual', adPublisher: publisher('manual', publish) }),
    )
    expect(body['error']).not.toBe('unknown_action')
    expect(status).toBe(200)
    expect(body['ok']).toBe(true)
    expect(publish).toHaveBeenCalledTimes(1)
  })

  /**
   * `off` REFUSES `post now`.
   *
   * The setting would otherwise be advisory: an operator who configured this
   * solver not to touch Nostr would have no guarantee, because one button in a
   * console anyone behind the proxy can reach would undo it. 409 rather than
   * 500 — refusing a request that conflicts with policy is a correct answer,
   * not a fault.
   */
  it('refuses to post when the operator configured off, and publishes nothing', async () => {
    const publish = vi.fn(async () => {})
    const { status, body } = await postAd(makeDeps({ adPublisher: publisher('off', publish) }))
    expect(status).toBe(409)
    expect(body['error']).toBe('refused')
    expect(String(body['detail'])).toMatch(/off/i)
    expect(publish).not.toHaveBeenCalled()
  })

  it('answers 409 rather than 500 when this mode has no publisher at all', async () => {
    // `auto`, not the default `off`: the policy refusal now answers first, so a
    // deployment configured off would never reach the missing-publisher case.
    const { status, body } = await postAd(makeDeps({ nostrAdPublish: 'auto' }))
    expect(status).toBe(409)
    expect(body['error']).toBe('no_publisher')
    expect(body['detail']).toBe('no ad publisher is wired')
  })

  it('blames the missing relay connection only in a mode that has none', async () => {
    const serve = { ...(makeDeps({ nostrAdPublish: 'auto' }) as object), mode: 'serve' } as never
    expect((await postAd(serve)).body['detail']).toBe('serve mode has no relay connection to publish on')
  })

  /** A relay outage is reported, never fatal — advertising is not on the money path. */
  it('reports a failed publish as a refusal and keeps the reason', async () => {
    const publish = vi.fn(async () => {
      throw new Error('relay down')
    })
    const p = publisher('auto', publish)
    const { status, body } = await postAd(makeDeps({ nostrAdPublish: 'auto', adPublisher: p }))
    expect(status).toBe(409)
    expect(String(body['detail'])).toContain('relay down')
    expect(p.state().lastError).toContain('relay down')
    expect(p.state().lastPublishedAt).toBeNull()
  })

  /**
   * THE `off` REFUSAL IS THE ROUTE'S OWN, not a courtesy the publisher extends.
   *
   * Before this, what the console REPORTED came from config while what the route
   * REFUSED on came from `AdPublisher.opts.mode`. The two agree only because
   * nothing constructs a publisher yet; the first wiring that passes anything
   * else makes `NOSTR_AD_PUBLISH=off` advisory again — the same class of bug as
   * reporting a mode nobody configured, one level down. So the route checks the
   * configured value itself, and this test makes that load-bearing by handing it
   * a publisher that would happily have published.
   */
  it('refuses on the CONFIGURED mode even when the publisher would allow it', async () => {
    const publish = vi.fn(async () => {})
    const { status, body } = await postAd(
      makeDeps({ nostrAdPublish: 'off', adPublisher: publisher('manual', publish) }),
    )
    expect(status).toBe(409)
    expect(body['error']).toBe('refused')
    expect(String(body['detail'])).toMatch(/off/i)
    // The decisive assertion: a `manual` publisher would have published, so
    // nothing but the route's own config check can have stopped this.
    expect(publish).not.toHaveBeenCalled()
  })

  /**
   * Policy is answered BEFORE wiring: `off` with no publisher is a refusal on
   * the operator's own terms, not a report that the plumbing is missing. An
   * absence must never mask a policy the operator set.
   */
  it('answers the policy refusal ahead of the missing-publisher one', async () => {
    const { body } = await postAd(makeDeps({ nostrAdPublish: 'off' }))
    expect(body['error']).toBe('refused')
  })
})

/**
 * `actions.ts` states the rule — "Everything is audited, including failures" —
 * and this is the only outward-facing, network-touching action on the port. An
 * operator who clicks `post now` and is refused must be able to find that in
 * the console's own audit view, exactly as they can find a refund that threw.
 */
describe('POST /api/actions/post-ad — audit', () => {
  it('records a successful publish', async () => {
    const audit: Record<string, unknown>[] = []
    await postAd(makeDeps({ nostrAdPublish: 'manual', adPublisher: publisher('manual'), audit }))
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'post-ad', outcome: 'ok', target: null })
  })

  it('records a policy refusal, which is the row an operator most needs', async () => {
    const audit: Record<string, unknown>[] = []
    await postAd(makeDeps({ nostrAdPublish: 'off', adPublisher: publisher('manual'), audit }))
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'post-ad', outcome: 'error' })
    expect(String(audit[0]?.['detail'])).toMatch(/off/i)
  })

  it('records a failed publish, with the relay error as the detail', async () => {
    const audit: Record<string, unknown>[] = []
    const publish = vi.fn(async () => {
      throw new Error('relay down')
    })
    await postAd(makeDeps({ nostrAdPublish: 'auto', adPublisher: publisher('auto', publish), audit }))
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'post-ad', outcome: 'error' })
    expect(String(audit[0]?.['detail'])).toContain('relay down')
  })

  it('records an attempt that found no publisher wired', async () => {
    const audit: Record<string, unknown>[] = []
    await postAd(makeDeps({ nostrAdPublish: 'auto', audit }))
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'post-ad', outcome: 'error' })
  })
})

/** Read from source: `app.js` has no exports and there is no DOM here. */
describe('the discovery screen', () => {
  it('renders the omitted corridors, or the console shows less than the API knows', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../packages/solver-app/src/admin/static/app.js', import.meta.url)),
      'utf8',
    )
    const start = source.indexOf('const discoveryView = () => {')
    const end = source.indexOf("h('h2', 'nostr')", start)
    expect(start, 'discoveryView is gone from app.js').toBeGreaterThan(-1)
    const panel = end === -1 ? source.slice(start) : source.slice(start, end)
    expect(panel).toContain('d.cardOmitted')
    // Outside the cardError ternary: true whether or not this card built.
    expect(panel.indexOf('d.cardOmitted')).toBeLessThan(panel.indexOf('d.cardError'))
  })
})

describe('deploymentCard', () => {
  const sourceOf = (deps: ReturnType<typeof makeDeps>) => (deps as { services: CardSource }).services

  it('names the card from its argument before SOLVER_NAME', async () => {
    const card = await deploymentCard(sourceOf(makeDeps()), 'other-solver')
    expect(card.name).toBe('other-solver')
    expect(verifyCardSig(card)).toBe(true)
  })

  it('omits a direction with no enabled version', async () => {
    const source = sourceOf(
      makeDeps({
        rfqContractVersions: RFQ_CONTRACT_VERSIONS.filter(
          (version) => version !== RFQ_LIGHTNING_SEND_V2 && version !== RFQ_UNIFIED_HTLC_V1,
        ),
      }),
    )
    const card = await deploymentCard(source)
    const lightning = card.markets.find((market) =>
      String((market.quote_asset as { id?: unknown }).id).includes('bolt11:'),
    )
    expect(lightning?.max_quote_amount).toBe('0')
    expect(cardOmissions(source)).toEqual([
      'arkade:BTC->lightning:BTC is enabled but omitted: no supported version in rfq.contractVersions (unified-htlc-v1, lightning-send-v2)',
    ])
  })

  it('advertises every unified-only direction on public and inline cards', async () => {
    const source = sourceOf(makeDeps({ rfqContractVersions: [RFQ_UNIFIED_HTLC_V1] }))
    const arkade = 'arkade:mutinynet/slip44:1'
    const lightning = 'bolt11:mutinynet/slip44:1'
    const pairs = [`${arkade}->${lightning}`, `${lightning}->${arkade}`, `${arkade}->bitcoin:mutinynet/slip44:1`]
    for (const options of [{}, { includeEvm: true }]) {
      const card = await deploymentCard(source, undefined, options)
      expect(verifyCardSig(card)).toBe(true)
      expect(validateCard(card).ok).toBe(true)
      expect(openRfqPairs(card)).toEqual(pairs)
    }
    expect(cardOmissions(source)).toEqual([])
  })

  it('reports omitted asset RFQ markets only when there are some to omit', () => {
    const notes = (assetRfqMarkets: unknown[]) =>
      cardOmissions(sourceOf(makeDeps({ rfqContractVersions: ['lightning-send-v2'], assetRfqMarkets }))).join(' ')
    expect(notes([])).not.toContain('asset RFQ markets')
    expect(notes([{ base: null, quote: ASSET, symbol: 'ASSET' }])).toContain('asset RFQ markets are omitted')
  })
})
