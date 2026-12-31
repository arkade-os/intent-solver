import { describe, expect, it } from 'vitest'
import { depositForNet, payoutOf, serviceFeeOf } from '../../poc/bridge-settlement/fees.js'
import { EquivalenceMap } from '../../poc/bridge-settlement/mapping.js'
import { bindingMessage, pubkeyOf, signBinding, verifyBinding } from '../../poc/bridge-settlement/identity.js'
import { RouteStore } from '../../poc/bridge-settlement/persist.js'
import { observeExternalReceipt } from '../../poc/bridge-settlement/evm.js'
import { bridgeHopOf, nisHopOf } from '../../poc/bridge-settlement/solver.js'
import type { ComposedQuote } from '../../poc/bridge-settlement/types.js'
import { LightningBridgeAdapter } from '../../poc/bridge-settlement/lightningBridgeAdapter.js'
import { BridgeOrderStore } from '../../poc/bridge-settlement/orderStore.js'
import type { BridgingClient } from '../../poc/bridge-settlement/lightningBridgeTypes.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

describe('bridge settlement fees', () => {
  it('uses integer arithmetic for percentage and fixed fees', () => {
    expect(serviceFeeOf(10_000n, 30n)).toBe(30n)
    expect(payoutOf(10_000n, 30n, 15n)).toBe(9_955n)
    expect(payoutOf(10n, 30n, 15n)).toBe(0n)
  })

  it('inverts exact-out so the net payout covers the requested amount', () => {
    const deposit = depositForNet(9_955n, 30n, 15n, 1n)
    expect(payoutOf(deposit, 30n, 15n)).toBeGreaterThanOrEqual(9_955n)
    expect(payoutOf(deposit - 1n, 30n, 15n)).toBeLessThan(9_955n)
  })

  it('never returns a deposit below the bridge minimum', () => {
    expect(depositForNet(10n, 0n, 0n, 100n)).toBe(100n)
  })
})

