/**
 * Behavioural guards on the only operator action that SPENDS.
 *
 * These replace what `test/cli/poolMint.test.ts` could only assert against
 * source text: that file's own docstring says it matched on the source
 * "rather than by calling the function because `packages/solver-app/src/cli.ts` runs `main()` and
 * then `process.exit()` at module load and does not export". `packages/solver-app/src/ops/pool.ts`
 * has no such problem, so the same money-safety property is asserted here by
 * actually calling it — the spend must never happen without the opt-in, and
 * never while another provider may hold reservations this process cannot see.
 *
 * The source-level guard is kept alongside, re-pointed at this module.
 */

import { createCorridorReaderSet } from '@arkade-os/solver-core/core/corridor.js'
import { ArkError, canRecoverOnchain, canSpendOffchain, type ExtendedVirtualCoin } from '@arkade-os/sdk'
import { describe, it, expect, vi } from 'vitest'
import {
  arkadeFundableSats,
  mintPool,
  poolPlan,
  committedAcrossCorridors,
  resplitFloat,
} from '@arkade-os/solver-app/ops/pool.js'
import { usableSatsOf } from '@arkade-os/solver-arkade/arkade/lockupFunding.js'
import { createReservationLedger, type ReservationLedger } from '@arkade-os/solver-arkade/arkade/reservations.js'
import type { Services } from '@arkade-os/solver-app/ops/services.js'
import { readerSetFromDeps, type FlatCorridorDeps } from '@arkade-os/solver-app/ops/corridorSet.js'
import { AssetRfqSwapStore } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { EvmSendSwapStore, type EvmSendQuoteRecord } from '@arkade-os/solver-corridors-evm/db/evmSendSwaps.js'
import { EvmReceiveSwapStore, type EvmReceiveQuoteRecord } from '@arkade-os/solver-corridors-evm/db/evmReceiveSwaps.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { evmCorridorFor } from '@arkade-os/solver-core/core/corridorPolicy.js'
import type { EvmCorridorPolicy } from '@arkade-os/solver-core/core/evmCorridorConfig.js'

const ASSET_A = `${'aa'.repeat(32)}0100`
const TOKEN_A = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const TOKEN_B = '0x6b175474e89094c44da98b954eedeac495271d0f'

const evmPolicy = (address: string, symbol: string): EvmCorridorPolicy =>
  ({
    corridor: evmCorridorFor(address, 'send'),
    token: { symbol, address, decimals: 6 },
    direction: 'send',
    enabled: true,
    limits: { minSats: 1_000, maxSats: 100_000 },
  }) as EvmCorridorPolicy

const evmQuote = (over: Partial<EvmSendQuoteRecord> = {}): EvmSendQuoteRecord =>
  ({
    id: 'swap-1',
    paymentHash: 'aa'.repeat(32),
    amountSats: 50_000,
    payoutSats: 49_500,
    evmAmount: '1000000',
    tokenAddress: TOKEN_A,
    evmContractAddress: '0x1111111111111111111111111111111111111111',
    evmChainId: 8453,
    evmTimeout: 21_000_000,
    validUntil: 1_800_000_060,
    minConfirmations: 5,
    minAgeSeconds: 720,
    evmClaimAddress: '0x2222222222222222222222222222222222222222',
    evmRefundAddress: '0x3333333333333333333333333333333333333333',
    refundLocktime: 1_800_090_000,
    providerPubkey: 'bb'.repeat(32),
    serverPubkey: 'cc'.repeat(32),
    claimDelay: 512,
    refundDelay: 1024,
    refundWithoutReceiverDelay: 1536,
    pkScript: '5120' + 'dd'.repeat(32),
    lockupAddress: 'tark1lockup',
    refundPkScript: '5120' + 'ee'.repeat(32),
    emulatorPubkey: 'ff'.repeat(32),
    clientRefundPubkey: '11'.repeat(32),
    receiverPkScript: '5120' + '22'.repeat(32),
    nonInteractiveParameters: true,
    rfqId: 'rfq-1',
    ...over,
  }) as EvmSendQuoteRecord

