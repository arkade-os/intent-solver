/**
 * E2E — Lightning-funded bridge settlement.
 *
 * Arkade BTC → HTLC → Lightning BTC → mock Lightning bridge → USDC on Anvil.
 * The mock issues a real counterparty invoice and pays ERC-20 only after that
 * invoice settles. Needs arkd, the emulator, both LND nodes, and anvil.
 */

import { schnorr } from '@noble/curves/secp256k1.js'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hex } from '@scure/base'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { addressFromPrivateKey } from '@arkade-os/solver-rails-evm/evm/transaction.js'
import { SwapStore } from '@arkade-os/solver-corridors/db/swaps.js'
import { arkadeOpsFromContext } from '@arkade-os/solver-corridors/send/arkadeOps.js'
import { SendSwapService } from '@arkade-os/solver-corridors/send/orchestrator.js'
import { poll } from '@arkade-os/solver-core/util/poll.js'
import { requireStack } from './support/preflight.js'
import { counterpartyInvoice, counterpartyInvoiceState, cancelCounterpartyInvoice } from './support/counterparty.js'
import {
  assertArkadeSpendable,
  openArkade,
  openSolverLightning,
  SETUP_TIMEOUT_MS,
  SWAP_TIMEOUT_MS,
  tempStoreDir,
  type E2eArkade,
} from './support/stack.js'
import { evmChainReady, evmRpc, evmRpcUrl, pinAnvilClock } from './support/evmChain.js'
import {
  LightningBridgeAdapter,
  BridgeOrderStore,
  LightningBridgeRouteSolver,
  MockBridgingClient,
  RouteStore,
  acceptAndFundLightning,
  erc20Balance,
  lightningBridgeHopOf,
  lightningHopOf,
  trackLightningRoute,
  verifyLightningComposedQuote,
  type LightningComposedQuote,
} from '../../poc/bridge-settlement/index.js'

const CLIENT_REFUND_PUBKEY = hex.encode(schnorr.getPublicKey(new Uint8Array(32).fill(11)))
const BRIDGE_EVM_KEY = hex.decode('5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a')
const BRIDGE_IDENTITY_SECRET = hex.decode('22'.repeat(32))
const AMOUNT_SATS = 5_000n

let arkade: E2eArkade
let store: SwapStore
let ln: Awaited<ReturnType<typeof openSolverLightning>>
let mock: MockBridgingClient
let token: string
let recipient: string
let dir: string

const bridgeEvmAddress = (): string => `0x${hex.encode(addressFromPrivateKey(BRIDGE_EVM_KEY))}`

beforeAll(async () => {
  await requireStack('lightning bridge settlement', ['arkd', 'emulator', 'lnd', 'ln-counterparty'])
  if (!(await evmChainReady())) throw new Error(`anvil is not answering at ${evmRpcUrl()}`)
  await pinAnvilClock(evmRpc())
  arkade = await openArkade()
  await assertArkadeSpendable(arkade, 40_000)
  dir = tempStoreDir()
  store = await SwapStore.open(join(dir, 'swaps.sqlite'))
  ln = await openSolverLightning()
  mock = new MockBridgingClient({
    issueInvoice: (amountSats, expirySeconds) => counterpartyInvoice(amountSats, expirySeconds),
    invoiceState: async (paymentHash) => {
      const view = await counterpartyInvoiceState(paymentHash)
      return { settled: view.settled, state: view.state }
    },
    evmRpcUrl: evmRpcUrl(),
    evmPrivateKey: BRIDGE_EVM_KEY,
    priceTtlSeconds: 180,
    invoiceExpirySeconds: 3600,
  })
  await mock.start()
  token = mock.tokenAddress
  recipient = `0x${hex.encode(addressFromPrivateKey(hex.decode('7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6')))}`
}, SETUP_TIMEOUT_MS)

afterAll(async () => {
  await store?.close()
  await ln?.close()
  await arkade?.close()
})

let arkadeOps: Awaited<ReturnType<typeof arkadeOpsFromContext>>

const lightningService = (): SendSwapService =>
  new SendSwapService({
    store,
    ln,
    arkade: arkadeOps,
    network: arkade.network,
    limits: arkade.limits,
    invoicePrefix: arkade.profile.invoicePrefix,
    maxExposedSats: arkade.maxExposedSats,
    totalCommitted: () => store.committedSats(),
    admission: new AdmissionControl(),
  })

interface Harness {
  solver: LightningBridgeRouteSolver
  adapter: LightningBridgeAdapter
  routes: RouteStore
  orders: BridgeOrderStore
}

const harness = async (): Promise<Harness> => {
  if (!arkadeOps) arkadeOps = await arkadeOpsFromContext(arkade.ctx, arkade.emulator)
  const orders = new BridgeOrderStore(join(dir, `orders-${randomBytes(4).toString('hex')}.json`))
  const adapter = new LightningBridgeAdapter({
    client: mock,
    orders,
    identitySecret: BRIDGE_IDENTITY_SECRET,
  })
  return {
    adapter,
    orders,
    routes: new RouteStore(join(dir, `routes-${randomBytes(4).toString('hex')}.json`)),
    solver: new LightningBridgeRouteSolver({
      adapter,
      lightning: lightningService(),
      fillMarginSeconds: 20,
    }),
  }
}

