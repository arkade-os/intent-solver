import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { AdminStore, adminDbPath, MARKET_SERVING_SEED } from '@arkade-os/solver-app/admin/db.js'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import {
  assetMarketKey,
  assetMarketPolicy,
  rfqSymbolFor,
  DEFAULT_SERVING,
  type AssetMarketConfig,
} from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { validateAssetMarket } from '@arkade-os/solver-core/core/assetMarketConfig.js'
import { assetRfqMarketsFrom } from '@arkade-os/solver-app/ops/assetRfqMarkets.js'

const CARRIER = { dustSats: 330n, pricedByDefault: false }

const USDA = 'aa'.repeat(34)
const OTHER = 'bb'.repeat(34)
const NAMED = [
  {
    symbol: 'USDA',
    assetId: USDA,
    enabled: { clientGivesAsset: true, clientGetsAsset: true },
    approvalThresholdUnits: null,
  },
]
const BOTH_CLOSED = [
  {
    symbol: 'USDA',
    assetId: USDA,
    enabled: { clientGivesAsset: false, clientGetsAsset: false },
    approvalThresholdUnits: null,
  },
]
// Shares USDA's derived stem: `rfqSymbolFor` reads only the first 7 and last 4 hex.
const TWIN = 'aaaaaaa' + 'b'.repeat(57) + 'aaaa'

const PRE_UPGRADE_TABLE = `CREATE TABLE admin_market (market_key TEXT PRIMARY KEY, base TEXT, quote TEXT,
     base_decimals INTEGER NOT NULL, quote_decimals INTEGER NOT NULL, feed_url TEXT NOT NULL,
     price_path TEXT NOT NULL, tolerance_bps INTEGER NOT NULL, fee_bps INTEGER NOT NULL,
     sell_base_min TEXT, sell_base_max TEXT, buy_base_min TEXT, buy_base_max TEXT,
     enabled INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`

const ONE_CLOSED = 'cc'.repeat(34)
const UNNAMED = 'dd'.repeat(34)
const LEG_A = 'ee'.repeat(34)
const LEG_B = 'ff'.repeat(34)
// Named/unnamed x both-open/one-closed/both-closed, plus an asset on both legs.
const SHAPES = [
  {
    symbol: 'USDA',
    assetId: USDA,
    enabled: { clientGivesAsset: true, clientGetsAsset: true },
    approvalThresholdUnits: null,
  },
  {
    symbol: 'USDB',
    assetId: ONE_CLOSED,
    enabled: { clientGivesAsset: false, clientGetsAsset: true },
    approvalThresholdUnits: null,
  },
  {
    symbol: 'USDC',
    assetId: OTHER,
    enabled: { clientGivesAsset: false, clientGetsAsset: false },
    approvalThresholdUnits: null,
  },
]

// An INSERT from a binary predating the serving columns: it names none of them.
const OLD_BINARY_INSERT = `INSERT INTO admin_market (market_key, base, quote, base_decimals, quote_decimals,
     feed_url, price_path, tolerance_bps, fee_bps, sell_base_min, sell_base_max, buy_base_min, buy_base_max,
     enabled, created_at, updated_at)
   VALUES (?, NULL, ?, 8, 6, 'https://feed.test/p', '/p', 10, 25, '1000', '1000000', '2000', '2000000', 1, 1, 1)`

const marketFixture = (): AssetMarketConfig => ({
  ...DEFAULT_SERVING,
  base: null,
  quote: USDA,
  baseDecimals: 8,
  quoteDecimals: 6,
  feedUrl: 'https://feed.test/p',
  pricePath: '/p',
  toleranceBps: 10,
  feeBps: 25,
  sellBase: null,
  buyBase: null,
  enabled: true,
})

const preUpgradeDriver = async (): Promise<SqlDriver> => {
  const driver = betterSqliteDriver(':memory:')
  await driver.exec(PRE_UPGRADE_TABLE)
  await driver.run(
    `INSERT INTO admin_market VALUES (?, NULL, ?, 8, 6, 'https://feed.test/p', '/p', 10, 25,
       '1000', '1000000', '2000', '2000000', 1, 1, 1)`,
    [assetMarketKey(null, USDA), USDA],
  )
  return driver
}

let now = 1_000_000
const clock = () => now
let store: AdminStore

beforeEach(async () => {
  now = 1_000_000
  store = await AdminStore.open(':memory:', clock)
})

afterEach(async () => {
  await store.close()
})

describe('stuck resolutions', () => {
  it('keeps one note per corridor and swap, the latest one', async () => {
    await store.resolveStuck('arkade:BTC->lightning:BTC', 'swap-1', 'first look')
    now += 60
    await store.resolveStuck('arkade:BTC->lightning:BTC', 'swap-1', 'client refunded, payment failed')
    await store.resolveStuck('lightning:BTC->arkade:BTC', 'swap-1', 'payout claimed, invoice expired')

    expect(await store.listStuckResolutions()).toEqual(
      expect.arrayContaining([
        {
          corridor: 'arkade:BTC->lightning:BTC',
          swapId: 'swap-1',
          note: 'client refunded, payment failed',
          resolvedAt: 1_000_060,
        },
        {
          corridor: 'lightning:BTC->arkade:BTC',
          swapId: 'swap-1',
          note: 'payout claimed, invoice expired',
          resolvedAt: 1_000_060,
        },
      ]),
    )
    expect(await store.listStuckResolutions()).toHaveLength(2)
  })
})

