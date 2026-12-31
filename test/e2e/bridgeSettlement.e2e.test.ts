/**
 * E2E — composable bridge settlement PoC (RFC #55 outbound hop).
 *
 * Arkade BTC → wrapped asset NIS paid to a mock Typhoon treasury → ERC-20 on
 * Anvil. The solver never holds an EVM inventory; the user never signs an
 * external claim. Needs arkd, the emulator, a minted asset, and anvil.
 *
 *   pnpm test:e2e bridgeSettlement.e2e.test.ts
 *
 * The EVM keys and mock identity secret below are local Anvil fixtures.
 */

import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ArkAddress, Transaction } from '@arkade-os/sdk'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { hex, base64 } from '@scure/base'
import { createPriceFeed } from '@arkade-os/solver-core/price/feed.js'
import { GiveUp, poll } from '@arkade-os/solver-core/util/poll.js'
import type { AssetLeg } from '@arkade-os/solver-core/core/assetRfq.js'
import { offerInventoryFrom } from '@arkade-os/solver-arkade/arkade/offerInventory.js'
import { ASSET_CARRIER_SATS } from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { largestOfferOutpoint, liveOfferOutpoints } from '@arkade-os/solver-arkade/arkade/offerOutpoints.js'
import { offerExitDelay, offerScriptFrom, type OfferDerivation } from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import { quotedOfferSettleFor } from '@arkade-os/solver-arkade/arkade/quotedOfferSettle.js'
import { createArkadeContext, type ArkadeContext } from '@arkade-os/solver-arkade/arkade/wallet.js'
import {
  AssetRfqSwapService,
  type AssetRfqMarket,
  type ObservedDeposit,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { AssetRfqSwapStore, type AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { addressFromPrivateKey } from '@arkade-os/solver-rails-evm/evm/transaction.js'
import { requireStack } from './support/preflight.js'
import {
  assertArkadeSpendable,
  openArkade,
  SETUP_TIMEOUT_MS,
  SWAP_TIMEOUT_MS,
  tempStoreDir,
  type E2eArkade,
} from './support/stack.js'
import { evmChainReady, evmRpcUrl, pinAnvilClock, evmRpc } from './support/evmChain.js'
import {
  BridgeRouteSolver,
  EquivalenceMap,
  MockTyphoonBridge,
  RouteStore,
  TyphoonBridgeAdapter,
  acceptAndFund,
  cancelUnfilled,
  trackRoute,
  verifyComposedQuote,
  erc20Balance,
  nisHopOf,
  bridgeHopOf,
  createHdWallet,
  type ComposedQuote,
  type HdWalletHandle,
} from '../../poc/bridge-settlement/index.js'

const FEED_PRICE = '100000000'
const FEE_BPS = 50
const NIS_VALIDITY = 90
const FILL_MARGIN = 20
const BRIDGE_TTL_MS = 180_000
const BRIDGE_EVM_KEY = hex.decode('5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a')
const RECIPIENT_KEY = hex.decode('7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6')
const BRIDGE_IDENTITY_SECRET = hex.decode('11'.repeat(32))
const EXACT_OUT = 1_000n

let arkade: E2eArkade
let user: ArkadeContext
let bridgeWallet: HdWalletHandle
let feed: Server
let feedUrl: string
let assetId: string
let solverPubkey: string
let dir: string
let mock: MockTyphoonBridge
let token: string
let recipient: string

const startFeed = async (price: string): Promise<{ server: Server; url: string }> => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ price }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('price feed did not bind a port')
  return { server, url: `http://127.0.0.1:${address.port}/price` }
}

const heldAsset = async (): Promise<{ assetId: string; amount: bigint } | null> => {
  const balance = await arkade.ctx.wallet.getBalance()
  const held = (balance.availableAssets ?? []) as { assetId: string; amount: bigint }[]
  const usable = held.find((entry) => BigInt(entry.amount) > 0n)
  return usable ? { assetId: usable.assetId, amount: BigInt(usable.amount) } : null
}