const refundAddress = async (): Promise<string> => arkade.ctx.wallet.getAddress()

const quoteIn = async (h: Harness): Promise<LightningComposedQuote> =>
  h.solver.quote({
    amountSats: AMOUNT_SATS,
    amountSide: 'from',
    recipient,
    chain: 'base',
    token,
    refundAddress: await refundAddress(),
    clientRefundPubkey: CLIENT_REFUND_PUBKEY,
    publicTo: `eip155:8453/erc20:${token}`,
  })

const verifyInput = async (
  h: Harness,
  quote: LightningComposedQuote,
  over: Partial<{ recipient: string; token: string; chain: string }> = {},
) => ({
  quote,
  pinnedPubkey: h.adapter.identityPubkey,
  expectedRecipient: over.recipient ?? recipient,
  expectedToken: over.token ?? token,
  expectedChain: over.chain ?? 'base',
  expectedRefundDestination: await refundAddress(),
})

const lockupParams = () => ({
  serverPubkey: arkade.ctx.wallet.arkServerPublicKey,
  emulatorPubkey: hex.decode(arkade.emulator.pubkey).slice(-32),
  claimDelay: arkade.ctx.unilateralDelays.unilateralClaimDelay,
  refundWithoutServerDelay: arkade.ctx.unilateralDelays.unilateralRefundDelay,
  hrp: arkade.profile.arkadeHrp,
})

const trackUntil = (h: Harness, routeId: string, state: string, driveBridge = true) =>
  poll(
    async () => {
      await lightningService().tickAll()
      if (driveBridge) await mock.tick()
      const record = await trackLightningRoute(
        {
          store: h.routes,
          adapter: h.adapter,
          evmRpcUrl: evmRpcUrl(),
          token,
          bridgeEvmAddress: bridgeEvmAddress(),
          minConfirmations: 1,
          swapOf: async (swapId) => store.get(swapId),
          driveSwap: (swapId) => lightningService().tick(swapId),
        },
        routeId,
      )
      return record.state === state ? record : null
    },
    { attempts: 40, intervalMs: 2000, whenExhausted: `${routeId} never reached ${state}` },
  )

