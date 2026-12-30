/**
 * The negotiation store for `arkade:<X>->arkade:<Y>` over RFQ.
 *
 * Two invariants here are § 8's "normative solver invariants", and both are
 * load-bearing rather than tidy: single-writer CAS over a CLOSED edge set, so
 * two ticks racing one row cannot both submit a fill; and stuck-over-silence,
 * so a row that may have spent money never lands in a state that reads clean.
 *
 * The third property is this corridor's own: there is no `refunded` state,
 * because § 7.2's refund is `cancel` — a 2-of-2 of the FUNDER and the Arkade
 * Service — which this solver has no key for and cannot perform.
 */

import { describe, it, expect, onTestFinished, vi } from 'vitest'
import { AssetRfqSwapStore, type AssetRfqQuoteRecord } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { betterSqliteDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { offerExitDelay, offerScriptFrom } from '@arkade-os/solver-arkade/arkade/offerTerms.js'
import { quotedOfferSettleFor } from '@arkade-os/solver-arkade/arkade/quotedOfferSettle.js'
import { OfferNotSubmittedError } from '@arkade-os/solver-arkade/arkade/offerFulfill.js'
import { failingEventInserts, rowCount } from './failingEventInserts.js'

const ASSET_A = `${'aa'.repeat(32)}0100`
const ASSET_B = `${'bb'.repeat(32)}0100`
const PK_SCRIPT = `5120${'c'.repeat(64)}`
const OFFER_SCRIPT = `5120${'d'.repeat(64)}`

const quote = (over: Partial<AssetRfqQuoteRecord> = {}): AssetRfqQuoteRecord => ({
  id: 'swap-1',
  rfqId: 'a'.repeat(64),
  pair: `arkade:BTC->arkade:${ASSET_A}`,
  fromAssetId: null,
  fromAmount: 100_000_000n,
  toAssetId: ASSET_A,
  toAmount: 99_500_000_000n,
  makerPkScript: PK_SCRIPT,
  makerPublicKey: 'b'.repeat(64),
  offerPkScript: OFFER_SCRIPT,
  offerAddress: 'ark1qoffer',
  solverPubkey: 'e'.repeat(64),
  validUntil: 2_000,
  ...over,
})

const open = () => AssetRfqSwapStore.open(':memory:', () => 1_000)

/** A row mid-fill on a sats payout — the only shape `committedSats` counts. */
const fillingSats = async (store: AssetRfqSwapStore, id: string, pair: string, from: string, sats: bigint) => {
  await store.insertQuote(
    quote({
      id,
      pair,
      rfqId: id.padEnd(64, '0'),
      fromAssetId: from,
      toAssetId: null,
      toAmount: sats,
      offerPkScript: `5120${id.padEnd(64, 'd')}`,
    }),
  )
  await store.transition(id, 'quoted', 'funded')
  await store.transition(id, 'funded', 'filling')
}

describe('insertQuote', () => {
  it('records the terms as quoted, before anything is funded', async () => {
    const store = await open()
    const row = await store.insertQuote(quote({ emulatorPubkey: 'ab'.repeat(32) }))
    expect(row).toMatchObject({
      state: 'quoted',
      offerPkScript: OFFER_SCRIPT,
      validUntil: 2_000,
      emulatorPubkey: 'ab'.repeat(32),
    })
    await store.close()
  })

  /**
   * Amounts survive a round trip through the column exactly. They are TEXT
   * rather than INTEGER because an asset amount is 256-bit while SQLite's
   * INTEGER is a signed 64-bit — a value the protocol admits is one the column
   * would silently mangle.
   */
  it('round-trips an amount far beyond a 64-bit column', async () => {
    const store = await open()
    const huge = 10n ** 30n + 7n
    const row = await store.insertQuote(quote({ toAmount: huge }))
    expect(row.toAmount).toBe(huge)
    expect((await store.findById('swap-1'))?.toAmount).toBe(huge)
    await store.close()
  })

  it('round-trips the native fee split and each leg decimals', async () => {
    const store = await open()
    const row = await store.insertQuote(
      quote({
        pair: `arkade:${ASSET_A}->arkade:${ASSET_B}`,
        fromAssetId: ASSET_A,
        toAssetId: ASSET_B,
        fromDecimals: 6,
        toDecimals: 6,
        fromFlatFee: 30_000_000n,
        toSpread: 5_000_000n,
      }),
    )
    expect(row).toMatchObject({
      fromDecimals: 6,
      toDecimals: 6,
      fromFlatFee: 30_000_000n,
      toSpread: 5_000_000n,
    })
    expect(await store.findById('swap-1')).toMatchObject({ fromFlatFee: 30_000_000n, toSpread: 5_000_000n })
    await store.close()
  })

  /**
   * § 4.5's natural key. The atomic class has no payment hash and the spec says
   * so: "a profile without one — the atomic class today — is identified by
   * `rfq_id` alone."
   */
  it('refuses a second negotiation on the same rfq_id', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await expect(store.insertQuote(quote({ id: 'swap-2', offerPkScript: `5120${'e'.repeat(64)}` }))).rejects.toThrow()
    await store.close()
  })

  /**
   * Identical terms derive an identical covenant (§ 7.2), so two negotiations
   * can legitimately land on one address — and a single deposit there would
   * then have two rows claiming it, of which at most one fill can succeed.
   */
  it('refuses a second LIVE negotiation watching the same offer script', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await expect(store.insertQuote(quote({ id: 'swap-2', rfqId: 'f'.repeat(64) }))).rejects.toThrow()
    await store.close()
  })

  it('admits a later negotiation at an address whose earlier one lapsed', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.fail('swap-1', 'quoted', 'quote expired')
    const second = await store.insertQuote(quote({ id: 'swap-2', rfqId: 'f'.repeat(64) }))
    expect(second.state).toBe('quoted')
    await store.close()
  })
})

