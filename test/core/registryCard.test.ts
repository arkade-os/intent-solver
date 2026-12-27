import { describe, expect, it } from 'vitest'
import { FREE } from '@arkade-os/solver-core/core/corridorPolicy.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  assetCardMarkets,
  buildSolverCard,
  canonicalCardJson,
  cardDigest,
  cardPointer,
  publishableAssetMarkets,
  signSolverCard,
  unpublishableCorridors,
  verifyCardSig,
  type AssetCardMarket,
  type SolverCardInputs,
} from '@arkade-os/solver-core/core/registryCard.js'
import { DEFAULT_SERVING, type AssetMarketPricingView } from '@arkade-os/solver-core/core/assetMarketConfig.js'

// BIP340 test vector 1 — the same key the registry's own fixtures sign with,
// so a cross-repo canonicalization skew shows up as a verification failure
// here rather than in registry CI.
const SECRET = hexToBytes('B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF'.toLowerCase())
const PUBKEY = 'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659'

const sign = (digest: Uint8Array): Promise<Uint8Array> => Promise.resolve(schnorr.sign(digest, SECRET))

const ARKADE_BTC = 'arkade:mutinynet/slip44:1'
const BOLT11_BTC = 'bolt11:mutinynet/slip44:1'
const ONCHAIN_BTC = 'bitcoin:mutinynet/slip44:1'

const inputs = (over: Partial<SolverCardInputs> = {}): SolverCardInputs => ({
  name: 'test-solver',
  network: 'mutinynet',
  discoveryPubkey: PUBKEY,
  relays: ['wss://relay.example.com'],
  corridors: {
    'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50000 }, fee: FREE },
  },
  ...over,
})

const quoteIds = (card: { markets: Array<Record<string, unknown>> }): unknown[] =>
  card.markets.map((m) => (m.quote_asset as Record<string, unknown>).id)

