import { describe, expect, it } from 'vitest'
import { OfferNotSubmittedError, OfferSubmitRejectedError } from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { RFQ_ASSET_SWAP_DIRECTED_NONCE } from '@arkade-os/solver-core/core/rfqContract.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { AssetRfqSwapStore, type AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import {
  AssetRfqSwapService,
  type AssetRfqDeps,
  type ObservedDeposit,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'

const ASSET_A = `${'aa'.repeat(32)}0100`
const ASSET_B = `${'ab'.repeat(32)}0100`
const FILL = 'fa'.repeat(32)
const SATS_IN = 100_000_000n
const PLENTY = 10n ** 18n
const QUOTED_AT = 1_000
const LAPSED = 1_031

const MARKET = {
  base: null,
  quote: ASSET_A,
  symbol: 'USDA',
  baseDecimals: 8,
  quoteDecimals: 6,
  feeBps: 50,
  sellBase: { min: 1n, max: 10n ** 24n },
  buyBase: { min: 1n, max: 10n ** 24n },
  feedUrl: 'https://feed.example/btc',
  pricePath: 'price',
  carrierSats: 0n,
}
const TWO_ASSETS = { ...MARKET, base: ASSET_A, quote: ASSET_B, baseDecimals: 6 }

type Settle = AssetRfqDeps['settle']
type Latch = NonNullable<Parameters<Settle>[1]>

interface World {
  clock: number
  deposits: ObservedDeposit[]
  inventory: Map<string | null, bigint>
  approved: boolean | null
  unreadableOfferScript: string | null
  settle: (latch: Latch, world: World) => Promise<string>
  service: AssetRfqSwapService
  store: AssetRfqSwapStore
  quote(over?: { twoAssets?: boolean; n?: number }): Promise<string>
}

const satsDeposit = (sats = SATS_IN, vout = 0): ObservedDeposit => ({ txid: 'ff'.repeat(32), vout, sats, assets: [] })
const assetDeposit = (amount: bigint, vout: number, extra: ObservedDeposit['assets'] = []): ObservedDeposit => ({
  txid: 'ff'.repeat(32),
  vout,
  sats: 330n,
  assets: [{ assetId: ASSET_A, amount }, ...extra],
})

const latched: World['settle'] = async (latch) => {
  if (!(await latch.markSubmitting?.())) throw new OfferNotSubmittedError('the latch refused')
  return FILL
}
const throwing =
  (error: () => Error, latchFirst: boolean): World['settle'] =>
  async (latch) => {
    if (latchFirst) await latch.markSubmitting?.()
    throw error()
  }