describe('transition — single-writer CAS over a closed edge set', () => {
  it('moves a quoted row to funded when a deposit is observed', async () => {
    const store = await open()
    await store.insertQuote(quote())
    expect(await store.transition('swap-1', 'quoted', 'funded', { deposit_txid: 'ff', deposit_vout: 0 })).toBe(true)
    expect((await store.get('swap-1')).depositTxid).toBe('ff')
    await store.close()
  })

  it('lets exactly one of two racing writers win', async () => {
    const store = await open()
    await store.insertQuote(quote())
    const [a, b] = await Promise.all([
      store.transition('swap-1', 'quoted', 'funded'),
      store.transition('swap-1', 'quoted', 'funded'),
    ])
    expect([a, b].filter(Boolean)).toHaveLength(1)
    await store.close()
  })

  /**
   * The edge that must not exist. Once `fulfill` is submitted its outcome is
   * either known or unknown — and "unknown" is `stuck`, never a retry, which is
   * how a solver double-spends its own float.
   */
  it('refuses to walk a filling row back to funded', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')
    await expect(store.transition('swap-1', 'filling', 'funded')).rejects.toThrow(/illegal transition/)
    await store.close()
  })

  it.each([
    ['quoted', 'filling'],
    ['quoted', 'filled'],
    ['funded', 'filled'],
    ['filled', 'stuck'],
    ['refused', 'quoted'],
  ] as const)('refuses the %s -> %s edge, which is not in the lifecycle', async (from, to) => {
    const store = await open()
    await store.insertQuote(quote())
    await expect(store.transition('swap-1', from, to)).rejects.toThrow(/illegal transition/)
    await store.close()
  })

  /**
   * The negotiated terms are what the covenant is DERIVED from, so a row that
   * could edit them could describe a contract that was never funded.
   */
  it.each(['to_amount', 'offer_pk_script', 'maker_pk_script', 'valid_until'])(
    'refuses to let a transition rewrite %s',
    async (column) => {
      const store = await open()
      await store.insertQuote(quote())
      await expect(store.transition('swap-1', 'quoted', 'funded', { [column]: '1' })).rejects.toThrow(
        /may not set column/,
      )
      await store.close()
    },
  )
})