describe('buildSolverCard', () => {
  it('publishes rendezvous under the v0 transport map, never the retired top-level relays', () => {
    // The registry schema is additionalProperties:false and dropped the
    // top-level `relays` in favour of `transports.nostr.relays`, so a card
    // still carrying the old field is rejected outright rather than merged.
    const card = buildSolverCard(inputs())
    expect(card.transports).toEqual({ nostr: { relays: ['wss://relay.example.com'] } })
    // Mirrors the schema's additionalProperties:false — an unknown key here is
    // a rejected listing, so the whole key set is pinned, not just `relays`.
    expect(Object.keys(card).sort()).toEqual(['discovery_pubkey', 'markets', 'name', 'transports', 'version'])
  })

  it('emits the send-leg corridor market: quote side enabled, base side disabled', () => {
    const card = buildSolverCard(inputs())
    expect(card.markets).toHaveLength(1)
    const market = card.markets[0]!
    expect(market.base_asset).toEqual({ id: ARKADE_BTC, name: 'Bitcoin', ticker: 'BTC', decimals: 8 })
    expect(market.quote_asset).toEqual({ id: BOLT11_BTC, name: 'Bitcoin', ticker: 'BTC', decimals: 8 })
    for (const retired of ['pair', 'base_corridor', 'quote_corridor']) {
      expect(retired in market).toBe(false)
    }
    // Same-asset market: the registry REJECTS feed fields, not just ignores them.
    expect('price_feed' in market).toBe(false)
    expect('price_feed_schema' in market).toBe(false)
    expect('price_decimals' in market).toBe(false)
    // Receive leg is not built: the maker cannot receive the arkade side.
    expect(market.min_base_amount).toBe('0')
    expect(market.max_base_amount).toBe('0')
    // The maker receives Lightning within the service's live limits.
    expect(market.min_quote_amount).toBe('1000')
    expect(market.max_quote_amount).toBe('50000')
  })

  it('dedupes relays and enforces the wss scheme and the registry bound', () => {
    const card = buildSolverCard(inputs({ relays: ['wss://a.example', 'wss://a.example', 'wss://b.example'] }))
    expect(card.transports).toEqual({ nostr: { relays: ['wss://a.example', 'wss://b.example'] } })
    expect(() => buildSolverCard(inputs({ relays: [] }))).toThrow(/at least one wss/)
    expect(() => buildSolverCard(inputs({ relays: ['https://a.example'] }))).toThrow(/wss/)
    expect(() =>
      buildSolverCard(inputs({ relays: Array.from({ length: 9 }, (_, i) => `wss://r${i}.example`) })),
    ).toThrow(/at most 8/)
  })

  it('rejects a name the registry filename rule would reject', () => {
    expect(() => buildSolverCard(inputs({ name: 'Bad Name' }))).toThrow(/name/)
    expect(() => buildSolverCard(inputs({ name: '' }))).toThrow(/name/)
  })

  it('pairs slip44:0 with mainnet and slip44:1 with every testnet', () => {
    const corridors = {
      'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: FREE },
      'arkade:BTC->onchain:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: FREE },
    }
    const mainnet = buildSolverCard(inputs({ network: 'bitcoin', corridors }))
    expect(quoteIds(mainnet)).toEqual(['bolt11:bitcoin/slip44:0', 'bitcoin:bitcoin/slip44:0'])
    expect((mainnet.markets[0]!.base_asset as Record<string, unknown>).id).toBe('arkade:bitcoin/slip44:0')
    for (const network of ['signet', 'mutinynet', 'regtest'] as const) {
      const card = buildSolverCard(inputs({ network, corridors }))
      expect(quoteIds(card)).toEqual([`bolt11:${network}/slip44:1`, `bitcoin:${network}/slip44:1`])
    }
  })

  it('names the card`s own network in every id, and refuses one it cannot', () => {
    const card = buildSolverCard(inputs({ network: 'regtest', assetMarkets: [market()] }))
    for (const m of card.markets) {
      for (const side of ['base_asset', 'quote_asset'] as const) {
        expect((m[side] as Record<string, unknown>).id).toContain(':regtest/')
      }
    }
    expect(() => buildSolverCard(inputs({ network: 'mainnet' as never }))).toThrow(/known Arkade network/)
  })

  it('puts the arkade leg on the base side, which the registry requires', () => {
    const card = buildSolverCard(
      inputs({
        corridors: {
          'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: FREE },
          'arkade:BTC->onchain:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: FREE },
        },
      }),
    )
    for (const m of card.markets) {
      expect((m.base_asset as Record<string, unknown>).id).toBe(ARKADE_BTC)
      expect((m.quote_asset as Record<string, unknown>).id).not.toBe(ARKADE_BTC)
    }
  })

  it('does not publish an emulator pubkey — that is a property of the network, not of a solver', () => {
    // The co-signer key is the same for everyone on a network, so the SDK
    // pins it per network and a per-solver copy could only ever disagree with
    // the others. The registry schema declares `emulator_pubkey` optional and
    // never requires it, so dropping it still validates.
    const card = buildSolverCard(inputs())
    expect('emulator_pubkey' in card).toBe(false)
    // It must not survive into the signed bytes either: the digest is taken
    // over the canonical JSON, so a stray field would change what is signed.
    expect(canonicalCardJson(card)).not.toContain('emulator_pubkey')
  })

  it('maps a Lightning-send-only deployment onto the quote side alone', () => {
    // Deliberately NOT byte-compatible with a card filed before CAIP-19 ids:
    // every card signed under the old shape has to be re-issued. Pinned here is
    // the bounds mapping, which the id change must not disturb.
    const card = buildSolverCard(inputs())
    expect(card.markets).toHaveLength(1)
    expect(card.markets[0]).toMatchObject({
      min_base_amount: '0',
      max_base_amount: '0',
      min_quote_amount: '1000',
      max_quote_amount: '50000',
    })
    expect(quoteIds(card)).toEqual([BOLT11_BTC])
  })

  it('advertises the onchain market when that is what is served', () => {
    // The bug: a deployment serving onchain published a card describing
    // Lightning. Discovery is the one claim nobody can check against the
    // config, so it has to come from it.
    const card = buildSolverCard(
      inputs({
        corridors: { 'arkade:BTC->onchain:BTC': { limits: { minSats: 20_000, maxSats: 400_000 }, fee: FREE } },
      }),
    )
    expect(card.markets).toHaveLength(1)
    expect(card.markets[0]).toMatchObject({
      min_quote_amount: '20000',
      max_quote_amount: '400000',
    })
    expect(quoteIds(card)).toEqual([ONCHAIN_BTC])
  })

  it('carries each direction`s own bounds on its own side', () => {
    // Bounds describe what the maker RECEIVES, so the arkade-receiving corridor
    // sets the BASE side and the arkade-sending one sets the QUOTE side. Getting
    // this backwards advertises each direction's limits as the other's.
    const card = buildSolverCard(
      inputs({
        corridors: {
          'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: FREE },
          'lightning:BTC->arkade:BTC': { limits: { minSats: 3000, maxSats: 90_000 }, fee: FREE },
        },
      }),
    )
    expect(card.markets[0]).toMatchObject({
      min_quote_amount: '1000',
      max_quote_amount: '50000',
      min_base_amount: '3000',
      max_base_amount: '90000',
    })
  })

  it('publishes both markets when both are served, in a stable order', () => {
    const card = buildSolverCard(
      inputs({
        corridors: {
          'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: FREE },
          'arkade:BTC->onchain:BTC': { limits: { minSats: 5000, maxSats: 60_000 }, fee: FREE },
        },
      }),
    )
    expect(quoteIds(card)).toEqual([BOLT11_BTC, ONCHAIN_BTC])
    // The onchain market is served one way only, so its base side is disabled
    // rather than the market being dropped.
    expect(card.markets[1]).toMatchObject({ min_quote_amount: '5000', min_base_amount: '0', max_base_amount: '0' })
  })

  it('gives each market its OWN fees, not another corridor`s', () => {
    // The bug this test exists for: the card took a single fee from the
    // Lightning corridors and stamped it on every market. An onchain corridor
    // typically carries a flat charge for miner fees that Lightning does not,
    // so the onchain market advertised no flat fee, the taker got a quote that
    // included one, and the card described a swap nobody was offered.
    const card = buildSolverCard(
      inputs({
        corridors: {
          'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: { bps: 10, flatSats: 0 } },
          'arkade:BTC->onchain:BTC': { limits: { minSats: 20_000, maxSats: 400_000 }, fee: { bps: 25, flatSats: 900 } },
        },
      }),
    )
    const [lightning, onchain] = card.markets
    expect(quoteIds(card)).toEqual([BOLT11_BTC, ONCHAIN_BTC])
    expect(lightning).toMatchObject({ fee_bps: 10 })
    expect(lightning).not.toHaveProperty('fee_flat')
    expect(onchain).toMatchObject({ fee_bps: 25, fee_flat: '900' })
  })

  it('takes the higher of a market`s two directions, since one entry stands for both', () => {
    // Overstating is the safe direction: a taker who was quoted less than the
    // card said is not harmed, one quoted more was misled.
    const card = buildSolverCard(
      inputs({
        corridors: {
          'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: { bps: 10, flatSats: 0 } },
          'lightning:BTC->arkade:BTC': { limits: { minSats: 1000, maxSats: 50_000 }, fee: { bps: 40, flatSats: 7 } },
        },
      }),
    )
    expect(card.markets[0]).toMatchObject({ fee_bps: 40, fee_flat: '7' })
  })

  it('refuses to publish a card for a deployment serving nothing', () => {
    // Silence beats a card claiming markets that will refuse every request.
    expect(() => buildSolverCard(inputs({ corridors: {} }))).toThrow(/no corridor is enabled/)
  })

  it('rejects limits and fees the schema amount rules would reject', () => {
    const withLimits = (limits: { minSats: number; maxSats: number }) =>
      inputs({ corridors: { 'arkade:BTC->lightning:BTC': { limits, fee: FREE } } })
    expect(() => buildSolverCard(withLimits({ minSats: 0, maxSats: 5 }))).toThrow(/minSats/)
    expect(() => buildSolverCard(withLimits({ minSats: 1.5, maxSats: 5 }))).toThrow(/minSats/)
    expect(() => buildSolverCard(withLimits({ minSats: 5000, maxSats: 1000 }))).toThrow(/must be <= maxSats/)
    expect(() =>
      buildSolverCard(
        inputs({
          corridors: {
            'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50000 }, fee: { bps: -1, flatSats: 0 } },
          },
        }),
      ),
    ).toThrow(/fee_bps/)
    expect(() =>
      buildSolverCard(
        inputs({
          corridors: {
            'arkade:BTC->lightning:BTC': {
              limits: { minSats: 1000, maxSats: 50000 },
              fee: { bps: 10001, flatSats: 0 },
            },
          },
        }),
      ),
    ).toThrow(/fee_bps/)
    expect(() =>
      buildSolverCard(
        inputs({
          corridors: {
            'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50000 }, fee: { bps: 0, flatSats: -1 } },
          },
        }),
      ),
    ).toThrow(/fee_flat/)
    expect(() =>
      buildSolverCard(
        inputs({
          corridors: {
            'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50000 }, fee: { bps: 0, flatSats: 1.5 } },
          },
        }),
      ),
    ).toThrow(/fee_flat/)
  })

  it('publishes the flat fee as a decimal string, the registry amount convention', () => {
    // A string, unlike the bid's integer — the card follows the registry's
    // amount rules, and quote-asset units rather than the bid's from leg.
    const card = buildSolverCard(
      inputs({
        corridors: {
          'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50000 }, fee: { bps: 0, flatSats: 50 } },
        },
      }),
    )
    expect(card.markets[0]!.fee_flat).toBe('50')
  })

  it('omits fee_flat when the corridor charges none', () => {
    // Optional in the schema with absent meaning zero, so a deployment that
    // sets no flat fee publishes the card it published before the field
    // existed — and one that predates the registry schema change still
    // validates, since additionalProperties is false there.
    expect(
      'fee_flat' in
        buildSolverCard(
          inputs({
            corridors: {
              'arkade:BTC->lightning:BTC': { limits: { minSats: 1000, maxSats: 50000 }, fee: { bps: 0, flatSats: 0 } },
            },
          }),
        ).markets[0]!,
    ).toBe(false)
  })
})

