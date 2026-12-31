import { ASSET_RFQ } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { heldOf } from '@arkade-os/solver-arkade/arkade/offerFill.js'
import { OfferNotSubmittedError, OfferSubmitRejectedError } from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { RFQ_ASSET_SWAP_DIRECTED_NONCE } from '@arkade-os/solver-core/core/rfqContract.js'
import {
  AssetRfqSwapService,
  type AssetRfqDeps,
  type ObservedDeposit,
} from '@arkade-os/solver-corridors/asset/assetRfqOrchestrator.js'
import { AssetRfqSwapStore, type AssetRfqSwapRow } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { SwapService } from '@arkade-os/solver-next/application/swap_service.js'
import { SwapContractDepositGone, SwapContractFillNotSent } from '@arkade-os/solver-next/domain/shared/error.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { AssetRfqOffers } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_offers.js'
import { AssetRfqRepository } from '@arkade-os/solver-next/infrastructure/db/asset_rfq_repository.js'
import { FromAssetSwap } from '@arkade-os/solver-next/infrastructure/legs/from_asset_swap.js'
import { ToAssetSwapPayout } from '@arkade-os/solver-next/infrastructure/legs/to_asset_swap_payout.js'
import type { SwapContractFills } from '@arkade-os/solver-next/ports/arkade.js'
import { Side, seeded, sideAt, type Drive, type Tick, type Trace } from './advanceDifference.support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { withTxid } from './support.js'

export interface AssetRfqTrace extends Trace {
  readonly quoted: boolean
  /** Fills the rail took after their quote had run out. */
  readonly lateFills: number
}

const MOVES_MONEY = /^ark\.settle\b/
const MAX_PASSES_A_TICK = 8
const STEPS = 40
const START = 1_800_000_000
const VALIDITY_SECONDS = 30
const ASSET_A = `${'aa'.repeat(32)}0100`
const ASSET_B = `${'ab'.repeat(32)}0100`
const FEED = { feedUrl: 'https://feed.example/btc', pricePath: 'price', carrierSats: 0n, feeBps: 50 }
const WIDE = { min: 1n, max: 10n ** 24n }
const BTC_MARKET = { base: null, quote: ASSET_A, symbol: 'USDA', baseDecimals: 8, quoteDecimals: 6 }
const ASSET_MARKET = { base: ASSET_A, quote: ASSET_B, symbol: 'USDB', baseDecimals: 6, quoteDecimals: 6 }
const PAIRS = [
  { market: BTC_MARKET, from: null, to: ASSET_A, amount: 100_000_000n },
  { market: BTC_MARKET, from: ASSET_A, to: null, amount: 5_000_000n },
  { market: ASSET_MARKET, from: ASSET_A, to: ASSET_B, amount: 5_000_000n },
] as const

type Output = ObservedDeposit & { is: 'live' | 'spent' }

const viewOf = (row: AssetRfqSwapRow): Tick['row'] => ({
  state: row.state,
  updatedAt: row.updatedAt - START,
  fillPhase: row.fillPhase,
  depositTxid: row.depositTxid,
  depositVout: row.depositVout,
  fillTxid: row.fillTxid,
  failureReason: row.failureReason,
})

const nameOf = (assetId: string | null): string => (assetId === null ? 'BTC' : assetId)
const bigintAsText = (_key: string, value: unknown): unknown => (typeof value === 'bigint' ? value.toString() : value)

/**
 * One seeded scenario, driven by today's orchestrator or by the model over the same table and the same fakes.
 * A tick of today is its `tick`, which takes one step: a deposit is seen on one tick and filled on the next.
 * A tick of the model is `advance` until nothing changes, stopped where today stops: at a row come to `funded`.
 * The price a fill is marked at is not written by the model, and is not compared.
 */
