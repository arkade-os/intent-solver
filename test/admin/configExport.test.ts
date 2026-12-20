import { describe, it, expect } from 'vitest'
import type { LightningRail, LightningRailModule } from '@arkade-os/solver-app/index.js'
import { registerLightningRail } from '@arkade-os/solver-app/ops/rails.js'
import { loadConfig, type LoadOptions } from '@arkade-os/solver-app/config/load.js'
import {
  applyOverrides,
  editableKnobValues,
  exportDocument,
  UnexportableConfig,
} from '@arkade-os/solver-app/admin/settings.js'
import { AdminStore } from '@arkade-os/solver-app/admin/db.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import {
  assetMarketFrom,
  assetMarketJson,
  assetMarketKey,
  rfqSymbolFor,
  type AssetMarketConfig,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'

const RAIL = 'example-rail'
registerLightningRail(RAIL, {
  create: async (): Promise<LightningRail> => {
    throw new Error('never built here')
  },
  mintPayeeInvoice: async () => 'lnbcrt1example',
} satisfies LightningRailModule)

const LN_SEND = 'arkade:BTC->lightning:BTC'
const ONCHAIN_SEND = 'arkade:BTC->onchain:BTC'
const MNEMONIC = 'secret mnemonic words, never a real one'

const base = () => ({
  network: 'regtest',
  rails: {
    arkade: { mnemonic: MNEMONIC, operatorUrl: 'http://localhost:7070', emulatorUrl: 'http://localhost:7073' },
    lightning: { backend: 'fake' },
  },
  corridors: { [LN_SEND]: { feeBps: 10, minSats: 1_000, maxSats: 100_000 } },
})

const evmChain = (rpcUrl: string, privateKey: string) => ({
  chainId: 8453,
  rpcUrl,
  htlcAddress: `0x${'1'.repeat(40)}`,
  privateKey,
  minConfirmations: 12,
  minAgeSeconds: 720,
  fastestSecondsPerBlock: 0.25,
  slowestSecondsPerBlock: 1,
  timelockFastestSecondsPerBlock: 0.25,
  timelockSlowestSecondsPerBlock: 1,
  gasLimit: '300000',
  maxFeePerGasCeiling: '5000000000',
  feeHeadroomSeconds: 600,
  orderMarginSeconds: 7200,
  quoteValiditySeconds: 60,
  logScanRange: 5000,
})

const load = (doc: unknown, profile?: LoadOptions['profile']) =>
  loadConfig({ env: { SOLVER_CONFIG_JSON: JSON.stringify(doc) }, profile })

const documentOf = (...args: Parameters<typeof exportDocument>) => exportDocument(...args).document

const withMnemonic = (exported: unknown): unknown =>
  JSON.parse(JSON.stringify(exported).replace('"<RAILS_ARKADE_MNEMONIC>"', JSON.stringify(MNEMONIC)))