const run = async (script: (world: World) => Promise<void>, listen: boolean) => {
  const calls: unknown[][] = []
  const settledWith: AssetRfqSwapRow[] = []
  const told: unknown[] = []
  const driver = betterSqliteDriver(':memory:')
  const real = await AssetRfqSwapStore.open(driver, () => world.clock)
  // Calls the service makes on the store, in order. What the store calls on itself is seen in the tables.
  const store = new Proxy(real, {
    get(target, key) {
      const member = Reflect.get(target, key, target) as unknown
      if (typeof member !== 'function') return member
      return (...args: unknown[]) => {
        calls.push([`store.${String(key)}`, ...args])
        return (member as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
  let ids = 0
  const deps: AssetRfqDeps = {
    store,
    markets: [MARKET, TWO_ASSETS],
    solverPubkey: 'e'.repeat(64),
    quoteValiditySeconds: 30,
    carrierFundingWindowSeconds: 60,
    dustSats: 330n,
    now: () => (calls.push(['now', world.clock]), world.clock),
    newId: () => `swap-${++ids}`,
    fetchPrice: async (url) => (calls.push(['fetchPrice', url]), { mantissa: 100_000n, scale: 0 }),
    deriveOffer: (terms) => ({ pkScript: `5120${terms.rfqId}`, address: `ark1q${terms.rfqId}` }),
    depositAt: async (script, leg, accept) => {
      if (script === world.unreadableOfferScript) {
        calls.push(['depositAt', script, 'throws'])
        throw new Error('indexer down')
      }
      const found = world.deposits.find((candidate) => accept?.(candidate) ?? true) ?? null
      calls.push(['depositAt', script, leg, accept !== undefined, found])
      return found
    },
    balance: async () => (calls.push(['balance']), world.inventory),
    settle: async (row, options) => {
      calls.push(['settle', row.id])
      settledWith.push(row)
      const latch: Latch = {
        markSubmitting: async () => {
          const held = await options!.markSubmitting!()
          calls.push(['latch', held])
          return held
        },
      }
      return world.settle(latch, world)
    },
    get approvalGate() {
      if (world.approved === null) return undefined
      const verdict = world.approved ? { proceed: true as const } : { proceed: false as const, reason: 'held' }
      return async (asked: unknown) => (calls.push(['approval', asked]), verdict)
    },
    onError: (id, error) => void calls.push(['onError', id, String(error)]),
    onDeferred: (id, error) => void calls.push(['onDeferred', id, String(error)]),
    ...(listen ? { onDriven: async (row, decided, seen) => void told.push([row.id, row.state, decided, seen]) } : {}),
  }
  const world: World = {
    clock: QUOTED_AT,
    deposits: [],
    inventory: new Map<string | null, bigint>([
      [ASSET_A, PLENTY],
      [ASSET_B, PLENTY],
    ]),
    approved: null,
    unreadableOfferScript: null,
    settle: latched,
    service: new AssetRfqSwapService(deps),
    store: real,
    quote: async ({ twoAssets = false, n = 1 } = {}) => {
      const outcome = await world.service.quote({
        rfqId: `${n}`.repeat(64),
        pair: twoAssets ? `arkade:${ASSET_A}->arkade:${ASSET_B}` : `arkade:BTC->arkade:${ASSET_A}`,
        amount: twoAssets ? 100n : SATS_IN,
        amountSide: 'from',
        makerPkScript: `5120${'c'.repeat(64)}`,
        makerPublicKey: 'b'.repeat(64),
        ...(twoAssets ? { contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE } : {}),
      })
      if (!outcome.accepted) throw new Error(`fixture quote refused: ${outcome.reason}`)
      return outcome.swap.id
    },
  }
  try {
    await script(world)
    const rows = await driver.all('SELECT * FROM asset_rfq_swap ORDER BY id')
    const events = await driver.all('SELECT * FROM asset_rfq_swap_event ORDER BY rowid')
    return { rows, events, calls, settledWith, told }
  } finally {
    await real.close()
  }
}

const funded = async (world: World): Promise<string> => {
  const id = await world.quote()
  world.deposits = [satsDeposit()]
  await world.service.tick(id)
  return id
}

const restartedIn = (phase: 'selecting' | 'submitting' | null) => async (world: World) => {
  const id = await funded(world)
  await world.store.transition(id, 'funded', 'filling', phase === null ? {} : { fill_phase: phase })
  await world.service.tick(id)
  await world.service.tick(id)
}

const settleThrows = (settle: World['settle']) => async (world: World) => {
  const id = await funded(world)
  world.settle = settle
  await world.service.tick(id)
  world.settle = latched
  await world.service.tick(id)
}

const rejected = (depositSpent: boolean) => () =>
  new OfferSubmitRejectedError('arkd refused the fill', [`${'99'.repeat(32)}:1`], depositSpent)

interface Expected {
  states: string[]
  settles: number
  told: number
}

const SCRIPTS: [name: string, script: (world: World) => Promise<void>, expected: Expected][] = [
  [
    'a quote waited on, funded, filled, then ticked once more',
    async (world) => {
      const id = await world.quote()
      await world.service.tick(id)
      world.deposits = [satsDeposit()]
      for (let n = 0; n < 3; n += 1) await world.service.tick(id)
    },
    { states: ['filled'], settles: 1, told: 3 },
  ],
  [
    'a quote that lapses unfunded',
    async (world) => {
      const id = await world.quote()
      world.clock = LAPSED
      await world.service.tick(id)
    },
    { states: ['refused'], settles: 0, told: 1 },
  ],
  [
    'a quote that lapses over its deposit',
    async (world) => {
      const id = await funded(world)
      world.clock = LAPSED
      await world.service.tick(id)
    },
    { states: ['refused'], settles: 0, told: 2 },
  ],
  [
    'a short deposit, recorded and then refused',
    async (world) => {
      const id = await world.quote()
      world.deposits = [satsDeposit(SATS_IN - 1n)]
      await world.service.tick(id)
      await world.service.tick(id)
    },
    { states: ['refused'], settles: 0, told: 2 },
  ],
  [
    'a deposit gone by the time of the fill',
    async (world) => {
      const id = await funded(world)
      world.deposits = []
      await world.service.tick(id)
    },
    { states: ['refused'], settles: 0, told: 2 },
  ],
  [
    'an inventory drained since the quote',
    async (world) => {
      const id = await funded(world)
      world.inventory = new Map([[ASSET_A, 1n]])
      await world.service.tick(id)
    },
    { states: ['refused'], settles: 0, told: 2 },
  ],
  [
    'a fill held for approval, then let through',
    async (world) => {
      world.approved = false
      const id = await funded(world)
      await world.service.tick(id)
      await world.service.tick(id)
      world.approved = true
      await world.service.tick(id)
    },
    { states: ['filled'], settles: 1, told: 4 },
  ],
  [
    'a fill held for approval until the quote lapses',
    async (world) => {
      world.approved = false
      const id = await funded(world)
      await world.service.tick(id)
      world.clock = LAPSED
      await world.service.tick(id)
    },
    { states: ['refused'], settles: 0, told: 3 },
  ],
  [
    'a settle refused above the submission, then filled',
    settleThrows(throwing(() => new OfferNotSubmittedError('float pinned'), false)),
    { states: ['filled'], settles: 2, told: 3 },
  ],
  [
    'a settle rejected over one of our coins, then filled',
    settleThrows(throwing(rejected(false), true)),
    { states: ['filled'], settles: 2, told: 3 },
  ],
  [
    'a settle rejected because the deposit was spent',
    settleThrows(throwing(rejected(true), true)),
    { states: ['refused'], settles: 1, told: 2 },
  ],
  [
    'a settle that throws anything else, before the latch',
    settleThrows(throwing(() => new Error('emulator refused'), false)),
    { states: ['stuck'], settles: 1, told: 2 },
  ],
  [
    'a settle that throws anything else, after the latch',
    settleThrows(throwing(() => new Error('emulator refused'), true)),
    { states: ['stuck'], settles: 1, told: 2 },
  ],
  [
    'a quote that lapses between the decision and the latch',
    async (world) => {
      const id = await funded(world)
      world.settle = async (latch, turning) => {
        turning.clock = LAPSED
        return latched(latch, turning)
      }
      await world.service.tick(id)
      await world.service.tick(id)
    },
    { states: ['refused'], settles: 1, told: 3 },
  ],
  ['a restart while selecting', restartedIn('selecting'), { states: ['filled'], settles: 1, told: 3 }],
  ['a restart while submitting', restartedIn('submitting'), { states: ['stuck'], settles: 0, told: 2 }],
  ['a restart with no phase on record', restartedIn(null), { states: ['stuck'], settles: 0, told: 2 }],
  [
    'two assets: only the exact deposit counts, and once recorded only that output',
    async (world) => {
      const id = await world.quote({ twoAssets: true })
      world.deposits = [assetDeposit(99n, 1), assetDeposit(100n, 2, [{ assetId: ASSET_B, amount: 1n }])]
      await world.service.tick(id)
      world.deposits = [assetDeposit(100n, 3)]
      await world.service.tick(id)
      world.deposits = [assetDeposit(100n, 4), assetDeposit(100n, 3)]
      await world.service.tick(id)
    },
    { states: ['filled'], settles: 1, told: 3 },
  ],
  [
    'a pass over three rows, one of which cannot be read',
    async (world) => {
      for (const n of [1, 2, 3]) await world.quote({ n })
      world.deposits = [satsDeposit()]
      await world.service.tickAll()
      world.unreadableOfferScript = `5120${'2'.repeat(64)}`
      await world.service.tickAll()
    },
    { states: ['filled', 'funded', 'filled'], settles: 2, told: 5 },
  ],
]

describe('an asset RFQ tick with a listener', () => {
  it.each(SCRIPTS)('leaves the same tables, calls and settles: %s', async (_name, script, expected) => {
    const alone = await run(script, false)
    const listened = await run(script, true)

    expect(listened.rows).toEqual(alone.rows)
    expect(listened.events).toEqual(alone.events)
    expect(listened.calls).toEqual(alone.calls)
    expect(listened.settledWith).toEqual(alone.settledWith)

    expect(alone.rows.map((row) => row.state)).toEqual(expected.states)
    expect(alone.settledWith).toHaveLength(expected.settles)
    expect([alone.told.length, listened.told.length]).toEqual([0, expected.told])
  })
})
