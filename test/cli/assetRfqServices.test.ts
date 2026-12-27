/**
 * The composition #23 was about: the atomic-class corridor had a store, an
 * orchestrator, wire payloads and unit tests, and nothing in a running solver
 * ever built the service the registry registers. Every test below is a claim
 * about `createServices` itself.
 *
 * Asserted against the source text for the reason `evmServices.test.ts` gives:
 * constructing the stack needs an Arkade wallet, an emulator and a Lightning
 * node a unit test has none of. The half that CAN be exercised — that the
 * configured markets really do become registered corridors — is, at the bottom.
 */
import { describe, it, expect } from 'vitest'
import { ESPLORA_URL } from '@arkade-os/sdk'
import { resolveOnchainEsploraUrl } from '@arkade-os/solver-app/config.js'
import { esploraChainTip } from '@arkade-os/solver-rails/onchain/chainTip.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { OfferFillStore } from '@arkade-os/solver-corridors/db/offerFills.js'
import { DirectFillAttempts } from '@arkade-os/solver-arkade/arkade/directFillAttempts.js'
import { createReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import { sqliteExecutor } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { corridorSetFromDeps, readerSetFromDeps } from '@arkade-os/solver-app/ops/corridorSet.js'
import { assetRfqMarketsFrom, recoverReadableMarkets } from '@arkade-os/solver-app/ops/assetRfqMarkets.js'
import type { ReadableAssetRfqMarket } from '@arkade-os/solver-corridors/corridors/assetRfq.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { resolveDbLayout } from '@arkade-os/solver-corridors/db/layout.js'
import { DEFAULT_SERVING, type AssetMarketPricingView } from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { OFFER_CONTRACT_V1 } from '@arkade-os/solver-core/core/offerContract.js'
import { createServicesBody } from '../support/createServicesBody.js'

const USDA = '1a'.repeat(34)
const body = () => createServicesBody()

describe('createServices — the asset RFQ service', () => {
  it('opens the real offer store for journal recovery, and for reads once the table exists', async () => {
    const db = sqliteExecutor(':memory:')
    const directFills = await DirectFillAttempts.open(db, createReservationLedger(), 'wallet', '5120' + '33'.repeat(32))
    const swapFile = betterSqliteDriver(':memory:')
    const source = body()
    const branch = source.slice(source.indexOf('const recoverOffers ='), source.indexOf('const leg ='))
    expect(branch).toContain('await OfferFillStore.open(swapFile)')
    expect(source).toContain('const assetOffers = servedOfferStore')
    const open = () =>
      runInNewContext(`(async () => { ${branch}; return offerStore })()`, {
        arkade: { directFills },
        servesOffers: false,
        opts: undefined,
        OfferFillStore,
        swapFile,
      }) as Promise<OfferFillStore | null>
    let recovered: OfferFillStore | null = null
    try {
      expect(await open()).toBeNull()
      const attempt = await directFills.prepare({
        parent: { kind: 'offer', id: 'pending-offer' },
        deposit: { txid: '11'.repeat(32), vout: 0 },
        funding: [{ txid: '22'.repeat(32), vout: 0, value: 1000, script: '5120' + '33'.repeat(32), assets: [] }],
        offerPkScript: '5120' + '44'.repeat(32),
        proceedsScript: '5120' + '33'.repeat(32),
      })
      recovered = await open()
      expect(recovered).toBeInstanceOf(OfferFillStore)
      expect(await recovered!.listNonTerminal()).toEqual([])
      const abandoned = { ...attempt, phase: 'abandoned' as const }
      expect(await directFills.change(attempt, abandoned)).toBe(true)
      expect(await directFills.acknowledge(abandoned)).toBe(true)
      expect(await directFills.list()).toEqual([])
      expect(await open()).toBeInstanceOf(OfferFillStore)
    } finally {
      await recovered?.close()
      await swapFile.close()
      db.close()
    }
  })

  it.each([
    [true, 'active', false],
    [false, 'active', true],
    [false, undefined, false],
  ] as const)(
    'with serving %s and directFills %s, hands back a gone process selecting claim: %s',
    async (served, directFills, handedBack) => {
      const swapFile = betterSqliteDriver(':memory:')
      const seeded = await OfferFillStore.open(swapFile)
      await seeded.insertIntent({
        id: 'claimed',
        offerTxid: 'aa'.repeat(32),
        offerVout: 0,
        offerPkScript: '66'.repeat(34),
        contractVersion: OFFER_CONTRACT_V1,
        wantAssetId: null,
        wantAmount: 2_000n,
        offerAssetId: USDA,
        offerAmount: 50_000n,
      })
      await seeded.transition('claimed', 'fillable', 'filling', { fill_phase: 'selecting' })
      const source = body()
      const branch = source.slice(source.indexOf('const recoverOffers ='), source.indexOf('const leg ='))
      try {
        await runInNewContext(`(async () => { ${branch} })()`, {
          arkade: { directFills: { list: async () => [] } },
          servesOffers: served,
          opts: { directFills },
          OfferFillStore,
          swapFile,
        })
        expect(await seeded.findById('claimed')).toMatchObject(
          handedBack ? { state: 'fillable', fillPhase: null } : { state: 'filling', fillPhase: 'selecting' },
        )
      } finally {
        await seeded.close()
        await swapFile.close()
      }
    },
  )

  it('constructs one, which is the whole of #23', () => {
    expect(body()).toContain('new AssetRfqSwapService(')
  })

  it('constructs one even when no market is served yet', () => {
    // A first dashboard row has to attach to a running service.
    expect(body()).toContain('new AssetRfqSwapService(')
    expect(body()).toContain('await AssetRfqSwapStore.open(swapFile)')
    expect(body()).not.toMatch(/assetRfqMarkets\.length > 0 \? await AssetRfqSwapStore\.open/)
  })

  it('puts the table in the swap file, sharing the connection', () => {
    // A second connection to a file this process already holds is how a
    // single-writer database starts returning SQLITE_BUSY under load.
    expect(body()).toContain('AssetRfqSwapStore.open(swapFile)')
  })

  it('opens ONE store and builds ONE service for every market', () => {
    // A corridor exists per market per DIRECTION; a store per market would
    // multiply files and connections with the market list.
    expect(body().match(/AssetRfqSwapStore\.open/g)).toHaveLength(1)
    expect(body().match(/new AssetRfqSwapService\(/g)).toHaveLength(1)
  })

  it('resolves the markets BEFORE opening anything, so a bad join costs no file', () => {
    expect(body().indexOf('assetRfqMarketsFrom(')).toBeLessThan(body().indexOf('AssetRfqSwapStore.open'))
  })

  it('reads the serve list off the console row, never off a second env list', () => {
    expect(body()).toContain('assetRfqMarketsFrom(assetMarkets.pricing,')
    expect(body()).toContain('assetRfqMarketsFrom(next.pricing,')
    expect(body()).not.toContain('policy.assetRfqTokens')
    expect(body().match(/assetRfqMarketsFrom\(/g)).toHaveLength(2)
  })
})

describe('the four Arkade seams', () => {
  it('derives the offer through the shipped derivation, not an inline one', () => {
    expect(body()).toContain('deriveOffer: offerScriptFrom(assetRfqDerivation)')
  })

  it('compiles the directed taker from the key the quote names as solver_pubkey', () => {
    expect(body()).toContain('taker: hex.decode(arkadeOps.providerPubkey)')
    expect(body()).toMatch(/markets: assetRfqMarkets,\n\s+solverPubkey: arkadeOps\.providerPubkey,/)
  })

  it('gives the derivation and the settle the SAME keys', () => {
    // Two derivations would let the address a client is quoted and the covenant
    // a fill spends drift apart, which strands the deposit.
    expect(body().match(/assetRfqDerivation/g)?.length).toBeGreaterThanOrEqual(3)
    expect(body()).toContain('derivation: assetRfqDerivation')
  })

  it('normalises the emulator key to x-only', () => {
    // The emulator advertises a compressed key; the covenant takes 32 bytes, so
    // the raw form quotes an address no client ever derives.
    expect(body()).toContain('emulatorPubkey: xOnlyPubkey(hex.decode(emulatorPubkey))')
  })

  it("accepts only the default co-signer key, since fills cannot yet co-sign arkd's", () => {
    expect(body()).toContain('quoteCosignerKey({ emulatorPubkey: arkadeOps.emulatorPubkey }, requested)')
  })

  it('takes the exit closure from the ADVERTISED delay, never the local override', () => {
    expect(body()).toContain('exitDelay: offerExitDelay(arkade.advertisedExitDelay)')
    expect(body()).not.toContain('offerExitDelay(arkade.unilateralDelays')
  })

  it('reads the coins a fill could select, never the total', () => {
    // A wallet whose batch expired reports millions and can spend nothing;
    // quoting off `total` accepts every swap and fails every fill.
    expect(body()).toContain('balance: () => offerInventoryFor(arkade)')
  })

  it('records a journalled rfq fill through the service, and repairs at boot only in the daemon', () => {
    expect(body()).toContain('recoverDirectFill: (proof, txid) => assetRfqService.recoverDirectFill(proof, txid)')
    expect(body()).toContain("if (opts?.directFills === 'active') await directFillRecovery.sweep({ localOnly: true })")
  })

  it('watches ONE outpoint, because a fill spends one input', () => {
    expect(body()).toContain('largestOfferOutpoint(await liveOfferOutpoints(arkade, offerPkScript)')
  })

  it('ranks that outpoint by the DEPOSIT LEG, not by sats', () => {
    // An asset deposit rides a uniform dust carrier, so ranking on sats ties a
    // stale carrier against the live one and the indexer's order decides which
    // is recorded — then settle re-measures it and the row sticks.
    expect(body()).toContain('offerPkScript), depositLeg, acceptDeposit)')
  })

  it('wires the spend through the guarded settle port', () => {
    expect(body()).toContain('settle: quotedOfferSettleFor(')
  })

  it('binds the quote window to the configured one rather than a literal', () => {
    expect(body()).toContain('quoteValiditySeconds: policy.assetQuoteValiditySeconds')
    expect(body()).toContain('carrierFundingWindowSeconds: policy.assetCarrierFundingWindowSeconds')
  })

  it('sizes the carrier admission slack by the carrier quote lifetime, not the plain window', () => {
    // Fed the plain window, the slack would admit an input expiring inside the carrier quote.
    expect(body()).toContain(
      'quoteValiditySeconds: carrierQuoteLifetimeSeconds(policy.assetCarrierFundingWindowSeconds)',
    )
  })
})

describe('the corridors reach the registry and the console', () => {
  it('hands the service, the store and the markets to the shared deps', () => {
    // `corridorSetFromDeps` registers only when the first two are present, and
    // `readerSetFromDeps` needs the store for an operator to see a live
    // negotiation at all.
    const shared = body().slice(body().indexOf('const shared = {'))
    expect(shared).toContain('assetRfqService,')
    expect(shared).toContain('assetRfqStore,')
    expect(body()).toContain('assetRfqMarkets: serving')
    expect(body()).toContain('assetRfqMarkets: readable')
  })

  it('closes the store, isolated like every other resource', () => {
    expect(body()).toContain("['assetRfqStore', () => assetRfqStore.close()]")
  })

  it('hands the offer service the rows declared for offers, at boot and on swap', () => {
    // An unpriced market fills at the maker's price; the row IS the pricing.
    expect(body()).toContain('const liveOfferMarkets = offerMarketsFrom(assetMarkets.pricing)')
    expect(body()).toContain('markets: liveOfferMarkets,')
    expect(body()).toContain('const offers = offerMarketsFrom(next.pricing)')
    expect(body()).toContain('replaceMarkets({ markets: offers, pricing: next.pricing })')
    expect(body()).not.toContain('markets: policy.offerMarkets')
  })

  it('hot-swaps the captured corridor set in place after a console write', () => {
    expect(body()).toContain('retainReadableMarkets(rfq, readableMarkets, live)')
    expect(body()).toContain('replaceQueue(async () => {')
    expect(body().indexOf('const nextSets = setsFrom(livePolicy, rfq, readable)')).toBeLessThan(
      body().indexOf('await assetRfqService.replaceMarkets(rfq)'),
    )
    expect(body()).toContain('services.corridors.replace')
    expect(body()).toContain('services.readers.replace')
  })
})

describe('the swap-file layout names the table', () => {
  it('keeps it in the swap file in BOTH layouts, so one backup covers it', () => {
    // The split layout exists to avoid moving rows a previous release wrote,
    // and this corridor has no previous release.
    expect(resolveDbLayout('/srv/swaps.sqlite', () => false).assetRfq).toBe('/srv/swaps.sqlite')
    expect(resolveDbLayout('/srv/swaps.sqlite', () => true).assetRfq).toBe('/srv/swaps.sqlite')
  })
})

describe('a configured market really does become a served corridor', () => {
  const pricing: AssetMarketPricingView = {
    ...DEFAULT_SERVING,
    symbol: 'USDA',
    base: null,
    quote: USDA,
    baseDecimals: 8,
    quoteDecimals: 6,
    feedUrl: 'https://feed.test/price',
    pricePath: '/price',
    toleranceBps: 10,
    feeBps: 25,
    sellBaseFeeFlat: 0n,
    buyBaseFeeFlat: 0n,
    sellBase: { min: 1n, max: 10n ** 12n },
    buyBase: { min: 1n, max: 10n ** 12n },
  }
  const deps = async () => ({
    store: null as never,
    onchainStore: null as never,
    assetRfqService: { tickAll: async () => [] } as never,
    assetRfqStore: await AssetRfqSwapStore.open(':memory:'),
    assetRfqMarkets: assetRfqMarketsFrom([pricing], { dustSats: 0n, pricedByDefault: false }),
  })

  it('registers both directions under the pairs a client would ask for', async () => {
    const built = await deps()
    const corridors = corridorSetFromDeps(built)
    expect(corridors.get(`arkade:BTC->arkade:${USDA}`)).toBeDefined()
    expect(corridors.get(`arkade:${USDA}->arkade:BTC`)).toBeDefined()
    await built.assetRfqStore.close()
  })

  it('keeps them readable even with the service absent, so a paused market stays visible', async () => {
    const built = await deps()
    const readers = readerSetFromDeps({ ...built, assetRfqService: null })
    expect(readers.get(`arkade:BTC->arkade:${USDA}`)).toBeDefined()
    expect(corridorSetFromDeps({ ...built, assetRfqService: null }).get(`arkade:BTC->arkade:${USDA}`)).toBeUndefined()
    await built.assetRfqStore.close()
  })

  it('registers nothing at all when the console holds no market', async () => {
    const store = await AssetRfqSwapStore.open(':memory:')
    const corridors = corridorSetFromDeps({
      store: null as never,
      onchainStore: null as never,
      assetRfqService: { tickAll: async () => [] } as never,
      assetRfqStore: store,
      assetRfqMarkets: assetRfqMarketsFrom([], { dustSats: 0n, pricedByDefault: false }),
    })
    expect([...corridors]).toHaveLength(0)
    await store.close()
  })
})

describe('a market that stopped serving stays readable across a restart', () => {
  const PAIR = `arkade:BTC->arkade:${USDA}`
  const RFQ_ID = 'a'.repeat(64)
  const servedPricing: AssetMarketPricingView = {
    ...DEFAULT_SERVING,
    symbol: 'USDA',
    base: null,
    quote: USDA,
    baseDecimals: 8,
    quoteDecimals: 6,
    feedUrl: 'https://feed.test/price',
    pricePath: '/price',
    toleranceBps: 10,
    feeBps: 25,
    sellBaseFeeFlat: 0n,
    buyBaseFeeFlat: 0n,
    sellBase: { min: 1n, max: 10n ** 12n },
    buyBase: { min: 1n, max: 10n ** 12n },
  }

  const storeWithLiveRow = async (): Promise<AssetRfqSwapStore> => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await store.insertQuote({
      id: 'swap-1',
      rfqId: RFQ_ID,
      pair: PAIR,
      fromAssetId: null,
      fromAmount: 100_000_000n,
      toAssetId: USDA,
      toAmount: 99_500_000n,
      makerPkScript: `5120${'c'.repeat(64)}`,
      makerPublicKey: 'b'.repeat(64),
      offerPkScript: `5120${'d'.repeat(64)}`,
      offerAddress: 'ark1qoffer',
      solverPubkey: 'e'.repeat(64),
      validUntil: 2_000,
    })
    return store
  }

  const readersOver = (store: AssetRfqSwapStore, assetRfqMarkets: readonly ReadableAssetRfqMarket[]) =>
    readerSetFromDeps({ store: null as never, onchainStore: null as never, assetRfqStore: store, assetRfqMarkets })

  it('answers for its live negotiation with no console row left to derive it from', async () => {
    const store = await storeWithLiveRow()
    const readers = readersOver(store, recoverReadableMarkets([], await store.listNonTerminal()))
    expect(readers.get(PAIR)).toBeDefined()
    expect(await readers.get(PAIR)!.statusFor(RFQ_ID)).not.toBeNull()
    await store.close()
  })

  it('registers no duplicate pair when that market is still served', async () => {
    const store = await storeWithLiveRow()
    const serving = assetRfqMarketsFrom([servedPricing], { dustSats: 0n, pricedByDefault: false })
    const readable = recoverReadableMarkets(serving, await store.listNonTerminal())
    expect(readable).toHaveLength(1)
    expect(() => readersOver(store, readable)).not.toThrow()
    await store.close()
  })

  it('seeds the boot reader set from the recovered list rather than the serving one', () => {
    const source = body()
    const seeded = 'recoverReadableMarkets('
    const built = 'const { corridors, readers } = setsFrom(policy, assetRfqMarkets, readableMarkets)'
    // Both needles pinned present before the ordering: `indexOf` answers -1 for
    // an absent one, which is below any real index and passes vacuously.
    expect(source).toContain('await assetRfqStore.listNonTerminal()')
    expect(source).toContain(seeded)
    expect(source).toContain(built)
    expect(source.indexOf(seeded)).toBeLessThan(source.indexOf(built))
  })
})

describe('which commands sweep journalled direct fills at boot', () => {
  const cli = readFileSync(fileURLToPath(new URL('../../packages/solver-app/src/cli.ts', import.meta.url)), 'utf8')

  it('is the daemon commands, and never a one-shot sharing their wallet file', () => {
    for (const command of ['async watch()', 'async serve()', 'async relay()']) {
      const at = cli.indexOf(command)
      expect(cli.slice(at, at + 400)).toContain(
        "createServices(config, { rebalance: 'active', directFills: 'active' })",
      )
    }
    expect(cli.match(/directFills: 'active'/g)).toHaveLength(3)
    const oneShot = cli.slice(cli.indexOf('const withServices = async'), cli.indexOf('const quoteAsClient'))
    expect(oneShot).toContain('createServices(config, opts)')
  })
})

describe('createServices — the Taxi receive carrier', () => {
  it('is wired only when TAXI_URL is configured, after re-pinning every unresolved attempt', () => {
    const source = body()
    const gate = source.indexOf('if (config.taxiUrl) {')
    expect(gate).toBeGreaterThan(0)
    expect(source.indexOf('receiveCarrierQuotes = await taxiReceiveCarrierFor(')).toBeGreaterThan(gate)
    expect(source).toContain('restoreCarrierAttemptPins(')
    expect(source.indexOf('restoreCarrierAttemptPins(')).toBeLessThan(gate)
    expect(source).toContain('...(receiveCarrierQuotes ? { receiveCarrierQuotes } : {})')
    expect(source).toContain("['assetRfqService', () => assetRfqService.stop()]")
    expect(source).toMatch(/unanswered: unresolvedAttempts\.records[\s\S]{0,120}attempt\.phase === 'submitting'/)
    expect(source.match(/listUnresolvedCarrierAttempts\(\)/g)).toHaveLength(1)
  })

  it('re-pins and reports a quarantined row, and leaves it out of the replay list', () => {
    const source = body()
    const restore = source.indexOf('restoreCarrierAttemptPins(')
    expect(source.slice(restore, source.indexOf('})', restore))).toContain(
      'quarantined: unresolvedAttempts.quarantined',
    )
    expect(source).toContain('quarantined asset_rfq_swap row')
    expect(source).not.toMatch(/unanswered:[\s\S]{0,160}quarantined/)
  })

  it('still reconciles an open attempt without TAXI_URL, on the same pins and with no Taxi seam', () => {
    const source = body()
    const at = source.indexOf('taxiReceiveCarrierObserverFor(')
    expect(at).toBeGreaterThan(source.indexOf('if (config.taxiUrl) {'))
    const call = source.slice(at, source.indexOf(')', at))
    expect(call).toContain('pins: carrierPins')
    expect(call).not.toMatch(/taxiUrl|unanswered|policy/)
    expect(source).toMatch(/receiveCarrierObserver = receiveCarrierQuotes\s*\n?\s*\? undefined/)
    expect(source).toContain('...(receiveCarrierObserver ? { receiveCarrierObserver } : {})')
  })

  it('reads a height-typed carrier tip, uncached, from the chain-tip URL the deadlines use', async () => {
    const source = body()
    const call = source.slice(source.indexOf('receiveCarrierQuotes = await taxiReceiveCarrierFor('))
    const tip = call.slice(call.indexOf('tipHeight:') + 'tipHeight:'.length, call.indexOf('offerHex:')).trim()
    for (const [chainTipEsploraUrl, url] of [
      [undefined, ESPLORA_URL.regtest],
      ['http://tip.example/api', 'http://tip.example/api'],
    ]) {
      const read: string[] = []
      const height = runInNewContext(`(${tip.replace(/,$/, '')})`, {
        config: { network: 'regtest', lnd: null, chainTipEsploraUrl },
        resolveOnchainEsploraUrl,
        createEsploraClient: (at: string) => ({
          getText: async (path: string) => String(100 + read.push(at + path)),
        }),
        esploraChainTip,
      })
      expect(await height()).toBe(101)
      expect(await height()).toBe(102)
      expect(read).toEqual([`${url}/blocks/tip/height`, `${url}/blocks/tip/height`])
    }
  })

  it('drains carrier work before the notifier flushes and the shared swap file closes', async () => {
    const file = ts.createSourceFile('services.ts', body(), ts.ScriptTarget.Latest, true)
    const closeOf = (node: ts.Node): ts.Node | undefined =>
      ts.isPropertyAssignment(node) && node.name.getText(file) === 'close'
        ? node.initializer
        : ts.forEachChild(node, closeOf)
    const compiled = ts.transpileModule(`const close = ${closeOf(file)!.getText(file)}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText
    const started: string[] = []
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const record = (name: string, result?: Promise<void>) => () => {
      started.push(name)
      return result
    }
    const absent = [
      'balanceReportInFlight',
      'rebalanceTimer',
      'runtimeRebalance',
      'railWatch',
      'payoutFundingRegistration',
      'rail',
    ]
    const closers = ['onchainStore', 'receiveStore', 'offerStore', 'adminStore', 'arkade']
    const close = runInNewContext(`${compiled}; close`, {
      ...Object.fromEntries(absent.map((name) => [name, undefined])),
      ...Object.fromEntries(closers.map((name) => [name, { close: () => {} }])),
      balanceReportsClosed: false,
      followUnreadable: () => {},
      clearInterval: () => {},
      log: (...args: unknown[]) => void started.push(args.join(' ')),
      assetRfqService: { stop: record('assetRfqService', held) },
      assetRfqStore: { close: record('assetRfqStore') },
      notifier: { flush: record('notifier') },
      store: { close: record('store') },
    }) as () => Promise<void>
    const closing = close()
    await new Promise((resolve) => setImmediate(resolve))
    expect(started).toEqual(['assetRfqService'])
    release()
    await closing
    expect(started).toEqual(['assetRfqService', 'notifier', 'store', 'assetRfqStore'])
  })
})