describe('revertUnsubmitted — the one exception to that edge', () => {
  const filling = async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    return store
  }

  it('walks a row whose fill submitted nothing back to funded, and clears the phase', async () => {
    const store = await filling()
    expect(await store.revertUnsubmitted('swap-1')).toBe(true)
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', fillPhase: null })
    await store.close()
  })

  it('refuses a row whose attempt reached the submission, leaving it filling', async () => {
    const store = await filling()
    const stale = await store.get('swap-1')
    expect(await store.markSubmitting('swap-1')).toBe(true)
    expect(stale.fillPhase).toBe('selecting')
    expect(await store.revertUnsubmitted('swap-1')).toBe(false)
    expect(await store.get('swap-1')).toMatchObject({ state: 'filling', fillPhase: 'submitting' })
    await store.close()
  })

  it('refuses a filling row with no phase at all, which an older version left', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')
    expect((await store.get('swap-1')).fillPhase).toBeNull()
    expect(await store.revertUnsubmitted('swap-1')).toBe(false)
    expect((await store.get('swap-1')).state).toBe('filling')
    await store.close()
  })

  it('records the walk-back as its own event', async () => {
    const store = await filling()
    await store.revertUnsubmitted('swap-1')
    expect((await store.history('swap-1')).map((e) => e.to)).toEqual(['quoted', 'funded', 'filling', 'funded'])
    await store.close()
  })

  it.each(['quoted', 'funded', 'filled', 'refused', 'stuck'] as const)(
    'is a no-op from %s, so a lost race changes nothing',
    async (state) => {
      const store = await open()
      await store.insertQuote(quote())
      if (state === 'funded') await store.transition('swap-1', 'quoted', 'funded')
      if (state === 'refused') await store.fail('swap-1', 'quoted', 'declined')
      if (state === 'filled' || state === 'stuck') {
        await store.transition('swap-1', 'quoted', 'funded')
        await store.transition('swap-1', 'funded', 'filling')
        await store.transition('swap-1', 'filling', state)
      }
      const before = await store.history('swap-1')
      const announced: string[] = []
      store.onTransition = (event) => void announced.push(`${event.from}->${event.to}`)
      expect(await store.revertUnsubmitted('swap-1')).toBe(false)
      expect((await store.get('swap-1')).state).toBe(state)
      expect(await store.history('swap-1')).toEqual(before)
      expect(announced).toEqual([])
      await store.close()
    },
  )

  it('leaves the generic transition refusing the same edge', async () => {
    const store = await filling()
    await expect(store.transition('swap-1', 'filling', 'funded')).rejects.toThrow(/illegal transition/)
    await store.close()
  })

  it('announces the walk-back the way every other transition is announced', async () => {
    const store = await filling()
    const seen: string[] = []
    store.onTransition = (event) => void seen.push(`${event.from}->${event.to}`)
    await store.revertUnsubmitted('swap-1')
    expect(seen).toEqual(['filling->funded'])
    await store.close()
  })
})