export const runScenario = async (seed: number, drive: Drive): Promise<AssetRfqTrace> => {
  const rand = seeded(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  const chance = (p: number) => rand() < p
  const events: string[] = []
  const ticks: Tick[] = []
  let calls: string[] = []
  let now = START + 100
  const clock = () => now

  const pair = pick(PAIRS)
  const w = {
    throwOnce: new Set<string>(),
    outputs: [] as Output[],
    available: new Map<string | null, bigint>([[pair.to, chance(0.95) ? 10n ** 18n : 0n]]),
    isApproved: true,
    settle: 'ok' as 'ok' | 'notSubmitted' | 'rejected' | 'depositSpent' | 'throwBefore' | 'throwAfter' | 'sentButThrew',
    /** Seconds the choosing of coins takes, before the fill is submitting. */
    settleTakes: 0,
    fillsSent: 0,
    lateFills: 0,
  }
  const guard = (name: string) => {
    calls.push(name)
    if (w.throwOnce.delete(name)) {
      throw new Error(`${name} failed`)
    }
  }

  const store = await AssetRfqSwapStore.open(':memory:', clock)
  const deps: AssetRfqDeps = {
    store,
    markets: [{ ...pair.market, ...FEED, sellBase: WIDE, buyBase: WIDE }],
    solverPubkey: 'e'.repeat(64),
    quoteValiditySeconds: VALIDITY_SECONDS,
    dustSats: 330n,
    now: clock,
    fetchPrice: async () => ({ mantissa: 100_000n, scale: 0 }),
    deriveOffer: () => ({ pkScript: `5120${'d'.repeat(64)}`, address: 'tark1offer' }),
    depositAt: async (_script, depositLeg, accept) => {
      guard('ark.depositAt')
      const live = w.outputs.filter((output) => output.is === 'live' && (accept === undefined || accept(output)))
      const largest = live.reduce<Output | null>(
        (best, output) => (best === null || heldOf(output, depositLeg) > heldOf(best, depositLeg) ? output : best),
        null,
      )
      return largest === null
        ? null
        : { txid: largest.txid, vout: largest.vout, sats: largest.sats, assets: largest.assets }
    },
    balance: async () => (guard('ark.balance'), new Map(w.available)),
    settle: async (row, options) => {
      guard('ark.settle')
      if (w.settle === 'notSubmitted') {
        throw new OfferNotSubmittedError('no spendable coins to pay the maker')
      }
      if (w.settle === 'throwBefore') {
        throw new Error('offer inconsistency: the script does not encode the stated terms')
      }
      now += w.settleTakes
      if (options?.markSubmitting && !(await options.markSubmitting())) {
        throw new OfferNotSubmittedError('the fill was not submitting')
      }
      const isDeposit = (output: Output) => output.txid === row.depositTxid && output.vout === row.depositVout
      // The fill spends the deposit, so the server takes none whose deposit is gone.
      const isDepositLive = w.outputs.some((output) => isDeposit(output) && output.is === 'live')
      if (w.settle === 'rejected' || w.settle === 'depositSpent' || !isDepositLive) {
        throw new OfferSubmitRejectedError('arkd rejected the fill', [], w.settle !== 'rejected')
      }
      if (w.settle === 'throwAfter') {
        throw new Error('arkd timed out')
      }
      w.fillsSent += 1
      w.lateFills += now > row.validUntil ? 1 : 0
      w.outputs = w.outputs.map((output) => (isDeposit(output) ? { ...output, is: 'spent' } : output))
      w.available.set(row.toAssetId, (w.available.get(row.toAssetId) ?? 0n) - row.toAmount)
      if (w.settle === 'sentButThrew') {
        throw new Error('the answer was lost')
      }
      return `fill-${w.fillsSent}`
    },
    ...(chance(0.6)
      ? { approvalGate: async () => (w.isApproved ? { proceed: true } : { proceed: false, reason: 'held' }) }
      : {}),
  }
  const service = new AssetRfqSwapService(deps)

  const closed = async (quoted: boolean): Promise<AssetRfqTrace> => {
    await store.close()
    return { quoted, lateFills: w.lateFills, events, ticks }
  }
  const outcome = await service.quote({
    rfqId: 'a'.repeat(64),
    pair: `arkade:${nameOf(pair.from)}->arkade:${nameOf(pair.to)}`,
    amount: pair.amount,
    amountSide: 'from',
    makerPkScript: `5120${'c'.repeat(64)}`,
    makerPublicKey: 'b'.repeat(64),
    ...(pair.from !== null && pair.to !== null ? { contractVersion: RFQ_ASSET_SWAP_DIRECTED_NONCE } : {}),
  })
  if (!outcome.accepted) {
    return closed(false)
  }
  const { swap } = outcome
  const id = swap.id

  // The port says how a fill that sent nothing ended with the errors of the domain; the wallet has its own.
  const fills: SwapContractFills = {
    fill: async (offer, beforeSending) => {
      try {
        return Txid.of(await deps.settle(await store.get(offer.id), { markSubmitting: beforeSending }))
      } catch (error) {
        if (error instanceof OfferSubmitRejectedError && error.depositSpent) {
          throw new SwapContractDepositGone(error.message)
        }
        if (error instanceof OfferNotSubmittedError || error instanceof OfferSubmitRejectedError) {
          throw new SwapContractFillNotSent(error.message)
        }
        throw error
      }
    },
  }
  const time = () => Timestamp.ofUnixSeconds(now)
  const sql = (store as any).driver
  const offers = new AssetRfqOffers(sql, time)
  const legs = {
    from: new FromAssetSwap(offers, {
      at: async (offer, accept) => {
        const isAccepted = (deposit: ObservedDeposit) => accept(withTxid(deposit))
        const deposit = await deps.depositAt(offer.outputScript, offer.depositAssetId, isAccepted)
        return deposit && withTxid(deposit)
      },
    }),
    to: new ToAssetSwapPayout(offers, { available: () => deps.balance() }, fills, offers, time),
  }
  const gates = {
    isApproved: async () => deps.approvalGate === undefined || w.isApproved,
    takeDeposit: async () => true,
  }
  const model = new SwapService([new RouteLegs(ASSET_RFQ, legs, gates)], new AssetRfqRepository(sql, time))
  const tickOf: Record<Side, () => Promise<unknown>> = {
    [Side.Today]: () => service.tick(id),
    [Side.Model]: async () => {
      for (let pass = 0; pass < MAX_PASSES_A_TICK; pass++) {
        const before = await store.get(id)
        const { hasMoved } = await model.advance(SwapId.of(id), time())
        const after = await store.get(id)
        const cameToFunded = after.state === 'funded' && before.state !== 'funded'
        if (
          cameToFunded ||
          (!hasMoved && JSON.stringify(after, bigintAsText) === JSON.stringify(before, bigintAsText))
        ) {
          return
        }
      }
      throw new Error(`seed ${seed}: still changing after ${MAX_PASSES_A_TICK} passes`)
    },
  }

  const deposit = () => {
    const amount = swap.fromAmount + pick([0n, 0n, 0n, 0n, 0n, 0n, -1n, 1n, -swap.fromAmount / 2n])
    const stray = chance(0.1) ? [{ assetId: ASSET_B, amount: 7n }] : []
    const held: Pick<Output, 'sats' | 'assets'> =
      swap.fromAssetId === null
        ? { sats: amount, assets: stray }
        : { sats: 330n, assets: [{ assetId: swap.fromAssetId, amount }, ...stray] }
    w.outputs = [...w.outputs, { txid: `dep-${w.outputs.length}`, vout: pick([0, 1]), ...held, is: 'live' }]
  }
  const takeBack = () => {
    const taken = w.outputs.find((output) => output.is === 'live')
    w.outputs = w.outputs.map((output) => (output === taken ? { ...output, is: 'spent' } : output))
  }
  let editedByHand: string | null = null
  const byHand = (statement: string) => {
    editedByHand = statement.replace('UPDATE asset_rfq_swap SET ', '')
    return sql.exec(statement)
  }

  const eventsByWeight: [number, string, () => void | Promise<void>][] = [
    [30, 'tick', () => {}],
    [5, 'clock', () => void (now += pick([1, 1, 5, 10, 29, 30, 31, 60]))],
    [3, 'clockToExpiry', () => void (now = Math.max(now, swap.validUntil + pick([-1, 0, 1])))],
    [7, 'deposit', deposit],
    [2, 'takeBack', takeBack],
    [
      3,
      'inventory',
      () => void w.available.set(swap.toAssetId, swap.toAmount + pick([10n ** 9n, 0n, -1n, -swap.toAmount])),
    ],
    [3, 'approval', () => void (w.isApproved = !w.isApproved)],
    [
      5,
      'settle',
      () =>
        void (w.settle = pick([
          'ok',
          'ok',
          'notSubmitted',
          'rejected',
          'depositSpent',
          'throwBefore',
          'throwAfter',
          'sentButThrew',
        ])),
    ],
    [2, 'settleTakes', () => void (w.settleTakes = pick([0, 0, VALIDITY_SECONDS + 1]))],
    [3, 'throwOnce', () => void w.throwOnce.add(pick(['ark.depositAt', 'ark.balance']))],
    [
      3,
      'corrupt',
      () =>
        byHand(
          pick([
            `UPDATE asset_rfq_swap SET state = 'quoted'`,
            `UPDATE asset_rfq_swap SET state = 'funded'`,
            `UPDATE asset_rfq_swap SET state = 'filling'`,
            `UPDATE asset_rfq_swap SET state = 'filling', fill_phase = 'selecting'`,
            `UPDATE asset_rfq_swap SET state = 'filling', fill_phase = 'submitting'`,
            `UPDATE asset_rfq_swap SET fill_phase = NULL`,
            `UPDATE asset_rfq_swap SET fill_txid = 'by-hand'`,
            `UPDATE asset_rfq_swap SET deposit_txid = NULL, deposit_vout = NULL`,
          ]),
        ),
    ],
  ]
  const total = eventsByWeight.reduce((sum, [weight]) => sum + weight, 0)
  const choose = () => {
    let at = rand() * total
    for (const event of eventsByWeight) {
      if ((at -= event[0]) < 0) {
        return event
      }
    }
    return eventsByWeight[0]!
  }
  if (chance(0.8)) {
    deposit()
    events.push('deposited at start')
  }

  for (let step = 0; step < STEPS; step++) {
    const [, name, apply] = choose()
    if (name !== 'tick') {
      editedByHand = null
      await Promise.resolve(apply()).catch(() => undefined)
      events.push(`${editedByHand === null ? name : `${name}(${editedByHand})`}@${ticks.length}`)
      continue
    }
    calls = []
    const loaded = viewOf(await store.get(id))
    const faults = [...w.throwOnce].sort().join()
    const threw = await tickOf[sideAt(drive, ticks.length)]().then(
      () => null,
      (error: unknown) => String(error instanceof Error ? error.message : error).replaceAll(id, 'ID'),
    )
    const moving = calls.filter((call) => MOVES_MONEY.test(call))
    ticks.push({ at: now - START, calls: moving, threw, loaded, row: viewOf(await store.get(id)), faults })
  }
  return closed(true)
}