const ASSET = `${'9c'.repeat(32)}0001`
const OTHER_ASSET = `${'4d'.repeat(32)}0002`

const market = (over: Partial<AssetCardMarket> = {}): AssetCardMarket => ({
  base: null,
  quote: ASSET,
  baseDecimals: 8,
  quoteDecimals: 6,
  feedUrl: 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT',
  pricePath: '/price',
  feeBps: 30,
  sellBaseFeeFlat: 0n,
  buyBaseFeeFlat: 0n,
  sellBase: { min: 1_000_000n, max: 500_000_000n },
  buyBase: { min: 10_000n, max: 2_000_000n },
  ...over,
})

describe('asset markets on the card', () => {
  it('names a market the three-corridor record cannot hold', () => {
    // The bug: served, not expressible in the corridor record, so unadvertised.
    const card = buildSolverCard(inputs({ assetMarkets: [market()] }))
    expect(card.markets).toHaveLength(2)
    const asset = card.markets[1]!
    expect(asset.base_asset).toEqual({ id: ARKADE_BTC, name: 'Bitcoin', ticker: 'BTC', decimals: 8 })
    expect(asset.quote_asset).toEqual({
      id: `arkade:mutinynet/asset:${ASSET}`,
      name: 'Arkade asset 9c9c9c9c',
      ticker: '9c9c9c9c',
      decimals: 6,
    })
    expect('base_corridor' in asset).toBe(false)
    expect('quote_corridor' in asset).toBe(false)
    expect('pair' in asset).toBe(false)
    expect(asset.fee_bps).toBe(30)
  })

  it('carries the feed a cross-asset market is required to publish', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market()] })).markets[1]!
    expect(asset.price_feed).toBe('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT')
    expect(asset.price_feed_schema).toEqual({ type: 'json', price_path: '/price' })
    expect(asset.price_decimals).toBe(2)
  })

  it('puts each direction`s bound on the side the maker receives', () => {
    // Getting this backwards advertises each direction's limits as the other's.
    const asset = buildSolverCard(inputs({ assetMarkets: [market()] })).markets[1]!
    expect(asset.min_quote_amount).toBe('1000000')
    expect(asset.max_quote_amount).toBe('500000000')
    expect(asset.min_base_amount).toBe('10000')
    expect(asset.max_base_amount).toBe('2000000')
  })

  it('publishes the quote-input flat fee in the registry fee_flat field', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market({ buyBaseFeeFlat: 1_000_000n })] })).markets[1]!
    expect(asset.fee_flat).toBe('1000000')
  })

  it('omits fee_flat when the quote-input fee is zero', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market()] })).markets[1]!
    expect('fee_flat' in asset).toBe(false)
  })

  /** Refused while `fee_flat`, quote-denominated both ways, was the only field. */
  it('publishes a base-input flat fee in base units, not converted', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market({ sellBaseFeeFlat: 330n })] })).markets[1]!
    expect(asset.solver_fee).toEqual({ base: { flat: '330' } })
    expect(asset.fee_flat).toBeUndefined()
  })

  it('keys each flat fee by the side deposited, and still emits fee_flat for older readers', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market({ sellBaseFeeFlat: 330n, buyBaseFeeFlat: 50n })] }))
      .markets[1]!
    expect(asset.solver_fee).toEqual({ base: { flat: '330' }, quote: { flat: '50' } })
    expect(asset.fee_flat).toBe('50')
  })

  it('refuses a directional spread out of range, by field name', () => {
    for (const bad of [10_001, -1, 12.5]) {
      expect(() => buildSolverCard(inputs({ assetMarkets: [market({ sellBaseFeeBps: bad })] }))).toThrow(
        /sell_base_fee_bps must be an integer/,
      )
      expect(() => buildSolverCard(inputs({ assetMarkets: [market({ buyBaseFeeBps: bad })] }))).toThrow(
        /buy_base_fee_bps must be an integer/,
      )
    }
  })

  it('publishes a spread per direction, and the widest as fee_bps', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market({ sellBaseFeeBps: 10, buyBaseFeeBps: 900 })] }))
      .markets[1]!
    expect(asset.fee_bps).toBe(900)
    // BOTH stated though quote's 900 equals fee_bps — see solverFeeField.
    expect(asset.solver_fee).toEqual({ base: { bps: 10 }, quote: { bps: 900 } })
  })

  it('widens fee_bps for one override, stating the inherited side too', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market({ buyBaseFeeBps: 900 })] })).markets[1]!
    expect(asset.fee_bps).toBe(900)
    expect(asset.solver_fee).toEqual({ base: { bps: 30 }, quote: { bps: 900 } })
  })

  // Mirrors solver-registry's `marketSolverFeeErrors`, the way the name and
  // relay rules above mirror their schema counterparts: a card that breaks it is
  // refused by the reducer, and nothing in THIS repo would otherwise notice.
  const registryRejects = (m: Record<string, unknown>): string | null => {
    const fee = m.solver_fee as { base?: { bps?: number }; quote?: { bps?: number } } | undefined
    const declared = [fee?.base?.bps, fee?.quote?.bps].filter((b): b is number => typeof b === 'number')
    if (declared.length === 0) return null
    const widest = Math.max(...declared)
    return m.fee_bps === widest ? null : `fee_bps ${String(m.fee_bps)} is not the widest declared ${widest}`
  }

  const SPREADS = [undefined, 0, 10, 30, 900] as const
  for (const sellBaseFeeBps of SPREADS) {
    for (const buyBaseFeeBps of SPREADS) {
      it(`emits a card the registry accepts for sell=${String(sellBaseFeeBps)} buy=${String(buyBaseFeeBps)}`, () => {
        const asset = buildSolverCard(inputs({ assetMarkets: [market({ sellBaseFeeBps, buyBaseFeeBps })] })).markets[1]!
        expect(registryRejects(asset)).toBeNull()
        const sell = sellBaseFeeBps ?? 30
        const buy = buyBaseFeeBps ?? 30
        expect(asset.fee_bps).toBe(Math.max(sell, buy))
        if (sell === buy) expect('solver_fee' in asset).toBe(false)
        else expect(asset.solver_fee).toEqual({ base: { bps: sell }, quote: { bps: buy } })
      })
    }
  }

  it('publishes the card it always did when both directions price the same', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market({ sellBaseFeeBps: 30, buyBaseFeeBps: 30 })] }))
      .markets[1]!
    expect('solver_fee' in asset).toBe(false)
    expect(asset.fee_bps).toBe(30)
  })

  it('omits solver_fee entirely when neither side charges a flat fee', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market()] })).markets[1]!
    expect('solver_fee' in asset).toBe(false)
  })

  it('publishes the delivered-carrier charge, and omits it when not charging', () => {
    const charging = buildSolverCard(inputs({ assetMarkets: [market({ chargesDeliveredCarrier: true })] })).markets[1]!
    expect(charging.charges_delivered_carrier).toBe(true)
    expect('charges_delivered_carrier' in buildSolverCard(inputs({ assetMarkets: [market()] })).markets[1]!).toBe(false)
  })

  it('publishes an unserved direction as the schema`s disabled zero', () => {
    const asset = buildSolverCard(inputs({ assetMarkets: [market({ buyBase: { min: 0n, max: 0n } })] })).markets[1]!
    expect(asset.min_base_amount).toBe('0')
    expect(asset.max_base_amount).toBe('0')
    expect(asset.min_quote_amount).toBe('1000000')
  })

  it('is a whole card on its own, with no BTC corridor served', () => {
    const card = buildSolverCard(inputs({ corridors: {}, assetMarkets: [market()] }))
    expect(card.markets).toHaveLength(1)
    expect(quoteIds(card)).toEqual([`arkade:mutinynet/asset:${ASSET}`])
  })

  it('refuses a market whose price_decimals the schema cannot hold', () => {
    // 18 against BTC's 8 needs price_decimals -10; the registry bounds it at 0..18.
    expect(() => buildSolverCard(inputs({ assetMarkets: [market({ quoteDecimals: 18 })] }))).toThrow(/price_decimals/)
  })

  it.each([
    [false, 'v1', 2],
    [true, 'v1', 2],
    [true, 'old/../v1', 4],
    [false, 'old/%2E%2E//v1/.', 5],
  ] as const)(
    'reports the configured feed segment without exposing it (feedPublic=%s, prefix=%s)',
    (feedPublic, prefix, position) => {
      const segment = 'AbCdEf1234567890XyZ'
      const feedUrl = `https://feed.example/${prefix}/${segment}/price`
      let message = ''
      try {
        buildSolverCard(inputs({ assetMarkets: [market({ feedUrl, feedPublic })] }))
      } catch (error) {
        message = String(error)
      }
      expect(message).toContain(`path segment ${position} resembles a credential`)
      expect(message).not.toContain(segment)
      expect(message).not.toContain(feedUrl)
    },
  )

  it('refuses the parts of a market it cannot state honestly', () => {
    const refused: Array<[Partial<AssetCardMarket>, RegExp]> = [
      [{ quote: 'NOTHEX' }, /asset id/],
      [{ quote: null }, /must differ/],
      [{ base: ASSET, quote: ASSET }, /must differ/],
      [{ baseDecimals: 6 }, /BTC leg/],
      [{ quoteDecimals: 24 }, /in 0\.\.18/],
      [{ pricePath: '' }, /price_path/],
      [{ feedUrl: '' }, /price_feed/],
      [{ feedUrl: 'https://feed.example/price?apikey=s3cret' }, /credential/],
      [{ feedUrl: 'https://feed.example/latest.json?app_id=s3cret' }, /credential/],
      [{ feedUrl: 'https://feed.example/price?opaque=s3cret' }, /credential/],
      [{ feedUrl: 'https://feed.example/v1/secret-path-token/price' }, /credential/],
      [{ feeBps: 10_001 }, /fee_bps/],
      [{ sellBase: { min: 0n, max: 0n }, buyBase: { min: 0n, max: 0n } }, /neither side/],
      [{ sellBase: { min: 0n, max: 5n } }, /min/],
      [{ sellBase: { min: 9n, max: 5n } }, /max/],
    ]
    for (const [over, message] of refused) {
      expect(() => buildSolverCard(inputs({ assetMarkets: [market(over)] })), String(message)).toThrow(message)
    }
  })

  it('refuses two rows for one pair, which would publish two prices for it', () => {
    expect(() =>
      buildSolverCard(inputs({ assetMarkets: [market(), market({ baseDecimals: 8, feeBps: 10 })] })),
    ).toThrow(/twice/)
  })

  it('allows one-sided complementary rows for one pair, without changing the card shape', () => {
    const sell = market({
      buyBase: { min: 0n, max: 0n },
      buyBaseFeeFlat: 0n,
      feedUrl: 'https://feed.test/sell',
      pricePath: '/sell',
    })
    const buy = market({
      sellBase: { min: 0n, max: 0n },
      sellBaseFeeFlat: 0n,
      feedUrl: 'https://feed.test/buy',
      pricePath: '/buy',
    })
    const assets = buildSolverCard(inputs({ assetMarkets: [sell, buy] })).markets.slice(1)
    expect(assets).toHaveLength(2)
    expect(assets[0]).toMatchObject({
      price_feed: 'https://feed.test/sell',
      max_base_amount: '0',
      max_quote_amount: '500000000',
    })
    expect(assets[1]).toMatchObject({
      price_feed: 'https://feed.test/buy',
      max_base_amount: '2000000',
      max_quote_amount: '0',
    })
    expect(assets.every((asset) => !('price_feeds' in asset))).toBe(true)
  })

  it('refuses duplicate rows in one direction and complementary rows with swapped legs', () => {
    const sell = market({
      quoteDecimals: 8,
      buyBase: { min: 0n, max: 0n },
      sellBaseFeeFlat: 0n,
      buyBaseFeeFlat: 0n,
    })
    const buy = market({
      quoteDecimals: 8,
      sellBase: { min: 0n, max: 0n },
      sellBaseFeeFlat: 0n,
      buyBaseFeeFlat: 0n,
    })
    expect(() => buildSolverCard(inputs({ assetMarkets: [sell, sell] }))).toThrow(/twice/)
    expect(() =>
      buildSolverCard(
        inputs({
          assetMarkets: [
            sell,
            market({
              base: ASSET,
              quote: null,
              baseDecimals: 8,
              quoteDecimals: 8,
              sellBase: { min: 0n, max: 0n },
              sellBaseFeeFlat: 0n,
              buyBaseFeeFlat: 0n,
            }),
          ],
        }),
      ),
    ).toThrow(/twice/)
    expect(() => buildSolverCard(inputs({ assetMarkets: [sell, buy, sell] }))).toThrow(/twice/)
  })
})