const evmReceiveQuote = (over: Partial<EvmReceiveQuoteRecord> = {}): EvmReceiveQuoteRecord =>
  ({ ...evmQuote(), payoutPubkey: '33'.repeat(32), rfqId: null, ...over }) as unknown as EvmReceiveQuoteRecord

const zero = () => ({ committedSats: vi.fn().mockResolvedValue(0) })

const servicesWith = (over: {
  committed?: number | (() => Promise<number>)
  spendable?: number[]
  send?: ReturnType<typeof vi.fn>
  /** Outpoint keys the ledger is holding, as `txid:vout`. */
  reserved?: string[]
  ledger?: ReservationLedger
  info?: Record<string, unknown>
  /**
   * Whole coins, when a case needs a field beyond `value` — an asset, above all.
   * `spendable` stays the shorthand for the sats-only cases that are most of them.
   */
  coins?: {
    txid: string
    vout: number
    value: number
    assets?: { assetId: string; amount: bigint }[]
    createdAt?: Date
    expiresAt?: Date
    expiresAtHeight?: number
  }[]
}) => {
  const committed = over.committed ?? 0
  const send = over.send ?? vi.fn().mockResolvedValue('ark-txid')
  // Real outpoints, not just values: the reserved filter keys on them, and a
  // fixture without them cannot tell a filtered coin from an unfiltered one.
  const coins = over.coins ?? (over.spendable ?? [300_000]).map((value, i) => ({ txid: `coin${i}`, vout: 0, value }))
  const ledger = over.ledger ?? createReservationLedger()
  for (const key of over.reserved ?? []) {
    const [txid, vout] = key.split(':')
    ledger.reserve([{ txid: txid!, vout: Number(vout) }])
  }
  const stores = {
    store: {
      committedSats: typeof committed === 'function' ? vi.fn(committed) : vi.fn().mockResolvedValue(committed),
    },
    onchainStore: zero(),
    receiveStore: zero(),
  }
  return {
    config: { limits: { minSats: 1_000, maxSats: 100_000 }, maxExposedSats: 300_000 },
    arkade: {
      reservations: ledger,
      wallet: {
        getSpendableVtxos: vi.fn().mockResolvedValue(coins),
        arkProvider: { getInfo: vi.fn().mockResolvedValue(over.info ?? { dust: 330 }) },
        getAddress: vi.fn().mockResolvedValue('tark1solver'),
        send,
      },
    },
    ...stores,
    // What `committedAcrossCorridors` iterates; `createServices` supplies it in
    // production.
    readers: readerSetFromDeps(stores as unknown as FlatCorridorDeps),
  } as unknown as Services
}

describe('poolPlan — reserved coins', () => {
  it('does not offer a coin an in-flight funding has pinned', async () => {
    // `planPool` documents its input as "already filtered of reserved", and this
    // is the caller that owes it that. Unfiltered, the split spends a coin a
    // funding is mid-flight on and that swap can no longer fund — the exact
    // collision the reservation ledger exists to prevent.
    const all = await poolPlan(servicesWith({ spendable: [300_000, 250_000] }))
    expect(all.spendable).toEqual([300_000, 250_000])

    const pinned = await poolPlan(servicesWith({ spendable: [300_000, 250_000], reserved: ['coin0:0'] }))
    expect(pinned.spendable).toEqual([250_000])
  })

  it('does not mistake the committed-rows gate for reservation safety', async () => {
    // The gate below is a proxy for a SECOND process and is explicitly loose. It
    // says nothing about this process's own ledger, so a float with nothing
    // committed can still hold pinned coins — which is precisely the in-process
    // case (admin console, lifecycle re-split) the filter is for.
    const plan = await poolPlan(servicesWith({ committed: 0, spendable: [300_000], reserved: ['coin0:0'] }))
    expect(plan.spendable).toEqual([])
    expect(plan.plan.outputs).toEqual([])
  })
})

describe('poolPlan', () => {
  it('reads the float without spending anything', async () => {
    const send = vi.fn()
    const services = servicesWith({ send })
    const result = await poolPlan(services)
    expect(result.spendable).toEqual([300_000])
    expect(send).not.toHaveBeenCalled()
  })
})