beforeAll(async () => {
  await requireStack('bridge settlement PoC', ['arkd', 'emulator'])
  if (!(await evmChainReady())) throw new Error(`anvil is not answering at ${evmRpcUrl()}`)
  await pinAnvilClock(evmRpc())
  arkade = await openArkade()
  await assertArkadeSpendable(arkade, 150_000)
  let held = await heldAsset()
  if (!held) {
    const issued = await arkade.ctx.wallet.assetManager.issue({
      amount: 1_000_000n,
      metadata: { ticker: 'USDCCX', decimals: 0 },
    })
    await poll(async () => ((await heldAsset())?.assetId === issued.assetId ? true : null), {
      attempts: 30,
      intervalMs: 2000,
      whenExhausted: 'minted asset never appeared in the solver wallet',
    })
    held = await heldAsset()
  }
  if (!held) throw new Error('solver wallet holds no asset')
  assetId = held.assetId
  solverPubkey = hex.encode(await arkade.ctx.identity.xOnlyPublicKey())
  const started = await startFeed(FEED_PRICE)
  feed = started.server
  feedUrl = started.url
  dir = tempStoreDir()

  user = await createArkadeContext({
    mnemonic: generateMnemonic(wordlist),
    databasePath: join(dir, 'user.sqlite'),
    operatorUrl: process.env.ARKADE_OPERATOR_URL ?? 'http://localhost:7070',
    esploraUrl: process.env.ARKADE_ESPLORA_URL ?? process.env.ESPLORA_URL,
    isMainnet: arkade.profile.isMainnet,
    arkadeHrp: arkade.profile.arkadeHrp,
    expectedArkdNetwork: arkade.profile.arkdNetwork,
  })
  bridgeWallet = await createHdWallet({
    mnemonic: generateMnemonic(wordlist),
    databasePath: join(dir, 'bridge.sqlite'),
    operatorUrl: process.env.ARKADE_OPERATOR_URL ?? 'http://localhost:7070',
    esploraUrl: process.env.ARKADE_ESPLORA_URL ?? process.env.ESPLORA_URL,
    isMainnet: arkade.profile.isMainnet,
  })
  const userAddress = await user.wallet.getAddress()
  await arkade.ctx.wallet.send({ address: userAddress, amount: 80_000 })
  await poll(async () => (Number((await user.wallet.getBalance()).available ?? 0) >= 80_000 ? true : null), {
    attempts: 30,
    intervalMs: 2000,
    whenExhausted: 'user wallet never received sats',
  })

  mock = new MockTyphoonBridge({
    ctx: bridgeWallet,
    wrappedAssetId: assetId,
    wrappedTicker: 'USDC-CX',
    chain: 'base',
    evmRpcUrl: evmRpcUrl(),
    evmPrivateKey: BRIDGE_EVM_KEY,
    fees: { serviceFeeBps: 30n, networkFee: 15n, minAmount: 100n },
    ttlMs: BRIDGE_TTL_MS,
    identitySecret: BRIDGE_IDENTITY_SECRET,
  })
  await mock.start()
  token = mock.tokenAddress
  recipient = `0x${hex.encode(addressFromPrivateKey(RECIPIENT_KEY))}`
}, SETUP_TIMEOUT_MS)

afterAll(async () => {
  if (feed) await new Promise<void>((resolve) => feed.close(() => resolve()))
  await mock?.stop()
  await user?.close()
  await bridgeWallet?.close()
  await arkade?.close()
})

const emulatorXOnly = (): Uint8Array => hex.decode(arkade.emulator.pubkey).slice(-32)

const derivation = (): OfferDerivation => ({
  serverPubkey: arkade.ctx.wallet.arkServerPublicKey,
  emulatorPubkey: emulatorXOnly(),
  hrp: arkade.profile.arkadeHrp,
  exitDelay: offerExitDelay(arkade.ctx.advertisedExitDelay),
  taker: hex.decode(solverPubkey),
})

const depositAt = async (offerPkScript: string): Promise<ObservedDeposit | null> =>
  largestOfferOutpoint(await liveOfferOutpoints(arkade.ctx, offerPkScript), null)

const market = (): AssetRfqMarket => ({
  base: null,
  quote: assetId,
  symbol: 'USDCCX',
  baseDecimals: 8,
  quoteDecimals: 0,
  feeBps: FEE_BPS,
  sellBase: { min: 1n, max: 10n ** 12n },
  buyBase: { min: 1n, max: 10n ** 12n },
  feedUrl,
  pricePath: '/price',
  carrierSats: arkade.ctx.dustSats,
})

interface Harness {
  solver: BridgeRouteSolver
  store: AssetRfqSwapStore
  routes: RouteStore
  adapter: TyphoonBridgeAdapter
  identity: { bridgeId: string; url: string; pubkey: string; evmAddress: string }
  tickAll: () => Promise<void>
}