describe('assetCardMarkets', () => {
  it('resolves the two things the store leaves open', () => {
    const [resolved] = assetCardMarkets(
      [
        {
          ...DEFAULT_SERVING,
          base: null,
          quote: ASSET,
          baseDecimals: 8,
          quoteDecimals: 6,
          feedUrl: 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT',
          pricePath: '',
          toleranceBps: 10,
          feeBps: 25,
          sellBaseFeeFlat: 330n,
          buyBaseFeeFlat: 1_000_000n,
        },
      ],
      { min: 5_000n, max: 900_000n },
    )
    expect(resolved).toMatchObject({
      pricePath: '/price',
      sellBaseFeeFlat: 330n,
      buyBaseFeeFlat: 1_000_000n,
      sellBase: { min: 5_000n, max: 900_000n },
      buyBase: { min: 5_000n, max: 900_000n },
    })
  })

  it('leaves a stated bound alone, on either side', () => {
    const [resolved] = assetCardMarkets(
      [
        {
          ...DEFAULT_SERVING,
          base: null,
          quote: ASSET,
          baseDecimals: 8,
          quoteDecimals: 6,
          feedUrl: 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT',
          pricePath: '/data/last',
          toleranceBps: 10,
          feeBps: 25,
          sellBaseFeeFlat: 330n,
          buyBaseFeeFlat: 1_000_000n,
          sellBase: { min: 1n, max: 2n },
          buyBase: { min: 3n, max: 4n },
        },
      ],
      { min: 5_000n, max: 900_000n },
    )
    expect(resolved).toMatchObject({
      pricePath: '/data/last',
      sellBaseFeeFlat: 330n,
      buyBaseFeeFlat: 1_000_000n,
      sellBase: { min: 1n, max: 2n },
      buyBase: { min: 3n, max: 4n },
    })
  })
})