describe('bridge settlement binding', () => {
  it('maps a public token to a wrapped AssetId without using the ticker as identity', () => {
    const map = new EquivalenceMap([
      {
        bridgeId: 'mock-typhoon',
        arkadeAssetId: 'aa'.repeat(34),
        wrappedTicker: 'USDC-CX',
        chain: 'base',
        token: '0xabc',
        decimals: 6,
      },
    ])
    expect(map.byPublicTo('base', '0xABC').arkadeAssetId).toBe('aa'.repeat(34))
    expect(() => map.byPublicTo('base', '0xdef')).toThrow(/no equivalence/)
  })

  it('rejects a deposit instruction signed by a different identity', () => {
    const secret = randomBytes(32)
    const other = randomBytes(32)
    const quote = {
      id: 'q1',
      type: 'unwrap' as const,
      chain: 'base',
      ticker: 'USDC-CX',
      receiver: '0x' + '11'.repeat(20),
      treasury: 'tark1example',
      min_amount: '100',
      service_fee_bps: 30,
      network_fee_amount: '15',
      expiry: 1,
      wrapped_asset_id: 'aa'.repeat(34),
      refunds_short_deposit: false,
      refunds_excess_deposit: false,
      signature: signBinding(
        {
          id: 'q1',
          type: 'unwrap',
          chain: 'base',
          ticker: 'USDC-CX',
          receiver: '0x' + '11'.repeat(20),
          treasury: 'tark1example',
          min_amount: '100',
          service_fee_bps: 30,
          network_fee_amount: '15',
          expiry: 1,
          wrapped_asset_id: 'aa'.repeat(34),
          refunds_short_deposit: false,
          refunds_excess_deposit: false,
        },
        secret,
      ),
      identity_pubkey: pubkeyOf(secret),
    }
    expect(() => verifyBinding(quote, pubkeyOf(secret))).not.toThrow()
    expect(() => verifyBinding(quote, pubkeyOf(other))).toThrow(/pinned identity/)
    expect(bindingMessage(quote).byteLength).toBeGreaterThan(10)
  })

  it('persists a route before any funding identifier exists', () => {
    const store = new RouteStore(join(mkdtempSync(join(tmpdir(), 'bridge-poc-')), 'routes.json'))
    const routeId = 'ab'.repeat(16)
    store.put({
      routeId,
      state: 'quoted',
      quote: {
        v: 1,
        type: 'composed_bridge_quote',
        route_id: routeId,
        amount_side: 'to',
        public_from: 'arkade:BTC',
        public_to: 'eip155:8453/erc20:0xabc',
        from_amount: '1',
        to_amount: '1',
        recipient: '0x' + '11'.repeat(20),
        wrapped_asset_id: 'aa'.repeat(34),
        valid_until: 1,
        hops: [
          {
            kind: 'nis',
            pair: 'arkade:BTC->arkade:' + 'aa'.repeat(34),
            rfq_id: 'bb'.repeat(32),
            from_amount: '1',
            to_amount: '1',
            solver_pubkey: 'cc'.repeat(32),
            valid_until: 1,
            receive_address: 'tark1',
            maker_public_key: 'dd'.repeat(32),
            offer_address: 'tark1offer',
            offer_pk_script: 'ee'.repeat(34),
          },
          {
            kind: 'bridge',
            bridge_id: 'mock-typhoon',
            quote_id: 'q1',
            wrapped_asset_id: 'aa'.repeat(34),
            wrapped_amount: '1',
            deposit_target: 'tark1',
            ticker: 'USDC-CX',
            chain: 'base',
            token: '0xabc',
            recipient: '0x' + '11'.repeat(20),
            min_amount: '1',
            service_fee_bps: 30,
            network_fee_amount: '15',
            expiry_ms: 1,
            refunds_short_deposit: false,
            refunds_excess_deposit: false,
            identity_pubkey: 'ff'.repeat(32),
            signature: '00'.repeat(64),
          },
        ],
      },
    })
    expect(store.get(routeId)?.fundingTxid).toBeUndefined()
    const stored = store.get(routeId)?.quote
    expect(stored && 'wrapped_asset_id' in stored ? stored.hops[1].deposit_target : undefined).toBe('tark1')
    expect(() => store.get('__proto__')).toThrow(/route id/)
  })

  it('rejects a composed quote whose hops are missing or reversed', () => {
    const quote = { hops: [] } as unknown as ComposedQuote
    expect(() => nisHopOf(quote)).toThrow(/NIS hop/)
    expect(() => bridgeHopOf(quote)).toThrow(/bridge hop/)
  })

  it('rejects a payout whose Transfer sender is not the pinned bridge account', async () => {
    const token = '0x' + '11'.repeat(20)
    const from = '0x' + '22'.repeat(20)
    const recipient = '0x' + '33'.repeat(20)
    const topic = (address: string) => `0x${'0'.repeat(24)}${address.slice(2)}`
    const rpc = async (method: string) => {
      if (method === 'eth_getTransactionReceipt') {
        return {
          status: '0x1',
          blockNumber: '0x1',
          to: token,
          logs: [
            {
              address: token,
              topics: [
                '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                topic('0x' + '44'.repeat(20)),
                topic(recipient),
              ],
              data: '0x3e8',
            },
          ],
        }
      }
      if (method === 'eth_blockNumber') return '0x1'
      throw new Error(method)
    }
    const observation = await observeExternalReceipt(rpc, '0xabc', {
      token,
      from,
      recipient,
      amount: 1000n,
      minConfirmations: 1,
    })
    expect(observation.kind).toBe('mismatch')
  })

  it('refuses a Lightning bridge exact-out request', async () => {
    const client: BridgingClient = {
      getRoutes: async () => ({ routes: [] }),
      createBridge: async () => {
        throw new Error('createBridge should not run')
      },
      getBridgeStatus: async () => ({ status: 'created', amountOut: null, payoutTxHash: null }),
    }
    const adapter = new LightningBridgeAdapter({
      client,
      orders: new BridgeOrderStore(join(mkdtempSync(join(tmpdir(), 'bridge-poc-')), 'orders.json')),
      identitySecret: randomBytes(32),
    })
    await expect(
      adapter.prepare({
        recipient: '0x' + '11'.repeat(20),
        chain: 'base',
        token: '0x' + '22'.repeat(20),
        amount: 1000n,
        amountSide: 'to',
        refundDestination: 'tark1refund',
      }),
    ).rejects.toThrow(/exact output/)
  })
})