const harness = async (over: { ttlMs?: number } = {}): Promise<Harness> => {
  if (over.ttlMs !== undefined) {
    await mock.stop()
    mock = new MockTyphoonBridge({
      ctx: bridgeWallet,
      wrappedAssetId: assetId,
      wrappedTicker: 'USDC-CX',
      chain: 'base',
      evmRpcUrl: evmRpcUrl(),
      evmPrivateKey: BRIDGE_EVM_KEY,
      fees: { serviceFeeBps: 30n, networkFee: 15n, minAmount: 100n },
      ttlMs: over.ttlMs,
      identitySecret: BRIDGE_IDENTITY_SECRET,
      tokenAddress: token,
    })
    await mock.start()
  }
  const markets = [market()]
  const swapStore = await AssetRfqSwapStore.open(join(dir, `nis-${randomBytes(6).toString('hex')}.sqlite`))
  const service = new AssetRfqSwapService({
    store: swapStore,
    markets,
    solverPubkey,
    quoteValiditySeconds: NIS_VALIDITY,
    dustSats: arkade.ctx.dustSats,
    deriveOffer: offerScriptFrom(derivation()),
    depositAt: (offerPkScript) => depositAt(offerPkScript),
    balance: async () => offerInventoryFrom(await arkade.ctx.wallet.getBalance()) as ReadonlyMap<AssetLeg, bigint>,
    fetchPrice: createPriceFeed(),
    settle: quotedOfferSettleFor({ ctx: arkade.ctx, emulatorUrl: arkade.emulator.url, derivation: derivation() }),
  })
  const identity = {
    bridgeId: 'mock-typhoon',
    url: mock.url,
    pubkey: mock.identityPubkey,
    evmAddress: mock.evmAddress,
  }
  const mapping = new EquivalenceMap([
    {
      bridgeId: 'mock-typhoon',
      arkadeAssetId: assetId,
      wrappedTicker: 'USDC-CX',
      chain: 'base',
      token,
      decimals: 6,
    },
  ])
  const adapter = new TyphoonBridgeAdapter(identity, mapping)
  return {
    solver: new BridgeRouteSolver({
      adapter,
      assetRfq: service,
      nisValiditySeconds: NIS_VALIDITY,
      fillMarginSeconds: FILL_MARGIN,
    }),
    store: swapStore,
    routes: new RouteStore(join(dir, `routes-${randomBytes(6).toString('hex')}.json`)),
    adapter,
    identity,
    tickAll: async () => {
      await service.tickAll()
      await mock.tick()
    },
  }
}

const userKey = async (): Promise<string> => hex.encode(await user.identity.xOnlyPublicKey())

const quoteExactOut = async (h: Harness, recipientAddr = recipient): Promise<ComposedQuote> =>
  h.solver.quote({
    amount: EXACT_OUT,
    amountSide: 'to',
    recipient: recipientAddr,
    chain: 'base',
    token,
    makerPublicKey: await userKey(),
    publicTo: `eip155:8453/erc20:${token}`,
  })

const verifyInput = async (h: Harness, quote: ComposedQuote, recipientAddr = recipient) => ({
  quote,
  identity: h.identity,
  adapter: h.adapter,
  expectedRecipient: recipientAddr,
  expectedAssetId: assetId,
  expectedTicker: 'USDC-CX',
  expectedToken: token,
  expectedChain: 'base',
  makerPublicKey: await userKey(),
  fillMarginSeconds: FILL_MARGIN,
})

const driveNis = (h: Harness, rfqId: string, state: AssetRfqSwapRow['state']): Promise<AssetRfqSwapRow> =>
  poll(
    async () => {
      await h.tickAll()
      const row = await h.store.findByRfqId(rfqId)
      if (!row) return null
      if (row.state === state) return row
      if (row.state !== 'quoted' && row.state !== 'funded' && row.state !== 'filling') {
        throw new GiveUp(`${rfqId} ended ${row.state}, not ${state}: ${row.failureReason ?? 'no reason'}`)
      }
      return null
    },
    { attempts: 40, intervalMs: 2000, whenExhausted: `${rfqId} never reached ${state}` },
  )

const trackUntil = (h: Harness, routeId: string, state: string) =>
  poll(
    async () => {
      await h.tickAll()
      const record = await trackRoute(
        {
          store: h.routes,
          adapter: h.adapter,
          evmRpcUrl: evmRpcUrl(),
          token,
          bridgeEvmAddress: h.identity.evmAddress,
          minConfirmations: 1,
          nisFilled: async (rfqId) => {
            const row = await h.store.findByRfqId(rfqId)
            return { filled: row?.state === 'filled', fillTxid: row?.fillTxid ?? undefined }
          },
        },
        routeId,
      )
      return record.state === state ? record : null
    },
    { attempts: 40, intervalMs: 2000, whenExhausted: `${routeId} never reached ${state}` },
  )