describe('the fill phase', () => {
  const claimed = async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    return store
  }

  it('stamps selecting on the claim, before anything is selected or sent', async () => {
    const store = await claimed()
    expect(await store.get('swap-1')).toMatchObject({ state: 'filling', fillPhase: 'selecting' })
    await store.close()
  })

  it('latches a claimed row, and is not a transition', async () => {
    const store = await claimed()
    const announced: string[] = []
    store.onTransition = (event) => void announced.push(`${event.from}->${event.to}`)
    expect(await store.markSubmitting('swap-1')).toBe(true)
    expect(await store.get('swap-1')).toMatchObject({ state: 'filling', fillPhase: 'submitting' })
    expect(announced).toEqual([])
    expect((await store.history('swap-1')).map((e) => e.to)).toEqual(['quoted', 'funded', 'filling'])
    await store.close()
  })

  it('lets only one attempt latch a claim — the model`s NoLatch', async () => {
    const store = await claimed()
    await store.revertUnsubmitted('swap-1')
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    expect(await store.markSubmitting('swap-1')).toBe(true)
    expect(await store.markSubmitting('swap-1')).toBe(false)
    await store.close()
  })

  it.each(['quoted', 'funded', 'filled', 'refused', 'stuck'] as const)('refuses to latch a %s row', async (state) => {
    const store = await open()
    await store.insertQuote(quote())
    if (state === 'funded') await store.transition('swap-1', 'quoted', 'funded')
    if (state === 'refused') await store.fail('swap-1', 'quoted', 'declined')
    if (state === 'filled' || state === 'stuck') {
      await store.transition('swap-1', 'quoted', 'funded')
      await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
      await store.transition('swap-1', 'filling', state)
    }
    expect(await store.markSubmitting('swap-1')).toBe(false)
    expect((await store.get('swap-1')).state).toBe(state)
    await store.close()
  })

  it('refuses to latch a filling row with no phase, which an older version left', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')
    expect(await store.markSubmitting('swap-1')).toBe(false)
    expect((await store.get('swap-1')).fillPhase).toBeNull()
    await store.close()
  })

  it('adds the column to a database that predates it, leaving existing rows NULL', async () => {
    const driver = betterSqliteDriver(':memory:')
    await driver.exec(`CREATE TABLE asset_rfq_swap (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      rfq_id TEXT NOT NULL, pair TEXT NOT NULL, from_asset_id TEXT, from_amount TEXT NOT NULL,
      to_asset_id TEXT, to_amount TEXT NOT NULL, maker_pk_script TEXT NOT NULL, maker_public_key TEXT NOT NULL,
      offer_pk_script TEXT NOT NULL, offer_address TEXT NOT NULL, solver_pubkey TEXT NOT NULL,
      valid_until INTEGER NOT NULL, deposit_txid TEXT, deposit_vout INTEGER, fill_txid TEXT, failure_reason TEXT
    )`)
    await driver.run(
      `INSERT INTO asset_rfq_swap (id, state, created_at, updated_at, rfq_id, pair, from_amount, to_amount,
         maker_pk_script, maker_public_key, offer_pk_script, offer_address, solver_pubkey, valid_until)
       VALUES ('old', 'filling', 1, 1, 'r', 'p', '1', '2', 'c', 'd', 'e', 'a', 'f', 2000)`,
    )

    const legacy = await AssetRfqSwapStore.open(driver, () => 1_000)
    expect(await legacy.get('old')).toMatchObject({ state: 'filling', fillPhase: null, emulatorPubkey: null })
    await expect(AssetRfqSwapStore.open(driver, () => 1_000)).resolves.toBeInstanceOf(AssetRfqSwapStore)
    expect((await legacy.get('old')).fillPhase).toBeNull()
    await legacy.close()
  })

  it('reads a row from before contract_version as NULL, and settles it on the v2 tree', async () => {
    const xonly = (fill: number) => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
    const derivation = {
      serverPubkey: xonly(2),
      emulatorPubkey: xonly(4),
      hrp: 'tark',
      exitDelay: offerExitDelay(605_184),
      taker: xonly(5),
    }
    const maker = { script: `5120${'cc'.repeat(32)}`, key: hex.encode(xonly(3)) }
    const v2 = offerScriptFrom(derivation)({
      rfqId: 'r',
      wantAmount: 2n,
      wantAssetId: ASSET_A,
      offerAssetId: null,
      makerPkScript: maker.script,
      makerPublicKey: maker.key,
    })
    const driver = betterSqliteDriver(':memory:')
    await driver.exec(`CREATE TABLE asset_rfq_swap (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      rfq_id TEXT NOT NULL, pair TEXT NOT NULL, from_asset_id TEXT, from_amount TEXT NOT NULL,
      to_asset_id TEXT, to_amount TEXT NOT NULL, maker_pk_script TEXT NOT NULL, maker_public_key TEXT NOT NULL,
      offer_pk_script TEXT NOT NULL, offer_address TEXT NOT NULL, solver_pubkey TEXT NOT NULL,
      valid_until INTEGER NOT NULL, deposit_txid TEXT, deposit_vout INTEGER, fill_txid TEXT, failure_reason TEXT,
      quote_implied_mantissa TEXT, quote_implied_scale INTEGER, quote_gives_base INTEGER,
      fill_price_mantissa TEXT, fill_price_scale INTEGER, fill_phase TEXT
    )`)
    await driver.run(
      `INSERT INTO asset_rfq_swap (id, state, created_at, updated_at, rfq_id, pair, from_amount, to_asset_id,
         to_amount, maker_pk_script, maker_public_key, offer_pk_script, offer_address, solver_pubkey, valid_until,
         deposit_txid, deposit_vout)
       VALUES ('old', 'funded', 1, 1, 'r', 'p', '1', ?, '2', ?, ?, ?, ?, 'f', 2000, ?, 0)`,
      [ASSET_A, maker.script, maker.key, v2.pkScript, v2.address, 'a'.repeat(64)],
    )

    const store = await AssetRfqSwapStore.open(driver, () => 1_000)
    const row = await store.get('old')
    expect(row.contractVersion).toBeNull()
    const fulfill = async () => 'fill'.padEnd(64, '0')
    const settle = quotedOfferSettleFor({
      ctx: {} as never,
      emulatorUrl: 'http://emulator.test',
      derivation,
      outpointsAt: async () => [{ txid: 'a'.repeat(64), vout: 0, sats: 1n, assets: [] }],
      fulfill,
    })
    await expect(settle(row)).resolves.toBe('fill'.padEnd(64, '0'))
    await store.close()
  })
})