describe('exportDocument', () => {
  it('writes each stored override where the document holds it, as the type the document takes', () => {
    const exported = documentOf(load(base()), { LN_SEND_FEE_BPS: '25', MAX_EXPOSED_SATS: '500000' }) as ReturnType<
      typeof base
    > & { limits: { maxExposedSats: number } }
    expect(exported.corridors[LN_SEND]).toEqual({ feeBps: 25, minSats: 1_000, maxSats: 100_000, enabled: true })
    expect(exported.limits.maxExposedSats).toBe(500_000)
  })

  it('boots to the settings the console shows', () => {
    const config = load(base())
    const overrides = {
      LN_SEND_FEE_FLAT_SATS: '7',
      LN_SEND_MIN_SATS: '200000',
      LN_RECEIVE_ENABLED: 'false',
      LN_RECEIVE_MAX_SATS: '90000',
      ONCHAIN_SEND_FEE_BPS: '30',
      LOCKUP_TIMEOUT_SECONDS: '900',
      ASSET_CARRIER_PRICING: 'true',
    }
    const reloaded = load(withMnemonic(documentOf(config, overrides)))
    expect(editableKnobValues(reloaded)).toEqual(editableKnobValues(applyOverrides(config, overrides)))
    expect(reloaded.corridorEnabled[ONCHAIN_SEND]).toBe(false)
  })

  it('boots to the console’s settings from a document with no Lightning rail and no corridors', () => {
    const { lightning: _none, ...rails } = base().rails
    const config = load({ network: 'regtest', rails })
    const overrides = { LN_SEND_FEE_BPS: '25', LOCKUP_TIMEOUT_SECONDS: '900', ASSET_CARRIER_PRICING: 'true' }
    const reloaded = load(withMnemonic(documentOf(config, overrides)))
    expect(editableKnobValues(reloaded)).toEqual(editableKnobValues(applyOverrides(config, overrides)))
    expect(reloaded.lnBackend).toBe(config.lnBackend)
  })

  it('writes a corridor range past the network default, which the file now holds', () => {
    const config = load(base())
    const overrides = { LN_SEND_MAX_SATS: '2000000', LN_RECEIVE_MIN_SATS: '500', LN_SEND_FEE_BPS: '25' }
    const { document, consoleOnly } = exportDocument(config, overrides)
    expect((document as ReturnType<typeof base>).corridors[LN_SEND]).toMatchObject({ feeBps: 25, maxSats: 2_000_000 })
    expect(consoleOnly).toEqual([])
    expect(editableKnobValues(load(withMnemonic(document)))).toEqual(
      editableKnobValues(applyOverrides(config, overrides)),
    )
  })

  it('refuses, naming each, a setting the file would load differently', () => {
    const profile: LoadOptions['profile'] = (doc) => ({
      ...doc,
      corridors: { ...doc.corridors, [LN_SEND]: { ...doc.corridors?.[LN_SEND], feeBps: 77 } },
    })
    const exporting = () => exportDocument(load(base(), profile), {})
    expect(exporting).toThrow(UnexportableConfig)
    expect(exporting).toThrow(`corridors["${LN_SEND}"].feeBps is 77 here but would load as 10`)
  })

  it('refuses, with the loader’s reason, a document it cannot load', () => {
    const config = { ...load(base()), configDocument: { ...base(), network: 'nowhere' } }
    expect(() => exportDocument(config, {})).toThrow(UnexportableConfig)
    expect(() => exportDocument(config, {})).toThrow(/cannot hold what this console runs: .*network/)
  })

  it('writes nothing an override does not move', () => {
    const exported = documentOf(load(base()), {
      LN_SEND_FEE_BPS: '10',
      LN_RECEIVE_FEE_BPS: 'not a number',
      REBALANCE_POLICY: '{"enabled":true}',
    })
    expect(withMnemonic(exported)).toEqual(base())
  })

  it('leaves the document the solver booted from untouched', () => {
    const config = load(base())
    exportDocument(config, { LN_SEND_FEE_BPS: '25', ONCHAIN_SEND_FEE_BPS: '30' })
    expect(config.configDocument).toEqual(base())
  })

  it('exports the document as written, not as a profile rewrote it', () => {
    const profile: LoadOptions['profile'] = (doc) => {
      if (doc.name !== undefined) throw new Error('the profile names the solver itself')
      return { ...doc, name: 'from-profile' }
    }
    const exported = withMnemonic(documentOf(load(base(), profile), { LN_SEND_FEE_BPS: '25' }))
    expect(exported).not.toHaveProperty('name')
    expect(load(exported, profile).corridorFees[LN_SEND].bps).toBe(25)
  })

  it('puts a placeholder the loader refuses in place of every credential', () => {
    const secrets = {
      'rails.arkade.rebalanceRecovery.readMacaroon': '03a267c999d4015b',
      'rails.lightning.lnd.cert': 'secret-lnd-certificate',
      'rails.lightning.lnd.macaroon': 'secret-lnd-macaroon',
      'rails.evm.base.rpcUrl': 'https://rpc.example/v2/secret-evm-path-key',
      'rails.evm.base.privateKey': `${'5ec7e7'.repeat(10)}abcd`,
      'assets.USDC@base.priceFeed': 'https://feed.example/v1/secret-feed-path-key/price',
      'notify.slackWebhookUrl': 'https://hooks.example/services/secret-slack-path',
      'notify.telegramBotToken': 'secret-telegram-token',
      'sentry.dsn': 'https://secretdsnkey@sentry.example/1',
      'relay.url': 'wss://relay.example/?auth=secret-relay-query',
      'rails.lightning.example-rail.apiKey': 'secret-rail-key',
      'rails.lightning.example-rail.rpcUrl': 'https://rpc.example/v2/secret-rail-path-key',
    }
    const doc = {
      ...base(),
      rails: {
        ...base().rails,
        arkade: {
          ...base().rails.arkade,
          rebalanceRecovery: {
            adminUrl: 'http://localhost:7071',
            readMacaroon: secrets['rails.arkade.rebalanceRecovery.readMacaroon'],
          },
        },
        lightning: {
          backend: RAIL,
          lnd: { cert: secrets['rails.lightning.lnd.cert'], macaroon: secrets['rails.lightning.lnd.macaroon'] },
          [RAIL]: {
            apiKey: secrets['rails.lightning.example-rail.apiKey'],
            rpcUrl: secrets['rails.lightning.example-rail.rpcUrl'],
            apiToken: 987_654_321,
            region: 'eu',
          },
        },
        evm: { base: evmChain(secrets['rails.evm.base.rpcUrl'], secrets['rails.evm.base.privateKey']) },
      },
      assets: {
        'USDC@base': {
          kind: 'erc20',
          chain: 'base',
          address: `0x${'2'.repeat(40)}`,
          decimals: 6,
          priceFeed: secrets['assets.USDC@base.priceFeed'],
          pricePath: '/price',
        },
      },
      notify: {
        slackWebhookUrl: secrets['notify.slackWebhookUrl'],
        telegramBotToken: secrets['notify.telegramBotToken'],
        telegramChatId: '12345',
      },
      sentry: { dsn: secrets['sentry.dsn'] },
      relay: { url: secrets['relay.url'] },
    }
    const exported = documentOf(load(doc), {})
    const text = JSON.stringify(exported)
    for (const value of [MNEMONIC, ...Object.values(secrets), '987654321']) expect(text).not.toContain(value)
    expect(exported).toMatchObject({
      rails: {
        arkade: {
          mnemonic: '<RAILS_ARKADE_MNEMONIC>',
          operatorUrl: 'http://localhost:7070',
          rebalanceRecovery: {
            adminUrl: 'http://localhost:7071',
            readMacaroon: '<RAILS_ARKADE_REBALANCE_RECOVERY_READ_MACAROON>',
          },
        },
        lightning: {
          lnd: { cert: '<RAILS_LIGHTNING_LND_CERT>' },
          [RAIL]: {
            apiKey: '<RAILS_LIGHTNING_EXAMPLE_RAIL_API_KEY>',
            rpcUrl: '<RAILS_LIGHTNING_EXAMPLE_RAIL_RPC_URL>',
            apiToken: '<RAILS_LIGHTNING_EXAMPLE_RAIL_API_TOKEN>',
            region: 'eu',
          },
        },
        evm: { base: { rpcUrl: '<RAILS_EVM_BASE_RPC_URL>', chainId: 8453 } },
      },
      assets: { 'USDC@base': { priceFeed: '<ASSETS_USDC_BASE_PRICE_FEED>', decimals: 6 } },
      notify: { slackWebhookUrl: '<NOTIFY_SLACK_WEBHOOK_URL>', telegramChatId: '12345' },
      relay: { url: '<RELAY_URL>' },
    })
    expect(() => load(exported)).toThrow(/still holds .*<RAILS_ARKADE_MNEMONIC>/)
  })

  it('redacts an EVM chain the written document holds even when a profile dropped it', () => {
    const rpcUrl = 'https://rpc.example/v2/secret-profiled-away-key'
    const doc = { ...base(), rails: { ...base().rails, evm: { mine: evmChain(rpcUrl, '7'.repeat(64)) } } }
    const withoutEvm: LoadOptions['profile'] = ({ rails: { evm: _evm, ...rails } = {}, ...rest }) => ({
      ...rest,
      rails,
    })
    const exported = documentOf(load(doc, withoutEvm), {})
    expect(JSON.stringify(exported)).not.toContain(rpcUrl)
    expect(exported).toMatchObject({ rails: { evm: { mine: { rpcUrl: '<RAILS_EVM_MINE_RPC_URL>' } } } })
  })

  it('keeps an asset whose name holds a secret word, redacting only its credential fields', () => {
    const feed = 'https://feed.example/v1/secret-token-feed-key/price'
    const address = `0x${'3'.repeat(40)}`
    const doc = {
      ...base(),
      rails: { ...base().rails, evm: { base: evmChain('https://rpc.example/', '7'.repeat(64)) } },
      assets: {
        'TOKEN@base': { kind: 'erc20', chain: 'base', address, decimals: 6, priceFeed: feed, pricePath: '/p' },
      },
    }
    const exported = documentOf(load(doc), {})
    expect(JSON.stringify(exported)).not.toContain(feed)
    expect(exported).toMatchObject({
      assets: { 'TOKEN@base': { kind: 'erc20', address, decimals: 6, priceFeed: '<ASSETS_TOKEN_BASE_PRICE_FEED>' } },
    })
  })

  it('preserves a public ERC-20 feed declaration through loading and export', () => {
    const feed = { priceFeed: 'https://feed.example/p?venue=retail', priceFeedPublic: true, pricePath: '/p' }
    const doc = {
      ...base(),
      rails: { ...base().rails, evm: { base: evmChain('https://rpc.example/', '7'.repeat(64)) } },
      assets: {
        'USDC@base': { kind: 'erc20', chain: 'base', address: `0x${'3'.repeat(40)}`, decimals: 6, ...feed },
      },
    }
    const config = load(doc)
    expect(config.evmMarkets[0]).toMatchObject(feed)
    expect(documentOf(config, {})).toMatchObject({ assets: { 'USDC@base': feed } })
  })
})