describe('adminDbPath', () => {
  it('follows the same suffixing rule as onchainDbPath and receiveDbPath', () => {
    expect(adminDbPath('.data/swaps.sqlite')).toBe('.data/swaps-admin.sqlite')
  })

  it('handles a path with no .sqlite extension, like its siblings', () => {
    expect(adminDbPath('/data/swaps')).toBe('/data/swaps-admin')
  })

  it('never collides with a swap database', () => {
    const swap = '/data/swaps.sqlite'
    expect(adminDbPath(swap)).not.toBe(swap)
    expect(adminDbPath(swap)).not.toBe('/data/swaps-onchain.sqlite')
    expect(adminDbPath(swap)).not.toBe('/data/swaps-receive.sqlite')
  })
})

describe('overrides', () => {
  it('round-trips a value', async () => {
    await store.setOverride('LN_SEND_FEE_BPS', '25')
    expect(await store.getOverrides()).toEqual({ LN_SEND_FEE_BPS: '25' })
  })

  it('starts empty', async () => {
    expect(await store.getOverrides()).toEqual({})
  })

  it('clears an override when set to null, rather than storing the string "null"', async () => {
    await store.setOverride('LN_SEND_FEE_BPS', '25')
    await store.setOverride('LN_SEND_FEE_BPS', null)
    expect(await store.getOverrides()).toEqual({})
  })

  it('overwrites rather than duplicating — the key is the identity', async () => {
    await store.setOverride('LN_SEND_FEE_BPS', '25')
    await store.setOverride('LN_SEND_FEE_BPS', '50')
    expect(await store.getOverrides()).toEqual({ LN_SEND_FEE_BPS: '50' })
  })

  it('keeps unrelated keys independent', async () => {
    await store.setOverride('LN_SEND_FEE_BPS', '25')
    await store.setOverride('ONCHAIN_SEND_MAX_SATS', '50000')
    await store.setOverride('LN_SEND_FEE_BPS', null)
    expect(await store.getOverrides()).toEqual({ ONCHAIN_SEND_MAX_SATS: '50000' })
  })
})

describe('the action audit log', () => {
  it('records an action and reads it back newest-first', async () => {
    await store.recordAction({ action: 'refund-now', target: 'swap-1', params: '{}', outcome: 'ok', detail: 'txid-a' })
    now += 5
    await store.recordAction({ action: 'pool-mint', target: null, params: '{}', outcome: 'error', detail: 'boom' })
    const rows = await store.listActions()
    expect(rows.map((r) => r.action)).toEqual(['pool-mint', 'refund-now'])
    expect(rows[0]).toMatchObject({ outcome: 'error', detail: 'boom', at: 1_000_005, target: null })
  })

  it('records a FAILED action too — that is the one an operator needs the record of', async () => {
    await store.recordAction({
      action: 'onchain-refund-now',
      target: 'swap-9',
      params: '{"id":"swap-9"}',
      outcome: 'error',
      detail: 'emulator refused to co-sign',
    })
    const [row] = await store.listActions()
    expect(row).toMatchObject({ outcome: 'error', detail: 'emulator refused to co-sign' })
  })

  it('orders deterministically when two actions share a timestamp', async () => {
    await store.recordAction({ action: 'first', target: null, params: '{}', outcome: 'ok', detail: null })
    await store.recordAction({ action: 'second', target: null, params: '{}', outcome: 'ok', detail: null })
    expect((await store.listActions()).map((r) => r.action)).toEqual(['second', 'first'])
  })

  it('honours a limit', async () => {
    for (let i = 0; i < 5; i++) {
      await store.recordAction({ action: `a${i}`, target: null, params: '{}', outcome: 'ok', detail: null })
      now += 1
    }
    expect(await store.listActions(2)).toHaveLength(2)
  })
})