describe('e2e Lightning-funded bridge settlement', () => {
  it(
    'delivers USDC after the solver pays the Lightning bridge invoice and claims the HTLC',
    async () => {
      const h = await harness()
      const before = await erc20Balance(evmRpc(), token, recipient)
      const quote = await quoteIn(h)
      expect(quote.public_from).toBe('arkade:BTC')
      expect(quote.composition).toBe('lightning_bridge')
      expect(quote.output_guarantee).toBe('minimum')
      expect(lightningHopOf(quote).invoice).toBe(lightningBridgeHopOf(quote).invoice)
      expect(h.orders.get(lightningBridgeHopOf(quote).order_id)?.statusToken).toBeTruthy()
      expect(JSON.stringify(quote)).not.toContain(h.orders.get(lightningBridgeHopOf(quote).order_id)!.statusToken)

      await acceptAndFundLightning({
        wallet: arkade.ctx.wallet,
        store: h.routes,
        verify: await verifyInput(h, quote),
        lockup: lockupParams(),
      })
      const settled = await trackUntil(h, quote.route_id, 'settled')
      expect(settled.payoutTxHash).toMatch(/^0x[0-9a-fA-F]{64}$/)
      expect((await erc20Balance(evmRpc(), token, recipient)) - before).toBe(BigInt(quote.to_amount))
      const paid = await counterpartyInvoiceState(lightningHopOf(quote).payment_hash)
      expect(paid.settled).toBe(true)

      await expect(
        acceptAndFundLightning({
          wallet: arkade.ctx.wallet,
          store: h.routes,
          verify: await verifyInput(h, quote),
          lockup: lockupParams(),
        }),
      ).rejects.toThrow(/already funded/)

      const again = await trackLightningRoute(
        {
          store: h.routes,
          adapter: h.adapter,
          evmRpcUrl: evmRpcUrl(),
          token,
          bridgeEvmAddress: bridgeEvmAddress(),
          minConfirmations: 1,
          swapOf: async (swapId) => store.get(swapId),
          driveSwap: (swapId) => lightningService().tick(swapId),
        },
        quote.route_id,
      )
      expect(again.state).toBe('settled')
      expect(await erc20Balance(evmRpc(), token, recipient)).toBe(before + BigInt(quote.to_amount))
    },
    SWAP_TIMEOUT_MS,
  )

  it('serves the same public pair as the NIS bridge composition', async () => {
    const h = await harness()
    const quote = await quoteIn(h)
    expect(quote.public_from).toBe('arkade:BTC')
    expect(quote.public_to).toBe(`eip155:8453/erc20:${token}`)
    expect(quote.hops[0].kind).toBe('lightning_htlc')
    expect(quote.hops[1].funding_kind).toBe('lightning')
    expect('wrapped_asset_id' in quote).toBe(false)
  })

  it('rejects a substituted invoice before funding', async () => {
    const h = await harness()
    const quote = await quoteIn(h)
    const other = await counterpartyInvoice(Number(AMOUNT_SATS))
    const hop = lightningBridgeHopOf(quote)
    hop.invoice = other.invoice
    lightningHopOf(quote).invoice = other.invoice
    await expect(
      acceptAndFundLightning({
        wallet: arkade.ctx.wallet,
        store: h.routes,
        verify: await verifyInput(h, quote),
        lockup: lockupParams(),
      }),
    ).rejects.toThrow(/payment hash|signature|invoice/)
    expect(h.routes.get(quote.route_id)?.fundingTxid).toBeUndefined()
  })

  it('rejects a wrong recipient, token, or chain before funding', async () => {
    const h = await harness()
    const quote = await quoteIn(h)
    const wrongRecipient = await verifyInput(h, quote, { recipient: `0x${'11'.repeat(20)}` })
    const wrongToken = await verifyInput(h, quote, { token: `0x${'22'.repeat(20)}` })
    const wrongChain = await verifyInput(h, quote, { chain: 'ethereum' })
    expect(() => verifyLightningComposedQuote(wrongRecipient)).toThrow(/recipient/)
    expect(() => verifyLightningComposedQuote(wrongToken)).toThrow(/token/)
    expect(() => verifyLightningComposedQuote(wrongChain)).toThrow(/chain/)
  })

  it('refuses an expired bridge price while the invoice is still valid', async () => {
    const h = await harness()
    const quote = await quoteIn(h)
    mock.expirePrice(lightningBridgeHopOf(quote).order_id)
    expect(lightningBridgeHopOf(quote).invoice_expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000))
    const expired = {
      ...(await verifyInput(h, quote)),
      nowSeconds: lightningBridgeHopOf(quote).price_expires_at + 1,
    }
    expect(() => verifyLightningComposedQuote(expired)).toThrow(/price has expired/)
  })

  it('rejects an exact-out request the Lightning bridge adapter cannot guarantee', async () => {
    const h = await harness()
    await expect(
      h.solver.quote({
        amountSats: 1_000n,
        amountSide: 'to',
        recipient,
        chain: 'base',
        token,
        refundAddress: await refundAddress(),
        clientRefundPubkey: CLIENT_REFUND_PUBKEY,
      }),
    ).rejects.toThrow(/exact output/)
  })

  it(
    'recovers the Arkade HTLC when the Lightning payment fails',
    async () => {
      const h = await harness()
      const quote = await quoteIn(h)
      await cancelCounterpartyInvoice(lightningHopOf(quote).payment_hash)
      const before = Number((await arkade.ctx.wallet.getBalance()).available ?? 0)
      await acceptAndFundLightning({
        wallet: arkade.ctx.wallet,
        store: h.routes,
        verify: await verifyInput(h, quote),
        lockup: lockupParams(),
      })
      const tracked = await trackUntil(h, quote.route_id, 'cancelled')
      expect(tracked.failureReason).toMatch(/refund/)
      const swap = await store.get(lightningHopOf(quote).swap_id)
      expect(swap?.claimArkTxid ?? null).toBeNull()
      expect(swap?.refundOutcome).toBe('pushed')
      const after = Number((await arkade.ctx.wallet.getBalance()).available ?? 0)
      expect(after).toBeGreaterThan(before - Number(AMOUNT_SATS))
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'leaves the route unresolved when the bridge fails after the Lightning payment',
    async () => {
      const h = await harness()
      mock.setFailDelivery(true)
      const before = await erc20Balance(evmRpc(), token, recipient)
      const quote = await quoteIn(h)
      await acceptAndFundLightning({
        wallet: arkade.ctx.wallet,
        store: h.routes,
        verify: await verifyInput(h, quote),
        lockup: lockupParams(),
      })
      const tracked = await trackUntil(h, quote.route_id, 'unresolved')
      expect(tracked.failureReason).toMatch(/not refunded/)
      expect(await erc20Balance(evmRpc(), token, recipient)).toBe(before)
      const swap = await store.get(lightningHopOf(quote).swap_id)
      expect(swap?.state).toBe('claimed')
    },
    SWAP_TIMEOUT_MS,
  )

  it(
    'keeps the route unknown while the external receipt is missing',
    async () => {
      const h = await harness()
      const quote = await quoteIn(h)
      await acceptAndFundLightning({
        wallet: arkade.ctx.wallet,
        store: h.routes,
        verify: await verifyInput(h, quote),
        lockup: lockupParams(),
      })
      const pending = await trackUntil(h, quote.route_id, 'unknown', false)
      expect(pending.failureReason).toMatch(/not yet observed/)
      const settled = await trackUntil(h, quote.route_id, 'settled')
      expect(settled.state).toBe('settled')
    },
    SWAP_TIMEOUT_MS,
  )
})