describe('fail — routed by exposure, which is what an operator acts on', () => {
  it('sends an unfunded quote to refused, because nothing was ever at stake', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.fail('swap-1', 'quoted', 'quote expired')
    expect(await store.get('swap-1')).toMatchObject({ state: 'refused', failureReason: 'quote expired' })
    await store.close()
  })

  /**
   * A deposit sitting at the offer address is the CLIENT's money, not this
   * solver's: nothing has been submitted, so a lapsed quote here is still
   * clean. The client reclaims with `cancel`, which needs no solver signature.
   */
  it('sends a funded-but-unsubmitted row to refused, not stuck', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.fail('swap-1', 'funded', 'quote expired before fill')
    expect((await store.get('swap-1')).state).toBe('refused')
    await store.close()
  })

  /** Stuck-over-silence: `filling` may already have spent, so only a human can say. */
  it('sends a submitted row to stuck', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')
    await store.fail('swap-1', 'filling', 'emulator refused')
    expect(await store.get('swap-1')).toMatchObject({ state: 'stuck', failureReason: 'emulator refused' })
    await store.close()
  })

  it('refuses to fail a terminal row rather than reporting success', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.fail('swap-1', 'quoted', 'declined')
    await expect(store.fail('swap-1', 'refused', 'again')).rejects.toThrow(/terminal/)
    await store.close()
  })
})

describe('committedSats — exposure the float dashboard reads', () => {
  it('reports nothing for a quote nobody has funded', async () => {
    const store = await open()
    await store.insertQuote(quote())
    expect(await store.committedSats()).toBe(0)
    await store.close()
  })

  /**
   * The payout leg here is an ASSET, so no sats are committed even mid-fill.
   * Summing its atomic units into a sats total would add two different units
   * into one number, which is worse than reporting nothing.
   */
  it('reports no sats for an asset payout in flight', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')
    expect(await store.committedSats()).toBe(0)
    await store.close()
  })

  it('reports the payout when the leg being paid IS sats', async () => {
    const store = await open()
    await store.insertQuote(
      quote({ pair: `arkade:${ASSET_A}->arkade:BTC`, fromAssetId: ASSET_A, toAssetId: null, toAmount: 99_500_000n }),
    )
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling')
    expect(await store.committedSats()).toBe(99_500_000)
    await store.close()
  })

  it('counts a single pair when asked for one', async () => {
    const store = await open()
    await fillingSats(store, 'swap-1', `arkade:${ASSET_A}->arkade:BTC`, ASSET_A, 99_500_000n)
    await fillingSats(store, 'swap-2', `arkade:${ASSET_B}->arkade:BTC`, ASSET_B, 40_000_000n)

    expect(await store.committedSats(`arkade:${ASSET_A}->arkade:BTC`)).toBe(99_500_000)
    expect(await store.committedSats(`arkade:${ASSET_B}->arkade:BTC`)).toBe(40_000_000)
    expect(await store.committedSats()).toBe(139_500_000)
    await store.close()
  })
})