describe('operator withdrawals', () => {
  const input = { id: 'withdraw-1', scope: 'scope-a', source: 'arkade', address: 'bc1-test', amountSats: 2_000_000 }

  it('keeps asset base units separate from the BTC that goes with them', async () => {
    const asset = { assetId: 'ab'.repeat(34), amount: '9007199254740993' }
    await store.createOperatorWithdrawal({ ...input, amountSats: 330, asset })
    const assetInput = `${'cd'.repeat(32)}:1`
    await store.transitionOperatorWithdrawal(input.id, 'preparing', 'sending', { feeSats: 0, assetInput })
    await store.transitionOperatorWithdrawal(input.id, 'sending', 'uncertain')
    expect(await store.pendingWithdrawalInputs(input.scope)).toEqual(new Set([assetInput]))
    expect(await store.pendingWithdrawalInputs('other')).toEqual(new Set())
    await store.createOperatorWithdrawal({ ...input, asset, id: 'later' })
    await expect(
      store.transitionOperatorWithdrawal('later', 'preparing', 'sending', { feeSats: 0, assetInput }),
    ).rejects.toThrow('an input for operator withdrawal later is already reserved')
    await store.transitionOperatorWithdrawal(input.id, 'uncertain', 'sent', { reference: 'ef'.repeat(32) })
    expect(await store.pendingWithdrawalInputs(input.scope)).toEqual(new Set())
    expect(await store.getOperatorWithdrawal(input.id)).toMatchObject({
      amountSats: 330,
      asset,
      feeSats: 0,
      assetInput,
    })
  })

  it('reports the winning state when two attempts advance the same withdrawal', async () => {
    await store.createOperatorWithdrawal(input)
    const send = () => store.transitionOperatorWithdrawal(input.id, 'preparing', 'sending', { btcInput: 'coin:1' })
    await Promise.all([
      expect(send()).resolves.toMatchObject({ state: 'sending' }),
      expect(send()).rejects.toThrow(/changed from preparing to sending/),
    ])
  })

  it('keeps every input claimed for the same wallet across restarts and rail changes', async () => {
    const driver = betterSqliteDriver(':memory:')
    try {
      const first = await AdminStore.open(driver, clock)
      const scope = (network = 'regtest', key = 'provider', ln = false) =>
        JSON.stringify([
          'excludes-user-lockups',
          network,
          'url',
          key,
          ln ? 'lnd' : 'fake',
          ln ? 'socket' : null,
          ln,
          !ln,
        ])
      const next = scope('regtest', 'provider', true)
      const assetInput = `${'cd'.repeat(32)}:1`
      const topUp = `${'ab'.repeat(32)}:2`
      const btcInput = `${'ef'.repeat(32)}:3`
      await first.createOperatorWithdrawal({ ...input, scope: scope(), asset: { assetId: USDA, amount: '10' } })
      await first.transitionOperatorWithdrawal(input.id, 'preparing', 'sending', {
        feeSats: 0,
        assetInput,
        additionalInputs: [topUp],
      })
      await first.transitionOperatorWithdrawal(input.id, 'sending', 'uncertain')
      const reopened = await AdminStore.open(driver, clock)
      expect(await reopened.pendingWithdrawalInputs(next)).toEqual(new Set([assetInput, topUp]))
      expect(await reopened.listOperatorWithdrawals(next, 0)).toEqual([])
      expect(await reopened.listOperatorWithdrawals(next, 0, 'reconciliation')).toMatchObject([{ id: input.id }])
      expect(await reopened.listOperatorWithdrawals(scope(), 0, 'reconciliation')).toHaveLength(1)
      expect(await reopened.pendingWithdrawalInputs(scope('regtest', 'other'))).toEqual(new Set())
      expect(await reopened.pendingWithdrawalInputs(scope('bitcoin'))).toEqual(new Set())
      await reopened.createOperatorWithdrawal({ ...input, id: 'later', scope: next })
      const send = () =>
        reopened.transitionOperatorWithdrawal('later', 'preparing', 'sending', {
          feeSats: 0,
          btcInput,
          additionalInputs: [topUp],
        })
      await expect(send()).rejects.toThrow(/already reserved/)
      expect((await reopened.getOperatorWithdrawal('later'))?.state).toBe('preparing')
      await reopened.transitionOperatorWithdrawal(input.id, 'uncertain', 'failed')
      await send()
      expect(await reopened.pendingWithdrawalInputs(scope())).toEqual(new Set([btcInput, topUp]))
    } finally {
      await driver.close()
    }
  })

  it('honours the recorded input of a pre-upgrade withdrawal after a backend change', async () => {
    const driver = betterSqliteDriver(':memory:')
    try {
      const first = await AdminStore.open(driver, clock)
      const identity = ['excludes-user-lockups', 'regtest', 'url', 'key']
      const scope = JSON.stringify([...identity, 'lnd', 'old', true, true])
      const next = JSON.stringify([...identity, 'lnd', 'new', true, true])
      const btcInput = `${'cd'.repeat(32)}:1`
      await first.createOperatorWithdrawal({ ...input, scope })
      await driver.run("UPDATE operator_withdrawal SET state = 'sending', btc_input = ? WHERE id = ?", [
        btcInput,
        input.id,
      ])
      const reopened = await AdminStore.open(driver, clock)
      expect(await reopened.pendingWithdrawalInputs(next)).toEqual(new Set([btcInput]))
      await reopened.createOperatorWithdrawal({ ...input, id: 'later', scope: next })
      await expect(
        reopened.transitionOperatorWithdrawal('later', 'preparing', 'sending', { feeSats: 0, btcInput }),
      ).rejects.toThrow(/already reserved/)
    } finally {
      await driver.close()
    }
  })

  it('allows concurrent openers to add the journal columns and their constraint', async () => {
    const driver = betterSqliteDriver(':memory:')
    const openPair = () => Promise.all([AdminStore.open(driver, clock), AdminStore.open(driver, clock)])
    try {
      const [first] = await openPair()
      await first.createOperatorWithdrawal(input)
      await driver.exec('ALTER TABLE operator_withdrawal DROP COLUMN asset_amount')
      const [writer, reader] = await openPair()
      expect(await reader.getOperatorWithdrawal(input.id)).toMatchObject(input)
      const asset = { assetId: USDA, amount: '51' }
      await writer.createOperatorWithdrawal({ ...input, id: 'asset', asset })
      expect((await reader.getOperatorWithdrawal('asset'))?.asset).toEqual(asset)
      await expect(driver.run("UPDATE operator_withdrawal SET asset_amount = NULL WHERE id = 'asset'")).rejects.toThrow(
        /CHECK constraint/,
      )
    } finally {
      await driver.close()
    }
  })

  it('still rejects a journal upgrade with an asset ID missing its amount', async () => {
    const driver = betterSqliteDriver(':memory:')
    try {
      const journal = await AdminStore.open(driver, clock)
      await journal.createOperatorWithdrawal(input)
      await driver.exec('ALTER TABLE operator_withdrawal DROP COLUMN asset_amount')
      await driver.run('UPDATE operator_withdrawal SET asset_id = ?', [USDA])
      await expect(AdminStore.open(driver, clock)).rejects.toThrow(/CHECK constraint/)
    } finally {
      await driver.close()
    }
  })

  it('requires both asset fields together in the withdrawal journal', async () => {
    const driver = betterSqliteDriver(':memory:')
    try {
      const journal = await AdminStore.open(driver, clock)
      await journal.createOperatorWithdrawal(input)
      const update = 'UPDATE operator_withdrawal SET asset_id = ?, asset_amount = ? WHERE id = ?'
      await expect(driver.run(update, [USDA, null, input.id])).rejects.toThrow(/CHECK constraint/)
      await expect(driver.run(update, [null, '51', input.id])).rejects.toThrow(/CHECK constraint/)
      await driver.run(update, [USDA, '51', input.id])
      expect((await journal.getOperatorWithdrawal(input.id))?.asset).toEqual({ assetId: USDA, amount: '51' })
      await driver.exec('PRAGMA ignore_check_constraints = ON')
      await driver.run(update, [null, '51', input.id])
      await expect(journal.getOperatorWithdrawal(input.id)).rejects.toThrow(/incomplete asset fields/)
    } finally {
      await driver.close()
    }
  })

  it('persists the prepared, sending and sent states across an opener', async () => {
    const driver = betterSqliteDriver(':memory:')
    try {
      const first = await AdminStore.open(driver, clock)
      expect(await first.createOperatorWithdrawal(input)).toEqual({
        ...input,
        feeSats: null,
        reference: null,
        state: 'preparing',
        createdAt: now,
        updatedAt: now,
      })
      now += 1
      const btcInput = `${'cd'.repeat(32)}:0`
      await first.transitionOperatorWithdrawal(input.id, 'preparing', 'sending', { feeSats: 9_275, btcInput })
      const reopened = await AdminStore.open(driver, clock)
      expect(await reopened.pendingWithdrawalInputs(input.scope)).toEqual(new Set([btcInput]))
      now += 1
      expect(
        await reopened.transitionOperatorWithdrawal(input.id, 'sending', 'sent', { reference: 'tx-1' }),
      ).toMatchObject({
        id: input.id,
        state: 'sent',
        reference: 'tx-1',
        feeSats: 9_275,
        btcInput,
        createdAt: 1_000_000,
        updatedAt: 1_000_002,
      })
      expect(await reopened.listOperatorWithdrawals('scope-a', 1_000_000)).toHaveLength(1)
      expect(await reopened.listOperatorWithdrawals('scope-b', 0)).toEqual([])
    } finally {
      await driver.close()
    }
  })

  it('keeps older uncertain sends visible and validates transitions', async () => {
    await store.createOperatorWithdrawal(input)
    await store.transitionOperatorWithdrawal(input.id, 'preparing', 'sending', { feeSats: 0 })
    now += 20
    await store.transitionOperatorWithdrawal(input.id, 'sending', 'uncertain')
    expect((await store.listOperatorWithdrawals('scope-a', now)).map((row) => row.id)).toEqual([input.id])
    await expect(
      store.transitionOperatorWithdrawal(input.id, 'sending', 'sent', { reference: 'tx-1' }),
    ).rejects.toThrow(/not sending/)
    await expect(store.transitionOperatorWithdrawal(input.id, 'uncertain', 'sent')).rejects.toThrow(/requires fee and/)
    expect((await store.getOperatorWithdrawal(input.id))?.state).toBe('uncertain')
    await store.transitionOperatorWithdrawal(input.id, 'uncertain', 'sent', { reference: 'tx-1' })
    expect(await store.listOperatorWithdrawals('scope-a', now + 1)).toEqual([])
    await expect(store.transitionOperatorWithdrawal(input.id, 'sent', 'failed')).rejects.toThrow(/invalid/)
  })

  it('rejects invalid amounts and duplicate ids without changing the first record', async () => {
    await expect(store.createOperatorWithdrawal({ ...input, amountSats: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow(
      /safe integer/,
    )
    await expect(store.createOperatorWithdrawal({ ...input, amountSats: 0 })).rejects.toThrow(/positive/)
    await store.createOperatorWithdrawal(input)
    await expect(store.createOperatorWithdrawal(input)).rejects.toThrow()
    expect((await store.getOperatorWithdrawal(input.id))?.amountSats).toBe(2_000_000)
  })

  it('adds the journal to a database created by an older binary', async () => {
    const driver = await preUpgradeDriver()
    try {
      const reopened = await AdminStore.open(driver, clock)
      await reopened.createOperatorWithdrawal(input)
      expect((await reopened.listOperatorWithdrawals(input.scope, 0))[0]?.id).toBe(input.id)
    } finally {
      await driver.close()
    }
  })
})

describe('admin_market gains the serving columns', () => {
  it('adds them to a table that shipped without them', async () => {
    const driver = betterSqliteDriver(':memory:')
    await driver.exec(
      `CREATE TABLE admin_market (market_key TEXT PRIMARY KEY, base TEXT, quote TEXT,
         base_decimals INTEGER NOT NULL, quote_decimals INTEGER NOT NULL, feed_url TEXT NOT NULL,
         price_path TEXT NOT NULL, tolerance_bps INTEGER NOT NULL, fee_bps INTEGER NOT NULL,
         sell_base_min TEXT, sell_base_max TEXT, buy_base_min TEXT, buy_base_max TEXT,
         enabled INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    )
    await driver.run(
      `INSERT INTO admin_market VALUES (?, NULL, ?, 8, 6, 'https://feed.test/p', '/p', 10, 25,
         NULL, NULL, NULL, NULL, 1, 1, 1)`,
      [assetMarketKey(null, USDA), USDA],
    )
    const store = await AdminStore.open(driver, () => 1_000)
    const columns = new Set((await driver.all<{ name: string }>('PRAGMA table_info(admin_market)')).map((c) => c.name))
    for (const name of [
      'sell_base_feed_url',
      'sell_base_price_path',
      'buy_base_feed_url',
      'buy_base_price_path',
      'public_feed_url',
      'public_sell_base_feed_url',
      'public_buy_base_feed_url',
      'symbol',
      'serves_offer',
      'serves_rfq',
      'rfq_sell_base',
      'rfq_buy_base',
      'carrier_mode',
    ]) {
      expect(columns.has(name), name).toBe(true)
    }
    // The pre-existing row survives with its own values, not a rewritten set.
    expect((await store.listMarkets())[0]).toMatchObject({ feeBps: 25, toleranceBps: 10, enabled: true })
  })

  it('round-trips directional feeds and leaves omitted ones absent', async () => {
    const store = await AdminStore.open(':memory:', () => 1_000)
    await store.putMarket({
      ...marketFixture(),
      sellBaseFeedUrl: 'https://feed.test/sell',
      sellBasePricePath: '/sell',
      buyBasePricePath: '/buy',
    })
    expect(await store.listMarkets()).toEqual([
      expect.objectContaining({
        sellBaseFeedUrl: 'https://feed.test/sell',
        sellBasePricePath: '/sell',
        buyBasePricePath: '/buy',
      }),
    ])
    expect('buyBaseFeedUrl' in (await store.listMarkets())[0]!).toBe(false)
    await store.close()
  })

  it('binds a declaration to the exact URL across legacy writes and explicit revocation', async () => {
    const driver = betterSqliteDriver(':memory:')
    const store = await AdminStore.open(driver, () => 1_000)
    const market = { ...marketFixture(), feedUrl: 'https://feed.test/p?venue=retail' }
    const approved = await store.putMarket({ ...market, feedPublic: true })
    expect(approved.feedPublic).toBe(true)

    await store.putMarket({ ...market, feedPublic: false })
    expect(await store.putMarket(market)).not.toHaveProperty('feedPublic')

    await store.putMarket({ ...market, feedPublic: true })
    await driver.run('UPDATE admin_market SET feed_url = ? WHERE market_key = ?', [
      'https://feed.test/p?venue=wholesale',
      approved.marketKey,
    ])
    expect(await store.getMarket(approved.marketKey)).not.toHaveProperty('feedPublic')
    await store.close()
  })

  it('records an audit revision when one is supplied, and null when it is not', async () => {
    const store = await AdminStore.open(':memory:', () => 1_000)
    await store.recordAction({ action: 'a', target: null, params: '{}', outcome: 'ok', detail: null })
    await store.recordAction({
      action: 'b',
      target: null,
      params: '{}',
      outcome: 'ok',
      detail: null,
      revision: 'rev-1',
    })
    expect((await store.listActions()).map((row) => row.revision)).toEqual(['rev-1', null])
  })
})

describe('the one-shot serving seed', () => {
  const seed = {
    offerMarkets: [{ a: null, b: USDA }],
    tokens: [
      {
        symbol: 'USDA',
        assetId: USDA,
        enabled: { clientGivesAsset: false, clientGetsAsset: true },
        approvalThresholdUnits: null,
      },
    ],
  }

  const withRow = async () => {
    const driver = betterSqliteDriver(':memory:')
    const store = await AdminStore.open(driver, () => 1_000)
    await store.putMarket({ ...marketFixture(), ...DEFAULT_SERVING, symbol: 'TMP' })
    await driver.run('UPDATE admin_market SET symbol = NULL, serves_offer = 0, serves_rfq = 1, rfq_buy_base = 1')
    await driver.run('DELETE FROM admin_migration')
    return { driver, store }
  }

  it('writes the env into the rows, and the marker with them', async () => {
    const { driver } = await withRow()
    await AdminStore.open(driver, () => 2_000, seed)
    const row = (await driver.all<Record<string, unknown>>('SELECT * FROM admin_market'))[0]!
    expect(row).toMatchObject({ symbol: 'USDA', serves_offer: 1, serves_rfq: 1, rfq_sell_base: 1, rfq_buy_base: 0 })
    expect(await driver.all('SELECT name FROM admin_migration')).toEqual([{ name: MARKET_SERVING_SEED }])
  })

  it('never runs twice, whatever the environment says the second time', async () => {
    const { driver } = await withRow()
    await AdminStore.open(driver, () => 2_000, seed)
    await driver.run('UPDATE admin_market SET serves_rfq = 0')
    await AdminStore.open(driver, () => 3_000, { offerMarkets: [], tokens: [] })
    expect((await driver.all<{ serves_rfq: number }>('SELECT serves_rfq FROM admin_market'))[0]!.serves_rfq).toBe(0)
  })

  it('marks a store with no rows at all', async () => {
    // Zero rows beside a non-empty OFFER_MARKETS is SUPPORTED, so deriving
    // "already seeded" from the data would re-seed this deployment for ever.
    const driver = betterSqliteDriver(':memory:')
    await AdminStore.open(driver, () => 1_000, seed)
    expect(await driver.all('SELECT name FROM admin_migration')).toEqual([{ name: MARKET_SERVING_SEED }])
  })

  it('does not seed or mark when no seed is supplied', async () => {
    const driver = betterSqliteDriver(':memory:')
    await AdminStore.open(driver, () => 1_000)
    expect(await driver.all('SELECT name FROM admin_migration')).toEqual([])
  })

  it('boots a real pre-upgrade file, and serves over RFQ exactly what it served before', async () => {
    const driver = await preUpgradeDriver()
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: [] })
    const rows = await store.listMarkets()
    expect(() => assetMarketPolicy(rows)).not.toThrow()
    expect(rows[0]).toMatchObject({ symbol: rfqSymbolFor(USDA), servesRfq: true, rfqSellBase: true, rfqBuyBase: true })
    expect(assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, CARRIER)).toMatchObject([
      {
        symbol: rfqSymbolFor(USDA),
        base: null,
        quote: USDA,
        feeBps: 25,
        feedUrl: 'https://feed.test/p',
        sellBase: { min: 1_000n, max: 1_000_000n },
        buyBase: { min: 2_000n, max: 2_000_000n },
      },
    ])
  })

  it('boots a first upgrade whose two rows derive ONE stem, rather than tripping the unique index', async () => {
    const driver = betterSqliteDriver(':memory:')
    await driver.exec(PRE_UPGRADE_TABLE)
    expect(rfqSymbolFor(TWIN)).toBe(rfqSymbolFor(USDA))
    for (const asset of [USDA, TWIN]) await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, asset), asset])
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: [] })
    const rows = await store.listMarkets()
    for (const row of rows) expect(() => validateAssetMarket(row), row.marketKey).not.toThrow()
    // Ordered by market_key, so the loser is the one the seed reached second.
    expect(rows.map((row) => row.symbol)).toEqual([rfqSymbolFor(USDA), null])
    expect(rows[1]).toMatchObject({ servesRfq: false, rfqSellBase: false, rfqBuyBase: false })
  })

  it('boots a first upgrade where an ASSET_MARKETS symbol is another row’s derived stem', async () => {
    const driver = betterSqliteDriver(':memory:')
    await driver.exec(PRE_UPGRADE_TABLE)
    for (const asset of [USDA, OTHER]) await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, asset), asset])
    const store = await AdminStore.open(driver, () => 2_000, {
      offerMarkets: [],
      tokens: [
        {
          symbol: rfqSymbolFor(USDA),
          assetId: OTHER,
          enabled: { clientGivesAsset: true, clientGetsAsset: true },
          approvalThresholdUnits: null,
        },
      ],
    })
    const rows = await store.listMarkets()
    for (const row of rows) expect(() => validateAssetMarket(row), row.marketKey).not.toThrow()
    expect(rows.filter((row) => row.symbol === rfqSymbolFor(USDA))).toHaveLength(1)
    expect(rows.filter((row) => row.servesRfq)).toHaveLength(1)
  })

  it('leaves the loser in the state the repair would have written, so the next boot is silent', async () => {
    const driver = betterSqliteDriver(':memory:')
    await driver.exec(PRE_UPGRADE_TABLE)
    for (const asset of [USDA, TWIN]) await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, asset), asset])
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: [] })
    expect(store.repairedServing).toEqual([])
    const again = await AdminStore.open(driver, () => 3_000)
    expect(again.repairedServing).toEqual([])
    const served = assetRfqMarketsFrom(assetMarketPolicy(await again.listMarkets()).pricing, CARRIER)
    expect(served.map((market) => market.symbol)).toEqual([rfqSymbolFor(USDA)])
  })
})

describe('an incoherent serving row cannot brick startup', () => {
  // Written AFTER the seed marker, so `seedServing` returns before it sees the row.
  const rolledBack = async (over = '') => {
    const driver = betterSqliteDriver(':memory:')
    const store = await AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: [] })
    await store.putMarket({ ...marketFixture(), ...DEFAULT_SERVING, symbol: 'USDA' })
    await driver.run(`UPDATE admin_market SET symbol = NULL, serves_rfq = 1 ${over}`)
    return driver
  }

  it('gives the row a symbol rather than throwing for ever', async () => {
    const driver = await rolledBack()
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: [] })
    const rows = await store.listMarkets()
    expect(() => assetMarketPolicy(rows)).not.toThrow()
    expect(rows[0]!.symbol).toBe(rfqSymbolFor(USDA))
    expect(rows[0]!.servesRfq).toBe(true)
    expect(store.repairedServing[0]).toMatch(/symbol/)
  })

  it('repairs with NO seed supplied, which is how `cli timeline` opens the file', async () => {
    const driver = await rolledBack()
    const store = await AdminStore.open(driver, () => 2_000)
    expect((await store.listMarkets())[0]!.symbol).toBe(rfqSymbolFor(USDA))
  })

  it('does not re-run the env seed, and does not touch the marker', async () => {
    const driver = await rolledBack()
    await AdminStore.open(driver, () => 2_000, { offerMarkets: [{ a: null, b: USDA }], tokens: [] })
    // `serves_offer` stays 0: the repair is env-free, marker or no marker.
    expect((await driver.all<{ serves_offer: number }>('SELECT serves_offer FROM admin_market'))[0]!.serves_offer).toBe(
      0,
    )
    expect((await driver.all('SELECT name FROM admin_migration')).length).toBe(1)
  })

  it('stops serving RFQ rather than colliding a symbol two rows would share', async () => {
    const driver = betterSqliteDriver(':memory:')
    const store = await AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: [] })
    await store.putMarket({ ...marketFixture(), ...DEFAULT_SERVING, symbol: rfqSymbolFor(USDA) })
    await driver.run(OLD_BINARY_INSERT, ['pending-collision', USDA])
    const reopened = await AdminStore.open(driver, () => 2_000)
    const collided = (await reopened.listMarkets()).find((r) => r.marketKey === 'pending-collision')!
    expect(collided.servesRfq).toBe(false)
    expect(collided.symbol).toBeNull()
    expect(reopened.repairedServing[0]).toMatch(/already/)
  })

  it('stops serving RFQ on a pair the covenant cannot express', async () => {
    const driver = await rolledBack(`, base = '${OTHER}'`)
    const store = await AdminStore.open(driver, () => 2_000)
    expect((await store.listMarkets())[0]!.servesRfq).toBe(false)
  })

  it('stops serving RFQ when both directions are closed', async () => {
    const driver = await rolledBack(`, symbol = 'USDA', rfq_sell_base = 0, rfq_buy_base = 0`)
    const store = await AdminStore.open(driver, () => 2_000)
    expect((await store.listMarkets())[0]!.servesRfq).toBe(false)
    expect(store.repairedServing[0]).toMatch(/directions/)
  })

  it('is silent and writes nothing on a healthy file', async () => {
    const driver = betterSqliteDriver(':memory:')
    const store = await AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: [] })
    await store.putMarket({ ...marketFixture(), ...DEFAULT_SERVING, symbol: 'USDA' })
    const before = (await store.listMarkets())[0]!
    const reopened = await AdminStore.open(driver, () => 9_000)
    expect(reopened.repairedServing).toEqual([])
    expect((await reopened.listMarkets())[0]).toEqual(before)
  })

  it('reports nothing on an ordinary first upgrade: the seed resolves a row before the repair judges it', async () => {
    const driver = await preUpgradeDriver()
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: NAMED })
    expect(store.repairedServing).toEqual([])
    expect((await store.listMarkets())[0]!.symbol).toBe('USDA')
  })

  it('stores a NAMED asset under the token symbol, not the derived stem', async () => {
    const driver = await preUpgradeDriver()
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: NAMED })
    const rows = await store.listMarkets()
    expect(rows[0]).toMatchObject({ symbol: 'USDA', servesRfq: true })
    expect(rows[0]!.symbol).not.toBe(rfqSymbolFor(USDA))
    expect(() => assetMarketPolicy(rows)).not.toThrow()
  })

  it('stops serving a fail-closed row, which an env token can no longer resurrect', async () => {
    const driver = betterSqliteDriver(':memory:')
    const store = await AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: NAMED })
    await store.putMarket({ ...marketFixture(), ...DEFAULT_SERVING, symbol: rfqSymbolFor(USDA) })
    expect(rfqSymbolFor(TWIN)).toBe(rfqSymbolFor(USDA))
    await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, TWIN), TWIN])
    const reopened = await AdminStore.open(driver, () => 2_000)
    const rows = await reopened.listMarkets()
    const twin = rows.find((r) => r.quote === TWIN)!
    expect(twin).toMatchObject({ servesRfq: false, symbol: null })
    // The reopen passes no seed, so no env token can name this asset back into service.
    expect(assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, CARRIER).map((m) => m.quote)).not.toContain(TWIN)
  })

  it('never corrects a derived stem later: the marker is written, so no seed revisits the row', async () => {
    const driver = betterSqliteDriver(':memory:')
    await AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: NAMED })
    await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, USDA), USDA])
    await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: NAMED })
    const later = await AdminStore.open(driver, () => 3_000, { offerMarkets: [], tokens: NAMED })
    expect((await later.listMarkets())[0]!.symbol).toBe(rfqSymbolFor(USDA))
  })

  it('seeds only rows validateAssetMarket accepts, across every shape the env can name', async () => {
    const driver = betterSqliteDriver(':memory:')
    await driver.exec(PRE_UPGRADE_TABLE)
    for (const asset of [USDA, ONE_CLOSED, OTHER, UNNAMED]) {
      await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, asset), asset])
    }
    await driver.run(
      `INSERT INTO admin_market (market_key, base, quote, base_decimals, quote_decimals, feed_url, price_path,
         tolerance_bps, fee_bps, enabled, created_at, updated_at)
       VALUES ('both-legs', ?, ?, 8, 6, 'https://feed.test/p', '/p', 10, 25, 1, 1, 1)`,
      [LEG_A, LEG_B],
    )
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: SHAPES })
    const rows = await store.listMarkets()
    expect(rows).toHaveLength(5)
    // The repair staying silent is what makes this a claim about the SEED: had the seed
    // emitted a row `checkServing` rejects, the repair would have corrected it and said so.
    expect(store.repairedServing).toEqual([])
    for (const row of rows) expect(() => validateAssetMarket(row), row.marketKey).not.toThrow()
  })

  it('boots a first upgrade whose env closes BOTH directions of a named asset', async () => {
    const driver = await preUpgradeDriver()
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: BOTH_CLOSED })
    const rows = await store.listMarkets()
    expect(() => assetMarketPolicy(rows)).not.toThrow()
    expect(rows[0]).toMatchObject({ symbol: 'USDA', servesRfq: false, rfqSellBase: false, rfqBuyBase: false })
  })

  it('reports no repair for it: the seed writes serves_rfq = 0 rather than a row its own validator rejects', async () => {
    const driver = await preUpgradeDriver()
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: BOTH_CLOSED })
    expect(store.repairedServing).toEqual([])
  })

  // Both sides. Each case pins a row whose symbol only ONE candidate derivation
  // produces, so a runtime that synthesised — or still read the env — reds here.
  it('serves the seeded row under the env-given name a synthesising runtime could not invent', async () => {
    const driver = await preUpgradeDriver()
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: NAMED })
    const rows = await store.listMarkets()
    const [served] = assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, CARRIER)
    expect(rows[0]!.symbol).toBe('USDA')
    expect(served!.symbol).toBe(rows[0]!.symbol)
    expect(served!.symbol).not.toBe(rfqSymbolFor(USDA))
  })

  it('serves the repaired row under the derived stem the env does NOT name', async () => {
    const driver = betterSqliteDriver(':memory:')
    await AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: NAMED })
    await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, USDA), USDA])
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: NAMED })
    const rows = await store.listMarkets()
    expect(store.repairedServing[0]).toContain(`wrote symbol = ${rfqSymbolFor(USDA)}`)
    const [served] = assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, CARRIER)
    expect(rows[0]!.symbol).toBe(rfqSymbolFor(USDA))
    expect(served!.symbol).toBe(rows[0]!.symbol)
    expect(NAMED[0]!.symbol).toBe('USDA')
    expect(served!.symbol).not.toBe('USDA')
  })

  it('serves exactly the directions the seed wrote, one open and one shut', async () => {
    const driver = await preUpgradeDriver()
    const store = await AdminStore.open(driver, () => 2_000, {
      offerMarkets: [],
      tokens: [
        {
          symbol: 'USDA',
          assetId: USDA,
          enabled: { clientGivesAsset: false, clientGetsAsset: true },
          approvalThresholdUnits: null,
        },
      ],
    })
    const rows = await store.listMarkets()
    expect(rows[0]).toMatchObject({ rfqSellBase: true, rfqBuyBase: false })
    const [served] = assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, CARRIER)
    expect(served!.sellBase.max > 0n).toBe(rows[0]!.rfqSellBase)
    expect(served!.buyBase).toEqual({ min: 0n, max: 0n })
  })

  it('stops serving a row the repair failed closed', async () => {
    const driver = await rolledBack(`, symbol = 'USDA', rfq_sell_base = 0, rfq_buy_base = 0`)
    const store = await AdminStore.open(driver, () => 2_000)
    const rows = await store.listMarkets()
    expect(rows[0]!.servesRfq).toBe(false)
    expect(assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, CARRIER)).toEqual([])
  })

  it('names the column it wrote and the condition the derived stem stands in for', async () => {
    const driver = await rolledBack()
    const store = await AdminStore.open(driver, () => 2_000)
    expect(store.repairedServing[0]).toContain(`wrote symbol = ${rfqSymbolFor(USDA)}`)
    expect(store.repairedServing[0]).toContain('the config named no asset')
  })

  it('says what it wrote to the row when it fails closed, never that the market stopped quoting', async () => {
    const driver = await rolledBack(`, symbol = 'USDA', rfq_sell_base = 0, rfq_buy_base = 0`)
    const store = await AdminStore.open(driver, () => 2_000)
    expect(store.repairedServing[0]).toContain('wrote serves_rfq = 0 to the row')
    expect(store.repairedServing[0]).not.toMatch(/stopped|no longer|de-?listed/)
  })

  it('is silent on the second boot of an already-repaired file', async () => {
    const driver = await rolledBack()
    await AdminStore.open(driver, () => 2_000)
    const again = await AdminStore.open(driver, () => 3_000)
    expect(again.repairedServing).toEqual([])
    expect((await again.listMarkets())[0]!.symbol).toBe(rfqSymbolFor(USDA))
  })

  it('keeps a named two-asset RFQ market enabled across restart', async () => {
    const driver = betterSqliteDriver(':memory:')
    const store = await AdminStore.open(driver, () => 1_000)
    await store.putMarket({ ...marketFixture(), base: LEG_A, quote: LEG_B, baseDecimals: 6, symbol: 'AB' })
    const reopened = await AdminStore.open(driver, () => 2_000)
    expect(reopened.repairedServing).toEqual([])
    expect((await reopened.listMarkets())[0]).toMatchObject({ symbol: 'AB', servesRfq: true })
  })

  it('boots a row an older binary INSERTed after the marker, serving what it served', async () => {
    const driver = betterSqliteDriver(':memory:')
    await AdminStore.open(driver, () => 1_000, { offerMarkets: [], tokens: [] })
    await driver.run(OLD_BINARY_INSERT, [assetMarketKey(null, USDA), USDA])
    const store = await AdminStore.open(driver, () => 2_000, { offerMarkets: [], tokens: [] })
    const rows = await store.listMarkets()
    expect(() => assetMarketPolicy(rows)).not.toThrow()
    expect(rows[0]).toMatchObject({ symbol: rfqSymbolFor(USDA), servesRfq: true })
    expect(assetRfqMarketsFrom(assetMarketPolicy(rows).pricing, CARRIER)).toMatchObject([
      {
        symbol: rfqSymbolFor(USDA),
        base: null,
        quote: USDA,
        feeBps: 25,
        sellBase: { min: 1_000n, max: 1_000_000n },
        buyBase: { min: 2_000n, max: 2_000_000n },
      },
    ])
  })
})