/**
 * The pool used to read a coin's whole `value` and drop its `assets`, which made an
 * asset-bearing coin indistinguishable from ordinary sats inventory. It is not: an
 * asset must ride on sats, so spending the coin leaves one dust pinned on the change
 * output that carries the asset onward. `selectLockupFunding` has discounted for that
 * since the asset-coin fix; the pool did not, so the two disagreed about what the same coin could
 * fund — the pool planning against sats the funding path already knew it could not
 * reach.
 *
 * `getSpendableVtxos` does not filter these out and cannot be asked to: the SDK builds
 * `getBalance().availableAssets` by walking that very set and reading `vtxo.assets`,
 * so a non-empty `availableAssets` and an asset-bearing spendable coin are the same
 * fact.
 */
describe('poolPlan — an asset-bearing coin is not ordinary sats', () => {
  const withAsset = (value: number) => ({
    txid: 'asset0',
    vout: 0,
    value,
    assets: [{ assetId: 'a'.repeat(64), amount: 500n }],
  })
  const plain = (value: number) => ({ txid: 'plain0', vout: 0, value })

  it('excludes unresolved withdrawal inputs from receive capacity and pool planning until released', async () => {
    const services = servicesWith({ coins: [withAsset(100_000), plain(10_000)] })
    const pending = new Set(['asset0:0'])
    services.arkade.dustSats = 330n
    services.arkade.pendingWithdrawalInputs = async () => pending
    expect(await arkadeFundableSats(services.arkade)).toBe(10_000)
    expect((await poolPlan(services)).spendable).toEqual([10_000])
    pending.clear()
    expect(await arkadeFundableSats(services.arkade)).toBe(109_670)
    expect((await poolPlan(services)).spendable).toEqual([99_670, 10_000])
  })

  it('counts a coin at what it can fund, not at what it holds', async () => {
    const result = await poolPlan(servicesWith({ coins: [withAsset(100_000)] }))
    // dust is 330 in this fixture, and that dust is spoken for before the pool gets
    // a say.
    expect(result.spendable).toEqual([99_670])
    expect(result.assetEncumberedSats).toBe(330)
    expect(result.assetBearingPieces).toBe(1)
  })

  it('drops a coin worth no more than dust instead of counting it as a piece', async () => {
    // It can pay for its own asset change and nothing else. Counted, it would occupy
    // a slot against the pool's `maxCount` ceiling while funding zero swaps — and an
    // asset corridor mints these routinely as change.
    const result = await poolPlan(servicesWith({ coins: [plain(300_000), withAsset(330)] }))
    expect(result.spendable).toEqual([300_000])
    // The whole coin is encumbered, not merely one dust of it.
    expect(result.assetEncumberedSats).toBe(330)
    expect(result.assetBearingPieces).toBe(1)
  })

  it('never reports more encumbered than a coin actually holds', async () => {
    // Below dust, so the discount would run past the coin's own value. Unclamped this
    // reports 330 sat pinned on a coin holding 200 — a figure larger than the float it
    // is describing, which is worse than saying nothing.
    const result = await poolPlan(servicesWith({ coins: [plain(300_000), withAsset(200)] }))
    expect(result.spendable).toEqual([300_000])
    expect(result.assetEncumberedSats).toBe(200)
  })

  it('leaves a coin carrying nothing completely alone', async () => {
    // The constraint the change is held to: a float with no assets plans exactly as
    // it did, and reports nothing encumbered.
    const result = await poolPlan(servicesWith({ coins: [plain(300_000), { txid: 'c1', vout: 0, value: 250_000 }] }))
    expect(result.spendable).toEqual([300_000, 250_000])
    expect(result.assetEncumberedSats).toBe(0)
    expect(result.assetBearingPieces).toBe(0)
  })

  it('does not charge for an asset on a coin a funding has already pinned', async () => {
    // Reserved coins leave the float before any of this, so one cannot show up as
    // float an operator is told is unavailable — it is not float at all right now.
    const result = await poolPlan(servicesWith({ coins: [withAsset(100_000)], reserved: ['asset0:0'] }))
    expect(result.spendable).toEqual([])
    expect(result.assetEncumberedSats).toBe(0)
    expect(result.assetBearingPieces).toBe(0)
  })

  it('agrees with the funding path about the same coin', async () => {
    // One rule, shared, rather than two spellings that drift. Were the pool to keep
    // its own, this is the assertion that would fail first.
    const coins = [withAsset(100_000), plain(80_000)]
    const result = await poolPlan(servicesWith({ coins }))
    expect(result.spendable).toEqual(coins.map((coin) => usableSatsOf(coin, 330)))
  })
})