describe('reads the sweep and the console depend on', () => {
  it('finds a negotiation by its rfq id', async () => {
    const store = await open()
    await store.insertQuote(quote())
    expect((await store.findByRfqId('a'.repeat(64)))?.id).toBe('swap-1')
    expect(await store.findByRfqId('0'.repeat(64))).toBeNull()
    await store.close()
  })

  it('finds the live negotiation watching an offer script', async () => {
    const store = await open()
    await store.insertQuote(quote())
    expect((await store.findLiveByOfferScript(OFFER_SCRIPT))?.id).toBe('swap-1')
    await store.close()
  })

  it('stops finding it once the negotiation is terminal', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.fail('swap-1', 'quoted', 'expired')
    expect(await store.findLiveByOfferScript(OFFER_SCRIPT)).toBeUndefined()
    await store.close()
  })

  it('lists only non-terminal rows for the sweep', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.insertQuote(quote({ id: 'swap-2', rfqId: 'f'.repeat(64), offerPkScript: `5120${'e'.repeat(64)}` }))
    await store.fail('swap-2', 'quoted', 'declined')
    expect((await store.listNonTerminal()).map((r) => r.id)).toEqual(['swap-1'])
    await store.close()
  })

  it('records a timeline a human can read', async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    expect((await store.history('swap-1')).map((e) => e.to)).toEqual(['quoted', 'funded'])
    await store.close()
  })

  it('keeps the first fill mark when a replayed recovery records a second', async () => {
    const store = await open()
    onTestFinished(() => store.close())
    await store.insertQuote(quote())
    await store.recordFillMark('swap-1', { mantissa: 100_000n, scale: 0 })
    await store.recordFillMark('swap-1', { mantissa: 90_000n, scale: 2 })
    expect(await store.get('swap-1')).toMatchObject({ fillPriceMantissa: 100_000n, fillPriceScale: 0 })
  })

  it('throws on an id it does not hold, which is how fall-through reads it', async () => {
    const store = await open()
    await expect(store.get('nope')).rejects.toThrow(/no asset rfq swap/)
    await store.close()
  })

  it.each(['quoted', 'funded', 'filling'] as const)('reports %s as holding the offer script', async (state) => {
    const store = await open()
    await store.insertQuote(quote())
    if (state !== 'quoted') await store.transition('swap-1', 'quoted', 'funded')
    if (state === 'filling') await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    expect(await store.heldByLiveNegotiation(OFFER_SCRIPT)).toBe(true)
    await store.close()
  })

  it.each(['filled', 'refused', 'stuck'] as const)('releases the offer script once %s', async (state) => {
    const store = await open()
    await store.insertQuote(quote())
    if (state === 'refused') await store.fail('swap-1', 'quoted', 'declined')
    else {
      await store.transition('swap-1', 'quoted', 'funded')
      await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
      await store.transition('swap-1', 'filling', state)
    }
    expect(await store.heldByLiveNegotiation(OFFER_SCRIPT)).toBe(false)
    await store.close()
  })
})