describe('markets no card can carry', () => {
  it('drops the market that cannot be stated and keeps the ones that can', () => {
    const { publishable, omitted } = publishableAssetMarkets(
      [market({ quote: ASSET, sellBase: undefined, buyBase: undefined }), market({ quote: OTHER_ASSET })],
      'mutinynet',
    )
    expect(publishable).toHaveLength(1)
    expect(publishable[0]!.quote).toBe(OTHER_ASSET)
    expect(omitted).toHaveLength(1)
    expect(omitted[0]).toContain(ASSET)
    expect(omitted[0]).toContain('offers.minFillAmount')
    const card = buildSolverCard(inputs({ assetMarkets: publishable }))
    expect(quoteIds(card)).toEqual([BOLT11_BTC, `arkade:mutinynet/asset:${OTHER_ASSET}`])
  })

  it('says nothing when every market can be published', () => {
    const { publishable, omitted } = publishableAssetMarkets([market()], 'mutinynet')
    expect(publishable).toHaveLength(1)
    expect(omitted).toEqual([])
  })

  it('carries the builder`s own reason, whatever refused the market', () => {
    const { omitted } = publishableAssetMarkets([market({ feeBps: 10_001 })], 'mutinynet')
    expect(omitted[0]).toContain('fee_bps')
  })

  it('publishes a base-input fee rather than omitting the market', () => {
    const { publishable, omitted } = publishableAssetMarkets([market({ sellBaseFeeFlat: 330n })], 'mutinynet')
    expect(publishable).toHaveLength(1)
    expect(omitted).toEqual([])
  })

  it('keeps the first of a duplicated pair and reports the second', () => {
    const { publishable, omitted } = publishableAssetMarkets(
      [market({ feeBps: 30 }), market({ feeBps: 40 })],
      'mutinynet',
    )
    expect(publishable).toHaveLength(1)
    expect(publishable[0]!.feeBps).toBe(30)
    expect(omitted[0]).toContain('twice')
  })
})