/**
 * This number bounds how much the solver may have at risk at once
 * (`MAX_EXPOSED_SATS`), so a corridor missing from the sum is
 * headroom the cap hands out twice. It named the four stores explicitly, which
 * was correct while four was all there could be — and became a hole the moment
 * a corridor could be registered that this build was never compiled against.
 */
describe('committedAcrossCorridors', () => {
  const reader = (pair: string, sats: number) =>
    ({ descriptor: { pair }, committedSats: vi.fn().mockResolvedValue(sats) }) as never

  it('sums all three corridors, not just the Lightning one', async () => {
    const set = createCorridorReaderSet([
      reader('arkade:BTC->lightning:BTC', 1),
      reader('arkade:BTC->onchain:BTC', 2),
      reader('lightning:BTC->arkade:BTC', 4),
    ])
    expect(await committedAcrossCorridors(set)).toBe(7)
  })

  /**
   * The gap this closes. A plugged-in corridor's exposure counts against the
   * SAME cap — otherwise the solver quotes past a bound an operator set
   * deliberately, and nothing anywhere reports that it did.
   */
  it('counts a corridor this build was never compiled against', async () => {
    const set = createCorridorReaderSet([reader('arkade:BTC->lightning:BTC', 1), reader('arkade:BTC->fake:BTC', 16)])
    expect(await committedAcrossCorridors(set)).toBe(17)
  })

  it('is zero for a solver serving nothing', async () => {
    expect(await committedAcrossCorridors(createCorridorReaderSet([]))).toBe(0)
  })

  // One market registers a reader per DIRECTION, so two readers share one table.
  it('counts one store once, though a market registers it twice', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await store.insertQuote({
      id: 'swap-1',
      rfqId: 'a'.repeat(64),
      pair: `arkade:${ASSET_A}->arkade:BTC`,
      fromAssetId: ASSET_A,
      fromAmount: 100_000_000n,
      toAssetId: null,
      toAmount: 99_500_000n,
      makerPkScript: `5120${'c'.repeat(64)}`,
      makerPublicKey: 'b'.repeat(64),
      offerPkScript: `5120${'d'.repeat(64)}`,
      offerAddress: 'ark1qoffer',
      solverPubkey: 'e'.repeat(64),
      validUntil: 2_000,
    })
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')

    const set = readerSetFromDeps({
      store: zero(),
      onchainStore: zero(),
      assetRfqStore: store,
      assetRfqMarkets: [{ symbol: 'USDA', base: ASSET_A, quote: null }],
    } as unknown as FlatCorridorDeps)

    // Per reader too: a sum is blind to a reader narrowed to the WRONG pair.
    const satsFor = async (pair: string) => await [...set].find((r) => r.descriptor.pair === pair)!.committedSats()
    expect(await satsFor(`arkade:${ASSET_A}->arkade:BTC`)).toBe(99_500_000)
    expect(await satsFor(`arkade:BTC->arkade:${ASSET_A}`)).toBe(0)
    expect(await committedAcrossCorridors(set)).toBe(99_500_000)
    await store.close()
  })

  // The EVM sibling: one store per DIRECTION serves every token, so a second
  // `EVM_TOKENS` entry registers a second reader over the same table.
  it('counts one EVM store once, though two tokens register it twice', async () => {
    const store = await EvmSendSwapStore.open(betterSqliteDriver(':memory:'), () => 1_800_000_000)
    await store.insertQuote(evmQuote())
    await store.insertQuote(
      evmQuote({
        id: 'swap-2',
        rfqId: 'rfq-2',
        paymentHash: 'bb'.repeat(32),
        tokenAddress: TOKEN_B,
        amountSats: 30_000,
      }),
    )

    const set = readerSetFromDeps({
      store: zero(),
      onchainStore: zero(),
      evmSendStore: store,
      evmCorridors: [evmPolicy(TOKEN_A, 'USDC'), evmPolicy(TOKEN_B, 'DAI')],
    } as unknown as FlatCorridorDeps)

    // Per reader, and with BOTH holding a slice: swapping which reader owns
    // which leaves the sum at 80_000, so the aggregate alone cannot see it.
    const satsFor = async (pair: string) => await [...set].find((r) => r.descriptor.pair === pair)!.committedSats()
    expect(await satsFor(`arkade:BTC->ethereum:${TOKEN_A}`)).toBe(50_000)
    expect(await satsFor(`arkade:BTC->ethereum:${TOKEN_B}`)).toBe(30_000)
    expect(await committedAcrossCorridors(set)).toBe(80_000)
    await store.close()
  })

  // The receive leg registers through its OWN branch and its own descriptor
  // factory, so a send-only test would not see it wired to the wrong token.
  it('counts one EVM receive store once, though two tokens register it twice', async () => {
    const store = await EvmReceiveSwapStore.open(betterSqliteDriver(':memory:'), () => 1_800_000_000)
    await store.insertQuote(evmReceiveQuote())
    await store.insertQuote(
      evmReceiveQuote({
        id: 'swap-2',
        paymentHash: 'bb'.repeat(32),
        tokenAddress: TOKEN_B,
        amountSats: 30_000,
      }),
    )

    const set = readerSetFromDeps({
      store: zero(),
      onchainStore: zero(),
      evmReceiveStore: store,
      evmCorridors: [
        { ...evmPolicy(TOKEN_A, 'USDC'), direction: 'receive' },
        { ...evmPolicy(TOKEN_B, 'DAI'), direction: 'receive' },
      ],
    } as unknown as FlatCorridorDeps)

    const satsFor = async (pair: string) => await [...set].find((r) => r.descriptor.pair === pair)!.committedSats()
    expect(await satsFor(`ethereum:${TOKEN_A}->arkade:BTC`)).toBe(50_000)
    expect(await satsFor(`ethereum:${TOKEN_B}->arkade:BTC`)).toBe(30_000)
    expect(await committedAcrossCorridors(set)).toBe(80_000)
    await store.close()
  })
})