/** The phase is what makes each exit sound. */
describe('a fill arkd rejected at submit', () => {
  const latched = async () => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })
    await store.markSubmitting('swap-1')
    return store
  }

  it('refuses a latched row whose deposit was spent elsewhere, rather than sticking it', async () => {
    const store = await latched()
    const announced: string[] = []
    store.onTransition = (event) => void announced.push(`${event.from}->${event.to}`)
    expect(await store.refuseRejectedSubmit('swap-1', 'deposit gone')).toBe(true)
    expect(await store.get('swap-1')).toMatchObject({
      state: 'refused',
      fillPhase: null,
      failureReason: 'deposit gone',
    })
    expect(announced).toEqual(['filling->refused'])
    expect((await store.history('swap-1')).map((e) => e.to)).toEqual(['quoted', 'funded', 'filling', 'refused'])
    await store.close()
  })

  it('walks a latched row back to funded when one of our own coins was spent', async () => {
    const store = await latched()
    expect(await store.revertRejectedSubmit('swap-1')).toBe(true)
    expect(await store.get('swap-1')).toMatchObject({ state: 'funded', fillPhase: null })
    await store.close()
  })

  it.each(['selecting', null] as const)('leaves a %s row alone: it was never told anything', async (phase) => {
    const store = await open()
    await store.insertQuote(quote())
    await store.transition('swap-1', 'quoted', 'funded')
    await store.transition('swap-1', 'funded', 'filling', ...(phase ? [{ fill_phase: phase }] : []))
    expect(await store.refuseRejectedSubmit('swap-1', 'deposit gone')).toBe(false)
    expect(await store.revertRejectedSubmit('swap-1')).toBe(false)
    expect((await store.get('swap-1')).state).toBe('filling')
    await store.close()
  })

  it.each(['filled', 'stuck'] as const)('is a no-op once the row is %s, so a lost race changes nothing', async (to) => {
    const store = await latched()
    await store.transition('swap-1', 'filling', to)
    expect(await store.refuseRejectedSubmit('swap-1', 'deposit gone')).toBe(false)
    expect(await store.revertRejectedSubmit('swap-1')).toBe(false)
    expect((await store.get('swap-1')).state).toBe(to)
    await store.close()
  })
})

/** The REAL adapter against the REAL store — the pair production runs. */
describe('a deposit already gone when the adapter looked', () => {
  const xonly = (fill: number) => schnorr.getPublicKey(new Uint8Array(32).fill(fill))
  const derivation = {
    serverPubkey: xonly(2),
    emulatorPubkey: xonly(4),
    hrp: 'tark',
    exitDelay: offerExitDelay(605_184),
    taker: xonly(5),
  }
  const maker = { script: `5120${'cc'.repeat(32)}`, key: hex.encode(xonly(3)) }

  it('refuses typed, so the claimed row walks back instead of needing a human', async () => {
    const terms = {
      rfqId: 'a'.repeat(64),
      wantAmount: 99_500_000_000n,
      wantAssetId: ASSET_A,
      offerAssetId: null,
      makerPkScript: maker.script,
      makerPublicKey: maker.key,
    }
    const derived = offerScriptFrom(derivation)(terms)
    const store = await open()
    await store.insertQuote(
      quote({
        offerPkScript: derived.pkScript,
        offerAddress: derived.address,
        makerPkScript: maker.script,
        makerPublicKey: maker.key,
      }),
    )
    await store.transition('swap-1', 'quoted', 'funded', { deposit_txid: 'a'.repeat(64), deposit_vout: 0 })
    await store.transition('swap-1', 'funded', 'filling', { fill_phase: 'selecting' })

    const fulfill = vi.fn()
    const settle = quotedOfferSettleFor({
      ctx: {} as never,
      emulatorUrl: 'http://emulator.test',
      derivation,
      outpointsAt: async () => [],
      fulfill: fulfill as never,
    })
    const error = await settle(await store.get('swap-1')).then(
      () => null,
      (e: unknown) => e,
    )

    expect(error).toBeInstanceOf(OfferNotSubmittedError)
    expect(fulfill).not.toHaveBeenCalled()
    expect(await store.revertUnsubmitted('swap-1')).toBe(true)
    expect((await store.get('swap-1')).state).toBe('funded')
    await store.close()
  })
})

it('insertQuote() leaves no row behind when its event cannot be written', async () => {
  const driver = failingEventInserts()
  const broken = await AssetRfqSwapStore.open(driver, () => 1_000)
  await expect(broken.insertQuote(quote())).rejects.toThrow('event insert failed')
  expect(await rowCount(driver, 'asset_rfq_swap')).toBe(0)
  await broken.close()
})
