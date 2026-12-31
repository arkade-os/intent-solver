import { ASSET_RFQ } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { AssetRfqSwapStore, type AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { AssetRfqSwapService } from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { swapFromAssetRfqRow } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_row.js'
import { assetRfqStep, type AssetRfqStep } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_step.js'
import { FromAssetSwapReader } from '@arkade-os/solver-next/infrastructure/legs/from_asset_swap_reader.js'
import { ToAssetSwapPayoutReader } from '@arkade-os/solver-next/infrastructure/legs/to_asset_swap_payout_reader.js'
import type { SwapContract, SwapContractDeposit } from '@arkade-os/solver-next/ports/arkade.js'
import { t } from '../domain/support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const NOW = 1_800_000_000
const ASSET_A = `${'aa'.repeat(32)}0100`
const ASSET_B = `${'ab'.repeat(32)}0100`
const ASSET_C = `${'ac'.repeat(32)}0100`
const FROM_AMOUNT = 100_000n
const TO_AMOUNT = 250_000n
const CARRIER = 330n
const SEEN = { txid: Txid.of('ff'.repeat(32)), vout: 0 }
const ELSEWHERE = { txid: Txid.of('ee'.repeat(32)), vout: 1 }
const FILL = 'fa'.repeat(32)

const STATES = ['quoted', 'funded', 'filling', 'filled', 'refused', 'stuck'] as const
const PHASES = [null, 'selecting', 'submitting'] as const
const PAIRS = [
  { from: null, to: ASSET_A },
  { from: ASSET_A, to: null },
  { from: ASSET_A, to: ASSET_B },
] as const
const DEPOSITS = ['absent', 'exact', 'short', 'over', 'wrong_asset', 'with_another_asset'] as const
const RECORDED = ['none', 'the_one_seen', 'another'] as const
// The quote is still filled in its last second.
const QUOTE_ENDS_IN = [5, 0, -1] as const
const INVENTORY = ['enough', 'short'] as const
const APPROVALS = ['given', 'withheld', 'none_configured'] as const

interface Situation {
  state: (typeof STATES)[number]
  phase: (typeof PHASES)[number]
  pair: (typeof PAIRS)[number]
  deposit: (typeof DEPOSITS)[number]
  recorded: (typeof RECORDED)[number]
  quoteEndsIn: number
  inventory: (typeof INVENTORY)[number]
  approval: (typeof APPROVALS)[number]
  /** A fill transaction named on a row that is not filled: only a hand edit leaves one. */
  namesAFill: boolean
}

const situations = function* (): Generator<Situation> {
  for (const state of STATES) {
    for (const phase of PHASES) {
      for (const pair of PAIRS) {
        for (const deposit of DEPOSITS) {
          for (const recorded of RECORDED) {
            for (const quoteEndsIn of QUOTE_ENDS_IN) {
              for (const inventory of INVENTORY) {
                for (const approval of APPROVALS) {
                  for (const namesAFill of [false, true]) {
                    yield { state, phase, pair, deposit, recorded, quoteEndsIn, inventory, approval, namesAFill }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}

// Built once and pointed at one situation at a time.
let s: Situation

const held = (s: Situation): bigint =>
  ({ absent: 0n, exact: FROM_AMOUNT, short: FROM_AMOUNT - 1n, over: FROM_AMOUNT + 1n })[s.deposit as 'exact'] ??
  (s.deposit === 'with_another_asset' ? FROM_AMOUNT : s.pair.from === null ? CARRIER : 0n)

const depositOf = (s: Situation): SwapContractDeposit | null => {
  if (s.deposit === 'absent') {
    return null
  }
  const other = { assetId: ASSET_C, amount: FROM_AMOUNT }
  const stray = s.deposit === 'wrong_asset' || s.deposit === 'with_another_asset' ? [other] : []
  if (s.pair.from === null) {
    return { ...SEEN, sats: held(s), assets: stray }
  }
  const ours = s.deposit === 'wrong_asset' ? [] : [{ assetId: s.pair.from, amount: held(s) }]
  return { ...SEEN, sats: CARRIER, assets: [...ours, ...stray] }
}

const inventoryOf = (s: Situation) => new Map([[s.pair.to, s.inventory === 'enough' ? TO_AMOUNT : TO_AMOUNT - 1n]])

const offerOf = (row: AssetRfqSwapRow): SwapContract => ({
  id: SwapId.of(row.id),
  outputScript: OutputScript.of(row.offerPkScript),
  depositAssetId: row.fromAssetId,
  depositAmount: row.fromAmount,
  payoutAssetId: row.toAssetId,
  payoutAmount: row.toAmount,
  deposit:
    row.depositTxid === null || row.depositVout === null
      ? null
      : { txid: Txid.of(row.depositTxid), vout: row.depositVout },
  fillPhase: row.fillPhase,
})

let driver: SqlDriver
let store: AssetRfqSwapStore
let service: AssetRfqSwapService
let settledWith: AssetRfqSwapRow | null = null

beforeAll(async () => {
  driver = betterSqliteDriver(':memory:')
  store = await AssetRfqSwapStore.open(driver, () => NOW)
  service = new AssetRfqSwapService({
    store,
    markets: [],
    solverPubkey: 'e'.repeat(64),
    quoteValiditySeconds: 30,
    dustSats: CARRIER,
    now: () => NOW,
    fetchPrice: async () => ({ mantissa: 1n, scale: 0 }),
    deriveOffer: () => ({ pkScript: '', address: '' }),
    depositAt: async () => depositOf(s),
    balance: async () => inventoryOf(s),
    settle: async (row) => {
      settledWith = row
      return FILL
    },
    get approvalGate() {
      const verdict = s.approval === 'given' ? { proceed: true as const } : { proceed: false as const, reason: 'held' }
      return s.approval === 'none_configured' ? undefined : async () => verdict
    },
  })
})

afterAll(() => store.close())

const SET = `UPDATE asset_rfq_swap SET state = ?, fill_phase = ?, deposit_txid = ?, deposit_vout = ?, fill_txid = ?,
  failure_reason = ?, updated_at = ? WHERE id = ?`

/** The row as the table would hold it, written past the store so that a hand edit can be told too. */
const rowOf = async (s: Situation, n: number): Promise<AssetRfqSwapRow> => {
  const id = `swap-${n}`
  await store.insertQuote({
    id,
    rfqId: `rfq-${n}`,
    pair: 'arkade:X->arkade:Y',
    fromAssetId: s.pair.from,
    fromAmount: FROM_AMOUNT,
    toAssetId: s.pair.to,
    toAmount: TO_AMOUNT,
    makerPkScript: '5120cc',
    makerPublicKey: 'bb',
    offerPkScript: `5120${n}`,
    offerAddress: `ark1q${n}`,
    solverPubkey: 'ee',
    validUntil: NOW + s.quoteEndsIn,
  })
  const recorded = { none: null, the_one_seen: SEEN, another: ELSEWHERE }[s.recorded]
  const fill = s.state === 'filled' || s.namesAFill ? FILL : null
  const reason = s.state === 'refused' || s.state === 'stuck' ? 'gave up' : null
  const set = [s.state, s.phase, recorded?.txid ?? null, recorded?.vout ?? null, fill, reason, NOW - 1, id]
  await driver.run(SET, set)
  return store.get(id)
}

const at = (row: AssetRfqSwapRow): string => `${row.depositTxid}:${row.depositVout}`

/** One tick of today's service, read back as what it wrote. A fill is known by `settle` having been called. */
const today = async (before: AssetRfqSwapRow): Promise<AssetRfqStep> => {
  settledWith = null
  await service.tick(before.id)
  const after = await store.get(before.id)
  if (settledWith !== null) {
    expect(after).toMatchObject({ state: 'filled', fillTxid: FILL })
    return { state: 'filling', deposit: at(settledWith) }
  }
  if (after.state === before.state) {
    return { state: null }
  }
  if (after.failureReason !== null) {
    return { state: after.state, reason: after.failureReason }
  }
  return before.state === 'quoted' ? { state: after.state, deposit: at(after) } : { state: after.state }
}

const LEGS = {
  from: new FromAssetSwapReader(
    { of: async (id) => offerOf(await store.get(id)) },
    {
      at: async (_offer, accept) => {
        const deposit = depositOf(s)
        return deposit !== null && accept(deposit) ? deposit : null
      },
    },
  ),
  to: new ToAssetSwapPayoutReader(
    { of: async (id) => offerOf(await store.get(id)) },
    { available: async () => inventoryOf(s) },
  ),
}

/**
 * Where the new decision differs from today's service on purpose. Each name is one difference; a row that
 * differs and fits none of them fails the test.
 */
const intended = async (s: Situation, row: AssetRfqSwapRow, old: AssetRfqStep, ours: AssetRfqStep) => {
  const expired = s.quoteEndsIn < 0
  const short = held(s) < FROM_AMOUNT
  if (s.state === 'quoted' && old.state === 'funded' && ours.state === 'refused' && held(s) > 0n && short) {
    const nextPass = await today(await store.get(row.id))
    if (JSON.stringify(nextPass) === JSON.stringify(ours)) {
      return 'a short deposit is refused when it is first seen: today records it as funded and refuses it a pass later'
    }
  }
  if (s.state === 'funded' && old.state === 'refused' && ours.state === 'refused' && s.inventory === 'short') {
    const namedByInventory = ours.reason === 'not filled: insufficient_inventory'
    if (namedByInventory && (expired || old.reason === 'not filled: deposit_short')) {
      return 'the inventory is short and something else stops the fill too: named by the inventory, recorded first'
    }
  }
  if (s.state === 'filling' && s.phase === 'selecting' && s.namesAFill) {
    if (old.state === 'funded' && ours.state === 'stuck') {
      return 'a fill not yet submitted on a row that names a fill transaction is parked, not walked back'
    }
  }
  return null
}

const REGISTER = readFileSync(new URL('../../../packages/solver-next/DIFFERENCES.md', import.meta.url), 'utf8')

describe('the asset swap decision', () => {
  it('is the one production makes today, in every situation a row can be found in', async () => {
    const said = new Set<string>()
    const onPurpose: Record<string, number> = {}
    let rows = 0

    for (s of situations()) {
      rows += 1
      const row = await rowOf(s, rows)
      const before = swapFromAssetRfqRow(row)
      const gates = { isApproved: async () => s.approval !== 'withheld', takeDeposit: async () => true }
      // Ours first: it changes nothing, and today's tick writes the row both read.
      const ours = assetRfqStep(before, await new RouteLegs(ASSET_RFQ, LEGS, gates).decide(before, t(NOW)))
      const old = await today(row)

      said.add(`${s.state} -> ${old.state ?? 'nothing written'}${old.reason === undefined ? '' : `: ${old.reason}`}`)

      if (JSON.stringify(ours) === JSON.stringify(old)) {
        continue
      }
      const why = await intended(s, row, old, ours)
      if (why === null) {
        throw new Error(`differs on ${JSON.stringify(s)}: today ${JSON.stringify(old)}, ours ${JSON.stringify(ours)}`)
      }
      onPurpose[why] = (onPurpose[why] ?? 0) + 1
    }

    expect(rows).toMatchInlineSnapshot(`34992`)
    expect([...said].sort()).toMatchInlineSnapshot(`
      [
        "filled -> nothing written",
        "filling -> funded",
        "filling -> stuck: fill outcome unknown after restart; check the offer address",
        "funded -> filling",
        "funded -> nothing written",
        "funded -> refused: not filled: deposit_short",
        "funded -> refused: not filled: insufficient_inventory",
        "funded -> refused: not filled: quote_expired",
        "quoted -> funded",
        "quoted -> nothing written",
        "quoted -> refused: quote expired before the deposit was observed",
        "refused -> nothing written",
        "stuck -> nothing written",
      ]
    `)
    for (const name of Object.keys(onPurpose)) {
      expect(REGISTER).toContain(`| ${name} `)
    }
    expect(onPurpose).toMatchInlineSnapshot(`
      {
        "a fill not yet submitted on a row that names a fill transaction is parked, not walked back": 972,
        "a short deposit is refused when it is first seen: today records it as funded and refuses it a pass later": 648,
        "the inventory is short and something else stops the fill too: named by the inventory, recorded first": 2232,
      }
    `)
  }, 120_000)
})