describe('mintPool — the spend gate', () => {
  it('refuses to spend while any corridor has a non-terminal swap', async () => {
    const send = vi.fn()
    const result = await mintPool(servicesWith({ committed: 5_000, send }))
    expect(send).not.toHaveBeenCalled()
    expect(result).toMatchObject({ committedSats: 5_000 })
    expect('refused' in result && result.refused).toMatch(/reserves coins in memory/)
  })

  it('only force lets that gate past, and says so', async () => {
    const send = vi.fn().mockResolvedValue('ark-txid')
    const result = await mintPool(servicesWith({ committed: 5_000, send }), { force: true })
    expect(send).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ txid: 'ark-txid' })
  })

  it('uses the provider ledger when in-process swaps remain committed', async () => {
    const send = vi.fn().mockResolvedValue('ark-txid')
    const services = servicesWith({ committed: 9_758, spendable: [300_000, 250_000], reserved: ['coin0:0'], send })
    const result = await mintPool(services, { inProviderProcess: true })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0].selectedVtxos.map((coin: { txid: string }) => coin.txid)).toEqual(['coin1'])
    expect(result).toMatchObject({ txid: 'ark-txid', committedSats: 9_758 })
    expect([...services.arkade.reservations.reserved()]).toEqual(['coin0:0'])
  })

  it('spends exactly once — a split is one Arkade transaction, not one per piece', async () => {
    const send = vi.fn().mockResolvedValue('ark-txid')
    const result = await mintPool(servicesWith({ send }))
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0].recipients.length).toBeGreaterThan(1)
    expect(result).toMatchObject({ txid: 'ark-txid' })
  })

  it('consolidates a float at its ceiling instead of calling it the right shape', async () => {
    const send = vi.fn().mockResolvedValue('ark-txid')
    const result = await mintPool(servicesWith({ spendable: Array.from({ length: 64 }, () => 4_000), send }))
    const { recipients, selectedVtxos } = send.mock.calls[0]![0]
    expect(selectedVtxos).toHaveLength(50)
    expect(result).toMatchObject({ minted: recipients.map((r: { amount: number }) => r.amount) })
    expect(recipients.every((r: { address: string }) => r.address === 'tark1solver')).toBe(true)
  })
})