describe('a bound with nothing to inherit', () => {
  const view = (over: Partial<AssetMarketPricingView> = {}): AssetMarketPricingView => ({
    ...DEFAULT_SERVING,
    base: null,
    quote: ASSET,
    baseDecimals: 8,
    quoteDecimals: 6,
    feedUrl: 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT',
    pricePath: '/price',
    toleranceBps: 10,
    feeBps: 25,
    sellBaseFeeFlat: 0n,
    buyBaseFeeFlat: 0n,
    ...over,
  })

  // The path production actually takes. Every other spread test builds an
  // AssetCardMarket by hand, so a field this bridge forgets to forward would
  // leave the feature a silent no-op with the whole suite green.
  it('carries the directional spread from the stored view through to the card', () => {
    const bounds = { min: 1_000_000n, max: 500_000_000n }
    const markets = assetCardMarkets([view({ sellBaseFeeBps: 10, buyBaseFeeBps: 900 })], bounds)
    expect(markets[0]!.sellBaseFeeBps).toBe(10)
    expect(markets[0]!.buyBaseFeeBps).toBe(900)
    const asset = buildSolverCard(inputs({ assetMarkets: markets })).markets[1]!
    expect(asset.fee_bps).toBe(900)
    expect(asset.solver_fee).toEqual({ base: { bps: 10 }, quote: { bps: 900 } })
  })

  it('uses the feed of the only open direction on the card', () => {
    const markets = assetCardMarkets(
      [
        view({
          sellBase: { min: 1n, max: 10n },
          buyBase: { min: 0n, max: 0n },
          sellBaseFeedUrl: 'https://feed.test/sell',
          sellBasePricePath: '/sell',
          buyBaseFeedUrl: 'https://feed.test/buy',
          buyBasePricePath: '/buy',
        }),
      ],
      { min: 0n, max: 0n },
    )
    expect(markets[0]).toMatchObject({
      feedUrl: 'https://feed.test/sell',
      pricePath: '/sell',
    })
    const asset = buildSolverCard(inputs({ assetMarkets: markets })).markets[1]!
    expect(asset.price_feed).toBe('https://feed.test/sell')
    expect(asset.price_feed_schema).toEqual({ type: 'json', price_path: '/sell' })
  })

  it('splits two open directions with different feeds into complementary one-sided rows', () => {
    const markets = assetCardMarkets(
      [
        view({
          sellBase: { min: 1n, max: 10n },
          buyBase: { min: 2n, max: 20n },
          sellBaseFeeBps: 10,
          buyBaseFeeBps: 900,
          sellBaseFeeFlat: 330n,
          buyBaseFeeFlat: 1_000_000n,
          sellBaseFeedUrl: 'https://feed.test/sell',
          sellBasePricePath: '/sell',
          buyBaseFeedUrl: 'https://feed.test/buy',
          buyBasePricePath: '/buy',
        }),
      ],
      { min: 0n, max: 0n },
    )
    expect(markets).toHaveLength(2)
    expect(markets[0]).toMatchObject({
      feedUrl: 'https://feed.test/sell',
      pricePath: '/sell',
      feeBps: 10,
      sellBaseFeeBps: 10,
      buyBaseFeeBps: 10,
      sellBaseFeeFlat: 330n,
      buyBaseFeeFlat: 0n,
      sellBase: { min: 1n, max: 10n },
      buyBase: { min: 0n, max: 0n },
    })
    expect(markets[1]).toMatchObject({
      feedUrl: 'https://feed.test/buy',
      pricePath: '/buy',
      feeBps: 900,
      sellBaseFeeBps: 900,
      buyBaseFeeBps: 900,
      sellBaseFeeFlat: 0n,
      buyBaseFeeFlat: 1_000_000n,
      sellBase: { min: 0n, max: 0n },
      buyBase: { min: 2n, max: 20n },
    })
    const assets = buildSolverCard(inputs({ assetMarkets: markets })).markets.slice(1)
    expect(assets.map((asset) => asset.price_feed)).toEqual(['https://feed.test/sell', 'https://feed.test/buy'])
  })

  it('names the asset of a BTC market by its symbol, and neither leg of a two-asset market', () => {
    const markets = assetCardMarkets(
      [view({ symbol: 'DEPIX' }), view({ base: OTHER_ASSET, baseDecimals: 6, symbol: 'PAIR' })],
      { min: 1n, max: 10n },
    )
    const [single, pair] = buildSolverCard(inputs({ assetMarkets: markets })).markets.slice(1)
    expect(single!.quote_asset).toEqual({
      id: `arkade:mutinynet/asset:${ASSET}`,
      name: 'DEPIX',
      ticker: 'DEPIX',
      decimals: 6,
    })
    expect(pair!.base_asset).toMatchObject({ name: 'Arkade asset 4d4d4d4d', ticker: '4d4d4d4d' })
    expect(pair!.quote_asset).toMatchObject({ name: 'Arkade asset 9c9c9c9c', ticker: '9c9c9c9c' })
  })

  it('uses the shared declaration for two JSON paths on a single URL', () => {
    const feedUrl = 'https://feed.test/price?venue=retail'
    const markets = assetCardMarkets(
      [view({ feedUrl, feedPublic: true, sellBasePricePath: '/sell', buyBasePricePath: '/buy' })],
      { min: 1n, max: 10n },
    )
    const assets = buildSolverCard(inputs({ assetMarkets: markets })).markets.slice(1)
    expect(assets.map((asset) => asset.price_feed)).toEqual([feedUrl, feedUrl])
    expect(assets.map((asset) => asset.price_feed_schema)).toEqual([
      { type: 'json', price_path: '/sell' },
      { type: 'json', price_path: '/buy' },
    ])
  })

  it('does not inherit a zeroed deployment-wide pair', () => {
    const [resolved] = assetCardMarkets([view()], { min: 0n, max: 0n })
    expect(resolved!.sellBase).toBeUndefined()
    expect(resolved!.buyBase).toBeUndefined()
  })

  it('names the amounts to set rather than a side the operator never closed', () => {
    const blank = assetCardMarkets([view()], { min: 0n, max: 0n })
    expect(() => buildSolverCard(inputs({ assetMarkets: blank }))).toThrow(/offers\.minFillAmount/)
    expect(() => buildSolverCard(inputs({ assetMarkets: blank }))).toThrow(/min\/max amounts in the console/)
    expect(() => buildSolverCard(inputs({ assetMarkets: blank }))).not.toThrow(/enables neither side/)
  })

  it('still says `enables neither side` when both sides were stated as zero', () => {
    const closed = assetCardMarkets([view({ sellBase: { min: 0n, max: 0n }, buyBase: { min: 0n, max: 0n } })], {
      min: 0n,
      max: 0n,
    })
    expect(() => buildSolverCard(inputs({ assetMarkets: closed }))).toThrow(/enables neither side/)
  })

  it('leaves a real deployment-wide pair inheriting as it did', () => {
    const [resolved] = assetCardMarkets([view()], { min: 5_000n, max: 900_000n })
    expect(resolved).toMatchObject({
      sellBase: { min: 5_000n, max: 900_000n },
      buyBase: { min: 5_000n, max: 900_000n },
    })
  })
})