describe('e2e composable bridge settlement — Arkade BTC to external USDC', () => {
  it(
    'settles an exact-out swap, pays the bridge treasury, and delivers net USDC without a user claim',
    async () => {
      const h = await harness()
      const before = await erc20Balance(evmRpc(), token, recipient)
      const userAssetsBefore = offerInventoryFrom(await user.wallet.getBalance())
      const quote = await quoteExactOut(h)
      expect(quote.public_from).toBe('arkade:BTC')
      expect(quote.public_to).toBe(`eip155:8453/erc20:${token}`)
      expect(quote.to_amount).toBe(EXACT_OUT.toString())
      expect(nisHopOf(quote).receive_address).toBe(bridgeHopOf(quote).deposit_target)
      expect(nisHopOf(quote).maker_public_key).toBe(await userKey())
      expect(nisHopOf(quote).receive_address).not.toBe(await user.wallet.getAddress())

      const funded = await acceptAndFund({
        wallet: user.wallet,
        store: h.routes,
        emulatorPubkey: arkade.emulator.pubkey,
        verify: await verifyInput(h, quote),
      })
      expect(funded.fundingTxid).toMatch(/^[0-9a-f]{64}$/)
      expect(h.routes.get(quote.route_id)?.fundingTxid).toBe(funded.fundingTxid)

      const filled = await driveNis(h, nisHopOf(quote).rfq_id, 'filled')
      const { txs } = await arkade.ctx.wallet.indexerProvider.getVirtualTxs([filled.fillTxid!])
      const fill = Transaction.fromPSBT(base64.decode(txs[0]!))
      const treasuryScript = hex.encode(ArkAddress.decode(bridgeHopOf(quote).deposit_target).pkScript)
      const userScript = hex.encode(ArkAddress.decode(await user.wallet.getAddress()).pkScript)
      expect(hex.encode(fill.getOutput(0)!.script!)).toBe(treasuryScript)
      expect(hex.encode(fill.getOutput(0)!.script!)).not.toBe(userScript)
      expect(fill.getOutput(0)!.amount).toBe(ASSET_CARRIER_SATS)

      const settled = await trackUntil(h, quote.route_id, 'settled')
      expect(settled.payoutTxHash).toMatch(/^0x[0-9a-fA-F]{64}$/)
      const after = await erc20Balance(evmRpc(), token, recipient)
      expect(after - before).toBe(EXACT_OUT)
      const userAssetsAfter = offerInventoryFrom(await user.wallet.getBalance())
      expect(userAssetsAfter.get(assetId) ?? 0n).toBe(userAssetsBefore.get(assetId) ?? 0n)

      await expect(
        acceptAndFund({
          wallet: user.wallet,
          store: h.routes,
          emulatorPubkey: arkade.emulator.pubkey,
          verify: await verifyInput(h, quote),
        }),
      ).rejects.toThrow(/already funded/)

      await h.tickAll()
      await mock.tick()
      expect(await erc20Balance(evmRpc(), token, recipient)).toBe(after)
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'refuses to fund after the bridge quote expires',
    async () => {
      const h = await harness()
      const quote = await quoteExactOut(h)
      mock.expireQuote(bridgeHopOf(quote).quote_id)
      await expect(
        acceptAndFund({
          wallet: user.wallet,
          store: h.routes,
          emulatorPubkey: arkade.emulator.pubkey,
          verify: await verifyInput(h, quote),
        }),
      ).rejects.toThrow(/expired/)
      expect(h.routes.get(quote.route_id)?.fundingTxid).toBeUndefined()
      expect(h.routes.get(quote.route_id)?.state).not.toBe('funded')
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'leaves the route unresolved when the bridge expires after funding and the NIS still fills',
    async () => {
      const h = await harness()
      const quote = await quoteExactOut(h)
      await acceptAndFund({
        wallet: user.wallet,
        store: h.routes,
        emulatorPubkey: arkade.emulator.pubkey,
        verify: await verifyInput(h, quote),
      })
      mock.expireQuote(bridgeHopOf(quote).quote_id)
      await driveNis(h, nisHopOf(quote).rfq_id, 'filled')
      const tracked = await trackUntil(h, quote.route_id, 'unresolved')
      expect(tracked.failureReason).toMatch(/not refunded/)
      expect(tracked.state).not.toBe('settled')
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'rejects a substituted bridge deposit address before funding',
    async () => {
      const h = await harness()
      const quote = await quoteExactOut(h)
      const tampered = structuredClone(quote)
      tampered.hops[1].deposit_target = await user.wallet.getAddress()
      tampered.hops[0].receive_address = tampered.hops[1].deposit_target
      await expect(verifyComposedQuote(await verifyInput(h, tampered))).rejects.toThrow(
        /treasury|signature|substituted/,
      )
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'rejects a wrong wrapped asset or external recipient before funding',
    async () => {
      const h = await harness()
      const quote = await quoteExactOut(h)
      const wrongAsset = structuredClone(quote)
      wrongAsset.wrapped_asset_id = 'ab'.repeat(34)
      wrongAsset.hops[1].wrapped_asset_id = 'ab'.repeat(34)
      await expect(verifyComposedQuote(await verifyInput(h, wrongAsset))).rejects.toThrow(/wrapped asset/)

      const wrongRecipient = structuredClone(quote)
      wrongRecipient.recipient = `0x${'22'.repeat(20)}`
      wrongRecipient.hops[1].recipient = wrongRecipient.recipient
      await expect(verifyComposedQuote(await verifyInput(h, wrongRecipient))).rejects.toThrow(/recipient/)
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'lets the user cancel an unfilled NIS and recover BTC',
    async () => {
      const h = await harness()
      const before = Number((await user.wallet.getBalance()).available ?? 0)
      const quote = await quoteExactOut(h)
      const funded = await acceptAndFund({
        wallet: user.wallet,
        store: h.routes,
        emulatorPubkey: arkade.emulator.pubkey,
        verify: await verifyInput(h, quote),
      })
      await poll(async () => ((await depositAt(nisHopOf(quote).offer_pk_script)) !== null ? true : null), {
        attempts: 30,
        intervalMs: 2000,
        whenExhausted: 'NIS deposit never appeared',
      })
      await cancelUnfilled(user.wallet, h.routes, quote.route_id)
      await poll(
        async () =>
          Number((await user.wallet.getBalance()).available ?? 0) > before - Number(nisHopOf(quote).from_amount)
            ? true
            : null,
        { attempts: 30, intervalMs: 2000, whenExhausted: 'cancelled BTC never returned to the user' },
      )
      expect(h.routes.get(quote.route_id)?.state).toBe('cancelled')
      expect(funded.fundingTxid).toBeTruthy()
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'leaves the route unresolved when the bridge fails after the NIS fill',
    async () => {
      const h = await harness()
      mock.setFailPayouts(true)
      const before = await erc20Balance(evmRpc(), token, recipient)
      const userBefore = Number((await user.wallet.getBalance()).available ?? 0)
      const quote = await quoteExactOut(h)
      await acceptAndFund({
        wallet: user.wallet,
        store: h.routes,
        emulatorPubkey: arkade.emulator.pubkey,
        verify: await verifyInput(h, quote),
      })
      await driveNis(h, nisHopOf(quote).rfq_id, 'filled')
      const tracked = await trackUntil(h, quote.route_id, 'unresolved')
      expect(tracked.failureReason).toMatch(/not refunded/)
      expect(await erc20Balance(evmRpc(), token, recipient)).toBe(before)
      const userAfter = Number((await user.wallet.getBalance()).available ?? 0)
      expect(userAfter).toBeLessThan(userBefore)
      mock.setFailPayouts(false)
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'settles an exact-in swap and delivers the quoted net USDC',
    async () => {
      const h = await harness()
      const before = await erc20Balance(evmRpc(), token, recipient)
      const quote = await h.solver.quote({
        amount: 8_000n,
        amountSide: 'from',
        recipient,
        chain: 'base',
        token,
        makerPublicKey: await userKey(),
      })
      expect(BigInt(quote.from_amount)).toBe(8_000n)
      expect(BigInt(quote.to_amount)).toBeGreaterThan(0n)
      expect(BigInt(quote.to_amount)).toBeLessThan(BigInt(nisHopOf(quote).to_amount))
      await acceptAndFund({
        wallet: user.wallet,
        store: h.routes,
        emulatorPubkey: arkade.emulator.pubkey,
        verify: await verifyInput(h, quote),
      })
      await driveNis(h, nisHopOf(quote).rfq_id, 'filled')
      const settled = await trackUntil(h, quote.route_id, 'settled')
      expect(settled.payoutTxHash).toMatch(/^0x[0-9a-fA-F]{64}$/)
      expect((await erc20Balance(evmRpc(), token, recipient)) - before).toBe(BigInt(quote.to_amount))
      await h.store.close()
    },
    SWAP_TIMEOUT_MS,
  )
})