describe('mintPool — bounded weight rejection retries', () => {
  const tooLarge = () => new ArkError(46, 'ark tx weight is too high: 41000', 'TX_TOO_LARGE')

  it('rebuilds the complete transaction with fewer inputs and bounded asset-safe outputs', async () => {
    const coins = Array.from({ length: 70 }, (_, i) => ({
      txid: `coin${i}`,
      vout: 0,
      value: 4_000,
      assets: [{ assetId: ASSET_A, amount: 1n }],
    }))
    const send = vi.fn().mockRejectedValueOnce(tooLarge()).mockResolvedValue('smaller-txid')
    const services = servicesWith({ coins, send, info: { dust: 330, vtxoMaxAmount: 30_000 } })
    const result = await mintPool(services)
    expect(send).toHaveBeenCalledTimes(2)
    const attempts = send.mock.calls.map(([attempt]) => attempt)
    expect(attempts.map((attempt) => attempt.selectedVtxos.length)).toEqual([50, 25])
    for (const attempt of attempts) {
      const amounts = attempt.recipients.map((recipient: { amount: number }) => recipient.amount)
      const inputSats = attempt.selectedVtxos.reduce((sum: number, coin: { value: number }) => sum + coin.value, 0)
      expect(amounts.reduce((sum: number, amount: number) => sum + amount, 0)).toBe(inputSats - 330)
      expect(amounts.every((amount: number) => amount >= 330 && amount <= 30_000)).toBe(true)
      expect(amounts.length + 1).toBeLessThanOrEqual(8)
    }
    expect(result).toMatchObject({
      txid: 'smaller-txid',
      minted: attempts[1].recipients.map((recipient: { amount: number }) => recipient.amount),
      spent: attempts[1].selectedVtxos.map((coin: { txid: string }) => `${coin.txid}:0`),
    })
    expect(services.arkade.wallet.getSpendableVtxos).toHaveBeenCalledTimes(2)
    expect(services.arkade.wallet.arkProvider.getInfo).toHaveBeenCalledTimes(2)
  })

  it('releases rejected pins and rereads both inventory and reservations before retrying', async () => {
    const ledger = createReservationLedger()
    const send = vi.fn().mockRejectedValueOnce(tooLarge()).mockResolvedValue('smaller-txid')
    const services = servicesWith({ committed: 9_758, spendable: Array(70).fill(4_000), send, ledger })
    const read = vi.mocked(services.arkade.wallet.getSpendableVtxos)
    const coins = await read()
    read.mockClear()
    read.mockResolvedValueOnce(coins).mockImplementationOnce(async () => {
      expect([...ledger.reserved()]).toEqual([])
      ledger.reserve([{ txid: 'coin1', vout: 0 }])
      return coins.filter((coin) => coin.txid !== 'coin0')
    })
    await mintPool(services, { inProviderProcess: true })
    const selected = send.mock.calls[1]![0].selectedVtxos.map((coin: { txid: string }) => coin.txid)
    expect(selected).not.toContain('coin0')
    expect(selected).not.toContain('coin1')
    expect([...ledger.reserved()]).toEqual(['coin1:0'])
  })

  it('rechecks aggregate commitments before a smaller attempt', async () => {
    const committed = vi.fn().mockResolvedValueOnce(0).mockResolvedValue(9_758)
    const send = vi.fn().mockRejectedValue(tooLarge())
    const result = await mintPool(servicesWith({ spendable: Array(70).fill(4_000), send, committed }))
    expect(send).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ refused: expect.stringContaining('9758 sat committed'), committedSats: 9_758 })
  })

  it('reports deferred when progressively smaller complete plans cannot make progress', async () => {
    const send = vi.fn().mockRejectedValue(tooLarge())
    const result = await mintPool(servicesWith({ spendable: Array(70).fill(4_000), send }))
    expect(send.mock.calls.map(([attempt]) => attempt.selectedVtxos.length)).toEqual([50, 25, 12, 6, 3])
    expect(result).toMatchObject({ refused: expect.stringContaining('smaller plan cannot make progress') })
  })

  it('does not repeat an oversized single-input transaction', async () => {
    const send = vi.fn().mockRejectedValue(tooLarge())
    expect(await mintPool(servicesWith({ send }))).toMatchObject({
      refused: expect.stringContaining('one-coin transaction'),
    })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([
    new Error('request timed out'),
    new Error('TX_TOO_LARGE (46): ark tx weight is too high: 41000'),
    new ArkError(46, 'unknown rejection', 'TX_TOO_LARGE'),
    new ArkError(47, 'ark tx weight is too high: 41000', 'TX_TOO_LARGE'),
  ])('never retries ambiguous or unrecognized send errors: %s', async (error) => {
    const send = vi.fn().mockRejectedValue(error)
    await expect(mintPool(servicesWith({ spendable: Array(70).fill(4_000), send }))).rejects.toBe(error)
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe('mintPool — named, pinned inputs', () => {
  it.each([
    ['mint', mintPool],
    ['resplit', resplitFloat],
  ] as const)('%s leaves swept height-denominated inventory to recovery', async (_name, reshape) => {
    const now = { timestamp: new Date(), height: 1 }
    const live = {
      ...({
        txid: '11'.repeat(32),
        vout: 0,
        value: 300_000,
        createdAt: now.timestamp,
        expiresAtHeight: 100,
      } as ExtendedVirtualCoin),
      isSwept: false,
      isPreconfirmed: false,
      isSpent: false,
      spentBy: '',
      commitmentTxIds: [],
    }
    const swept = { ...live, txid: '22'.repeat(32), value: 1_000_000, isSwept: true }
    const coins = [swept, live]
    const ledger = createReservationLedger()
    const seen: string[][] = []
    const send = vi.fn(async (_params: { selectedVtxos: readonly ExtendedVirtualCoin[] }) => {
      seen.push([...ledger.reserved()])
      return 'ark-txid'
    })
    const services = servicesWith({ coins, ledger, send })
    const read = vi.mocked(services.arkade.wallet.getSpendableVtxos)
    read.mockImplementation(async (filter) =>
      coins.filter((coin) => filter?.withRecoverable !== false || !canRecoverOnchain(coin, now)),
    )
    expect(canSpendOffchain(swept, now)).toBe(false)
    expect(canSpendOffchain(live, now)).toBe(true)
    expect(await reshape(services)).toMatchObject({ txid: 'ark-txid' })
    expect([...ledger.reserved()]).toEqual([])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0].selectedVtxos).toEqual([live])
    expect(seen).toEqual([[`${live.txid}:0`]])
    expect(read).toHaveBeenCalledWith({ withRecoverable: false, genericallySpendableOnly: true })
  })

  it('spends exactly the planned coins, never a reserved one', async () => {
    const send = vi.fn().mockResolvedValue('ark-txid')
    await mintPool(servicesWith({ spendable: [300_000, 250_000], reserved: ['coin0:0'], send }))
    expect(send.mock.calls[0]![0].selectedVtxos.map((v: { txid: string }) => v.txid)).toEqual(['coin1'])
  })

  it('pins its inputs for the send and releases them after', async () => {
    const ledger = createReservationLedger()
    const seen: string[][] = []
    const send = vi.fn(async () => {
      seen.push([...ledger.reserved()])
      return 'ark-txid'
    })
    await mintPool(servicesWith({ ledger, send }))
    expect(seen).toEqual([['coin0:0']])
    expect([...ledger.reserved()]).toEqual([])
  })

  it('releases its pins when the send throws', async () => {
    const ledger = createReservationLedger()
    const send = vi.fn().mockRejectedValue(new Error('arkd said no'))
    await expect(mintPool(servicesWith({ ledger, send }))).rejects.toThrow(/arkd said no/)
    expect([...ledger.reserved()]).toEqual([])
  })

  it('rechecks withdrawal claims after planning the split', async () => {
    const send = vi.fn()
    const pending = new Set<string>()
    const services = servicesWith({ send })
    services.arkade.pendingWithdrawalInputs = async () => pending
    vi.mocked(services.arkade.wallet.getAddress).mockImplementationOnce(async () => {
      pending.add('coin0:0')
      return 'tark1solver'
    })
    expect(await mintPool(services)).toEqual({ skipped: 'inputs-pinned' })
    expect(send).not.toHaveBeenCalled()
  })

  it('skips the pass when a funding pins a planned coin before the spend', async () => {
    const ledger = createReservationLedger()
    const send = vi.fn()
    const committed = async () => {
      ledger.reserve([{ txid: 'coin0', vout: 0 }])
      return 9_758
    }
    expect(await mintPool(servicesWith({ ledger, send, committed }), { inProviderProcess: true })).toEqual({
      skipped: 'inputs-pinned',
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('has resplitFloat report a pin collision rather than read as nothing to do', async () => {
    const ledger = createReservationLedger()
    const send = vi.fn()
    const services = servicesWith({ ledger, send })
    vi.mocked(services.arkade.wallet.getAddress).mockImplementationOnce(async () => {
      ledger.reserve([{ txid: 'coin0', vout: 0 }])
      return 'tark1solver'
    })
    expect(await resplitFloat(services)).toEqual({ skipped: 'inputs-pinned' })
    expect(send).not.toHaveBeenCalled()
  })
})

describe('poolPlan — what the planner is told', () => {
  const HOUR = 3_600_000
  const dueSoon = (value: number) => ({
    txid: 'coin0',
    vout: 0,
    value,
    createdAt: new Date(Date.now() - 240 * HOUR),
    expiresAt: new Date(Date.now() + HOUR),
  })

  it('reads the ledger after the wallet, so a pin taken during the read still counts', async () => {
    const ledger = createReservationLedger()
    const services = servicesWith({ ledger, spendable: [300_000, 250_000] })
    const read = vi.mocked(services.arkade.wallet.getSpendableVtxos)
    const coins = await read()
    read.mockImplementationOnce(async () => {
      ledger.reserve([{ txid: 'coin0', vout: 0 }])
      return coins
    })
    expect((await poolPlan(services)).spendable).toEqual([250_000])
  })

  it('leaves a coin renewal is about to take to renewal', async () => {
    expect((await poolPlan(servicesWith({ coins: [dueSoon(300_000)] }))).plan.inputs).toEqual([])
  })

  it('still cuts a due coin renewal can never take whole', async () => {
    const info = { dust: 330n, vtxoMaxAmount: 500_000n }
    const result = await poolPlan(servicesWith({ coins: [dueSoon(1_200_000)], info }))
    expect(result.plan.inputs).toEqual(['coin0:0'])
  })

  it('reads a vtxoMaxAmount of -1 as no ceiling', async () => {
    const result = await poolPlan(servicesWith({ spendable: [1_200_000], info: { dust: 330n, vtxoMaxAmount: -1n } }))
    expect(Math.max(...result.plan.outputs)).toBeGreaterThan(500_000)
  })

  it('never treats a height-denominated coin as due', async () => {
    const coins = [{ txid: 'coin0', vout: 0, value: 300_000, createdAt: new Date(), expiresAtHeight: 100 }]
    expect((await poolPlan(servicesWith({ coins }))).plan.inputs).toEqual(['coin0:0'])
  })
})