const ASSET = `${'ab'.repeat(32)}0000`
const brlt = (over: Record<string, unknown> = {}): AssetMarketConfig =>
  assetMarketFrom({
    base: null,
    quote: ASSET,
    baseDecimals: 8,
    quoteDecimals: 8,
    feedUrl: 'https://api.coinbase.com/v2/prices/BTC-BRL/spot',
    pricePath: '/data/amount',
    toleranceBps: 50,
    feeBps: 5,
    sellBase: { min: '100000000', max: '100000000000' },
    buyBase: { min: '500', max: '100000000' },
    symbol: 'BRLT',
    carrierMode: 'priced',
    ...over,
  })

const fresh = (markets: readonly AssetMarketConfig[] = [], driver = betterSqliteDriver(':memory:')) =>
  AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: [], markets })

describe('markets in the export', () => {
  it('writes each console market as the markets API speaks it, and a fresh store boots to the same', async () => {
    const { document } = exportDocument(load(base()), {}, [brlt()])
    expect((document as { markets: unknown[] }).markets).toEqual([assetMarketJson(brlt())])
    expect(document).toMatchObject({
      markets: [{ feeBps: 5, pricePath: '/data/amount', carrierMode: 'priced', symbol: 'BRLT', quote: ASSET }],
    })
    const store = await fresh(load(withMnemonic(document)).documentMarkets)
    expect((await store.listMarkets()).map(assetMarketJson)).toEqual([assetMarketJson(brlt())])
  })

  it('leaves out, naming why, a market the loader would refuse', () => {
    const bad = brlt({ feedUrl: 'ftp://feed.example/price' })
    const { document, consoleOnly } = exportDocument(load(base()), {}, [bad])
    expect(document).not.toHaveProperty('markets')
    expect(consoleOnly).toEqual([
      { path: `market ${assetMarketKey(null, ASSET)}`, reason: expect.stringContaining('http or https') },
    ])
  })

  it('holds back a credential in a market feed, but not a plain query string', () => {
    const feedOf = (feedUrl: string) =>
      (
        exportDocument(load(base()), {}, [brlt({ feedUrl, pricePath: '/p' })]).document as {
          markets: [{ feedUrl: string }]
        }
      ).markets[0].feedUrl
    for (const feed of [
      'https://feed.example/price?apikey=secret-feed-key',
      'https://feed.example/price?access_key=secret-feed-key',
      'https://feed.example/price?api-key=secret-feed-key',
      'https://feed.example/price?opaque=secret-feed-key',
      'https://feed.example/v1/secret-path-token/price',
      'https://:secret-feed-key@feed.example/price',
    ]) {
      expect(feedOf(feed)).toBe('<MARKETS_0_FEED_URL>')
    }
    expect(feedOf('https://feed.example/price?ids=bitcoin&vs=brl')).toBe(
      'https://feed.example/price?ids=bitcoin&vs=brl',
    )
  })

  it('writes directional feeds, redacting credentials in either URL', () => {
    const market = brlt({
      sellBaseFeedUrl: 'https://feed.example/sell?apikey=secret-sell-key',
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: 'https://feed.example/buy?ids=bitcoin&vs=brl',
      buyBasePricePath: '/buy',
    })
    expect(load({ ...base(), markets: [assetMarketJson(market)] }).documentMarkets![0]).toMatchObject({
      sellBaseFeedUrl: market.sellBaseFeedUrl,
      sellBasePricePath: '/sell',
      buyBaseFeedUrl: market.buyBaseFeedUrl,
      buyBasePricePath: '/buy',
    })
    const { document } = exportDocument(load(base()), {}, [market])
    expect((document as { markets: unknown[] }).markets).toEqual([
      {
        ...assetMarketJson(market),
        sellBaseFeedUrl: '<MARKETS_0_SELL_BASE_FEED_URL>',
      },
    ])
  })

  it('round-trips an exact declared public feed URL and redacts a different one', () => {
    const feedUrl = 'https://feed.example/price?venue=retail,spot&format=json'
    const config = load(base())
    const market = brlt({
      feedUrl,
      feedPublic: true,
      pricePath: '/p',
      buyBaseFeedUrl: 'https://feed.example/price?venue=other&format=json',
      buyBasePricePath: '/p',
    })
    const exported = documentOf(config, {}, [market])
    expect(exported).toMatchObject({
      markets: [{ feedUrl, feedPublic: true, buyBaseFeedUrl: '<MARKETS_0_BUY_BASE_FEED_URL>' }],
    })
    const { document } = exportDocument(config, {}, [brlt({ feedUrl, feedPublic: true, pricePath: '/p' })])
    expect(load(withMnemonic(document)).documentMarkets?.[0]).toMatchObject({ feedUrl, feedPublic: true })
  })

  it('refuses to declare a credential-bearing feed public without echoing its value', () => {
    const secret = 'fixture-only-credential'
    const loadPublic = () =>
      load({
        ...base(),
        markets: [assetMarketJson(brlt({ feedUrl: `https://feed.example/p?api_key=${secret}`, feedPublic: true }))],
      })
    expect(loadPublic).toThrow(/markets\[0\]: feedPublic/)
    expect(loadPublic).not.toThrow(secret)
  })

  it.each([
    'https://feed.example/x?apikey=secret-omit-key',
    'https://user:secret"omit-key@feed.example/x',
    'https://feed.example/x?apikey=secret\\omit-key',
    '  https://feed.example/x?apikey=secret-omit-key  ',
  ])('names a market it leaves out without quoting a credential its feed carries: %s', (feedUrl) => {
    const { consoleOnly } = exportDocument(load(base()), {}, [{ ...brlt({ pricePath: '' }), feedUrl }])
    expect(consoleOnly[0]?.reason).toContain('<feed URL>')
    expect(JSON.stringify(consoleOnly)).not.toContain('omit-key')
  })

  it('leaves out a market with a bad directional feed without quoting its credential', () => {
    const { consoleOnly } = exportDocument(load(base()), {}, [
      brlt({
        sellBaseFeedUrl: 'https://feed.example:port/x?apikey=secret-omit-key',
        sellBasePricePath: '/sell',
      }),
    ])
    expect(consoleOnly[0]?.reason).toContain('<feed URL>')
    expect(JSON.stringify(consoleOnly)).not.toContain('omit-key')
  })

  it.each([
    'https://feed.example:port/price?apikey=secret-load-key',
    'https://feed.example:port/price?apikey=secret"load-key',
    'https://feed.example:port/price?apikey=secret\\load-key',
    'https://feed .example/v1/secret-path-load-key/price',
  ])('refuses a document market without quoting a credential its feed carries: %s', (feedUrl) => {
    const refusal = (() => {
      try {
        load({ ...base(), markets: [{ ...assetMarketJson(brlt()), feedUrl }] })
      } catch (error) {
        return String(error)
      }
      return 'loaded'
    })()
    expect(refusal).toMatch(/markets\[0\]: .*<feed URL>/)
    expect(refusal).not.toContain('load-key')
  })

  it('refuses a document market without quoting a credential in a directional feed', () => {
    const refusal = (() => {
      try {
        load({
          ...base(),
          markets: [
            {
              ...assetMarketJson(brlt()),
              buyBaseFeedUrl: 'https://feed .example/v1/secret-path-load-key/price',
              buyBasePricePath: '/buy',
            },
          ],
        })
      } catch (error) {
        return String(error)
      }
      return 'loaded'
    })()
    expect(refusal).toMatch(/markets\[0\]: .*<feed URL>/)
    expect(refusal).not.toContain('load-key')
  })

  it('refuses a document market by its index, and a repeated pair', () => {
    const entry = assetMarketJson(brlt())
    expect(() => load({ ...base(), markets: [{ ...entry, feedUrl: 'ftp://x' }] })).toThrow(
      /markets\[0\]: .*http or https/,
    )
    expect(() => load({ ...base(), markets: [entry, entry] })).toThrow(/markets\[1\]: repeats the market/)
  })
})