describe('corridor names without EVM metadata', () => {
  it('reports the missing metadata rather than inventing an ERC20 market', () => {
    const notes = unpublishableCorridors(['arkade:BTC->ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7'])
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('0xdac17f958d2ee523a2206206994597c13d831ec7')
    expect(notes[0]).toContain('token precision, feed and directional limits')
  })

  it('says nothing when nothing is unpublishable', () => {
    expect(unpublishableCorridors([])).toEqual([])
  })
})

describe('canonical form and signature', () => {
  it('serializes with sig removed, keys recursively sorted, no whitespace', () => {
    const json = canonicalCardJson({ b: 1, sig: 'ff', a: { z: [{ y: 2, x: 3 }], w: 4 } })
    expect(json).toBe('{"a":{"w":4,"z":[{"x":3,"y":2}]},"b":1}')
  })

  it('round-trips sign → verify, and verification pins the exact content', async () => {
    const card = await signSolverCard(buildSolverCard(inputs()), sign)
    expect(card.sig).toMatch(/^[0-9a-f]{128}$/)
    expect(verifyCardSig(card)).toBe(true)
    // Any content change breaks the signature…
    expect(verifyCardSig({ ...card, name: 'other-name' })).toBe(false)
    // …and the sig itself is excluded from the signed bytes, so re-signing is
    // possible without a fixpoint: digests with and without sig are equal.
    expect(bytesToHex(cardDigest(card))).toBe(bytesToHex(cardDigest({ ...card, sig: undefined })))
  })

  it('counts a parsed "__proto__" key in the signed bytes, as the registry client verifier (solver-registry#40) does', async () => {
    const card = await signSolverCard(buildSolverCard(inputs()), sign)
    const tampered = JSON.parse(JSON.stringify(card).replace('"nostr":{', '"nostr":{"__proto__":{"x":1},'))
    expect(Object.keys(tampered.transports.nostr)).toContain('__proto__')
    expect(verifyCardSig(tampered)).toBe(false)
  })

  it('signs the CAIP-19 bytes, and one perturbed byte of them fails to verify', async () => {
    // Asserted over the canonicalization itself rather than by swapping a
    // field, so a canonicalize() that silently dropped a key could not pass.
    const card = await signSolverCard(buildSolverCard(inputs({ assetMarkets: [market()] })), sign)
    const canonical = canonicalCardJson(card)
    expect(canonical).toContain(ARKADE_BTC)
    expect(canonical).toContain(`arkade:mutinynet/asset:${ASSET}`)
    expect(canonical).not.toContain('"pair"')
    expect(canonical).not.toContain('quote_corridor')

    const sig = hexToBytes(card.sig!)
    const pubkey = hexToBytes(card.discovery_pubkey)
    const bytes = new TextEncoder().encode(canonical)
    expect(schnorr.verify(sig, sha256(bytes), pubkey)).toBe(true)
    for (const at of [0, Math.floor(bytes.length / 2), bytes.length - 1]) {
      const perturbed = Uint8Array.from(bytes)
      perturbed[at]! ^= 0x01
      expect(schnorr.verify(sig, sha256(perturbed), pubkey), `byte ${at}`).toBe(false)
    }
  })

  it('refuses to emit a card whose pubkey does not match the signing key', async () => {
    const otherPubkey = bytesToHex(schnorr.getPublicKey(schnorr.utils.randomSecretKey()))
    const card = buildSolverCard(inputs({ discoveryPubkey: otherPubkey }))
    await expect(signSolverCard(card, sign)).rejects.toThrow(/does not verify/)
  })
})