describe('document markets at boot', () => {
  it('creates each once: never over a console row, never again after a delete', async () => {
    const driver = betterSqliteDriver(':memory:')
    const first = await fresh([brlt()], driver)
    expect(first.seededMarkets).toEqual([`${assetMarketKey(null, ASSET)}: created from the config document`])
    expect((await first.listMarkets())[0]?.feeBps).toBe(5)
    await first.putMarket(brlt({ feeBps: 9 }))
    expect((await (await fresh([brlt()], driver)).listMarkets())[0]?.feeBps).toBe(9)
    await first.deleteMarket(assetMarketKey(null, ASSET))
    expect(await (await fresh([brlt()], driver)).listMarkets()).toEqual([])
  })

  it('records its creation without the feed', async () => {
    const store = await fresh([brlt({ feedUrl: 'https://feed.example/p?apikey=secret-audit-key', pricePath: '/p' })])
    const [created] = await store.listActions()
    expect(created).toMatchObject({ action: 'market-seed', target: assetMarketKey(null, ASSET) })
    expect(created?.params).not.toContain('secret-audit-key')
  })

  it('lets the boot repair give an old row its symbol before a document market can claim it', async () => {
    const driver = betterSqliteDriver(':memory:')
    const old = `${'2'.repeat(64)}0000`
    await (await fresh([], driver)).putMarket(brlt({ quote: old, symbol: null }))
    const reopened = await fresh([brlt({ symbol: rfqSymbolFor(old) })], driver)
    expect(await reopened.getMarket(assetMarketKey(null, old))).toMatchObject({
      symbol: rfqSymbolFor(old),
      servesRfq: true,
    })
    expect(reopened.seededMarkets).toEqual([
      `${assetMarketKey(null, ASSET)}: not created from the config document; ${assetMarketKey(null, old)} holds symbol ${rfqSymbolFor(old)}`,
    ])
  })

  it('leaves one whose symbol another row holds, saying so each boot', async () => {
    const driver = betterSqliteDriver(':memory:')
    const other = `${'1'.repeat(64)}0000`
    const store = await fresh([], driver)
    await store.putMarket(brlt({ quote: other }))
    const held = `${assetMarketKey(null, ASSET)}: not created from the config document; ${assetMarketKey(null, other)} holds symbol BRLT`
    expect((await fresh([brlt()], driver)).seededMarkets).toEqual([held])
    expect((await fresh([brlt()], driver)).seededMarkets).toEqual([held])
  })
})