describe('the registry pointer', () => {
  it('is the card without markets, signed over its own canonical JSON', async () => {
    const card = await signSolverCard(buildSolverCard(inputs()), sign)
    const pointer = await signSolverCard(cardPointer(card), sign)
    expect(Object.keys(pointer).sort()).toEqual(['discovery_pubkey', 'name', 'sig', 'transports', 'version'])
    expect(pointer).toMatchObject({
      version: 0,
      name: card.name,
      discovery_pubkey: PUBKEY,
      transports: card.transports,
    })
    expect(verifyCardSig(pointer)).toBe(true)
    const bytes = new TextEncoder().encode(canonicalCardJson(pointer))
    expect(schnorr.verify(hexToBytes(pointer.sig!), sha256(bytes), hexToBytes(PUBKEY))).toBe(true)
    expect(verifyCardSig({ ...pointer, sig: card.sig })).toBe(false)
    expect(verifyCardSig({ ...pointer, name: 'other-name' })).toBe(false)
  })

  it('refuses a pointer whose pubkey is not the signing key', async () => {
    const otherPubkey = bytesToHex(schnorr.getPublicKey(schnorr.utils.randomSecretKey()))
    const pointer = cardPointer(buildSolverCard(inputs({ discoveryPubkey: otherPubkey })))
    await expect(signSolverCard(pointer, sign)).rejects.toThrow(/does not verify/)
  })
})
