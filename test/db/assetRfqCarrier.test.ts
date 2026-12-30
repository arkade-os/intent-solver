import { describe, expect, it, vi } from 'vitest'
import { AssetRfqSwapStore, type AssetRfqCarrierTerms } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import * as sql from '@arkade-os/solver-corridors/db/assetRfqSwaps.sql.js'
import { encodeTaxiAttempt, type TaxiAttempt } from '@arkade-taxi/client/fills'

const purchase: AssetRfqCarrierTerms = {
  mode: 'purchase',
  physicalSats: 330n,
  loanSats: 0n,
  receiptSats: 0n,
  serviceFareSats: 5n,
  pricedSats: 335n,
  expiresAt: 5_000,
}
const receiver: AssetRfqCarrierTerms = {
  mode: 'recycle_receiver',
  quoteId: 'q-2',
  physicalSats: 330n,
  loanSats: 330n,
  receiptSats: 0n,
  serviceFareSats: 0n,
  pricedSats: 0n,
  expiresAt: 5_000,
  taxiUrl: 'https://taxi.example.com',
  taxiKey: '11'.repeat(32),
}
const txid = 'ab'.repeat(32)
const inputs = [{ txid: 'aa'.repeat(32), vout: 0 }]
const pinned = [{ txid: 'bb'.repeat(32), vout: 1 }]

const record = (id: string, carrierTerms?: AssetRfqCarrierTerms) => ({
  id,
  rfqId: id,
  pair: 'arkade:BTC->arkade:BTC',
  fromAssetId: null,
  fromAmount: 20n,
  toAssetId: null,
  toAmount: 10n,
  makerPkScript: `5120${'aa'.repeat(32)}`,
  makerPublicKey: 'bb'.repeat(32),
  offerPkScript: `5120${id.charCodeAt(0).toString(16).padStart(64, '0')}`,
  offerAddress: 'ark1qoffer',
  solverPubkey: 'ee'.repeat(32),
  validUntil: 2_000,
  ...(carrierTerms ? { carrierTerms } : {}),
})

const withStore = async (run: (store: AssetRfqSwapStore) => Promise<void>) => {
  const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
  try {
    await run(store)
  } finally {
    await store.close()
  }
}

const filling = async (store: AssetRfqSwapStore, id: string, carrierTerms?: AssetRfqCarrierTerms) => {
  await store.insertQuote(record(id, carrierTerms))
  await store.transition(id, 'quoted', 'funded', { deposit_txid: 'ff'.repeat(32), deposit_vout: 0 })
  await store.transition(id, 'funded', 'filling')
}

const attempt = async (store: AssetRfqSwapStore, id: string) => (await store.readCarrierAttempt(id))!

const submitted = async (store: AssetRfqSwapStore, id: string) => {
  await store.prepareCarrierAttempt(id, {})
  await store.bindCarrierAttempt(id, await attempt(store, id), { graph: 'g' })
  await store.markCarrierAttemptSubmitting(id, await attempt(store, id))
  return attempt(store, id)
}

const rawDriver = (store: AssetRfqSwapStore) =>
  (
    store as unknown as {
      driver: {
        run: (text: string, params: unknown[]) => Promise<unknown>
        all: (text: string) => Promise<{ id: string }[]>
      }
    }
  ).driver

const rawIds = async (store: AssetRfqSwapStore) =>
  (await rawDriver(store).all(sql.unresolvedCarrierAttempts)).map(({ id }) => id)

const rewrite = (store: AssetRfqSwapStore, id: string, carrierAttempt: string, state?: string) => {
  const driver = rawDriver(store)
  return state === undefined
    ? driver.run('UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?', [carrierAttempt, id])
    : driver.run('UPDATE asset_rfq_swap SET state = ?, carrier_attempt = ? WHERE id = ?', [state, carrierAttempt, id])
}

describe('asset RFQ carrier terms', () => {
  it('refuses invalid terms before writing the row', () =>
    withStore(async (store) => {
      await expect(store.insertQuote(record('x', { ...receiver, loanSats: 1n }))).rejects.toThrow(
        'loan_sats must equal physical_sats',
      )
      expect(await store.findById('x')).toBeUndefined()
    }))
})

describe('an asset RFQ carrier attempt', () => {
  it('walks prepared to settled and rejects stale compare-and-swap expectations', () =>
    withStore(async (store) => {
      await filling(store, 'a', receiver)
      expect(await store.prepareCarrierAttempt('a', { quote: 'q-1' })).toBe(true)
      expect(await store.prepareCarrierAttempt('a', { quote: 'q-1' })).toBe(false)
      const prepared = await attempt(store, 'a')
      expect(prepared).toEqual({ phase: 'prepared', snapshot: { quote: 'q-1' } })
      expect(await store.bindCarrierAttempt('a', prepared, { graph: 'g' })).toBe(true)
      expect(await store.bindCarrierAttempt('a', prepared, { graph: 'h' })).toBe(false)
      expect(await store.markCarrierAttemptSubmitting('a', await attempt(store, 'a'))).toBe(true)
      expect(await store.settleCarrierAttempt('a', await attempt(store, 'a'), txid)).toBe(true)
      expect(
        (await store.listUnresolvedCarrierAttempts()).records.map(({ row, attempt }) => [row.id, attempt.phase]),
      ).toEqual([['a', 'settled']])
      expect(await store.failByOperator('a', 'filling', 'halt market')).toBe(false)
      expect(await store.fail('a', 'filling', 'stale sweep')).toBe(false)
      expect(await store.transition('a', 'filling', 'filled', { fill_txid: txid })).toBe(true)
      expect(await store.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
    }))

  it('records proof of the same submitted fill once if park won during the lookup', () =>
    withStore(async (store) => {
      await filling(store, 'a', receiver)
      const current = await submitted(store, 'a')
      expect(await store.failByOperator('a', 'filling', 'halt market')).toBe(true)
      store.onTransition = vi.fn()
      expect(await store.settleCarrierAttempt('a', { ...current, binding: { graph: 'other' } }, txid)).toBe(false)
      expect(await store.get('a')).toMatchObject({ state: 'stuck', fillTxid: null })
      expect((await store.listUnresolvedCarrierAttempts()).records).toMatchObject([{ attempt: current }])
      expect(await store.settleCarrierAttempt('a', current, txid)).toBe(true)
      expect(await store.settleCarrierAttempt('a', current, txid)).toBe(false)
      expect(await store.get('a')).toMatchObject({ state: 'filled', fillTxid: txid, failureReason: null })
      expect(await attempt(store, 'a')).toEqual({ ...current, phase: 'settled', fillTxid: txid })
      expect(await store.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
      expect(store.onTransition).toHaveBeenCalledExactlyOnceWith({ id: 'a', from: 'stuck', to: 'filled' })
    }))

  it('records a late fill without taking its script back from a newer negotiation', () =>
    withStore(async (store) => {
      await filling(store, 'a', receiver)
      const current = await submitted(store, 'a')
      await store.failByOperator('a', 'filling', 'freeze')
      await store.insertQuote({ ...record('b', receiver), offerPkScript: record('a').offerPkScript })
      expect(await store.settleCarrierAttempt('a', current, txid)).toBe(true)
      expect(await store.get('a')).toMatchObject({ state: 'stuck', fillTxid: txid })
      expect(await store.findLiveByOfferScript(record('a').offerPkScript)).toMatchObject({ id: 'b', state: 'quoted' })
      expect(await store.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
      expect((await store.listForSweep()).map((row) => row.id)).toEqual(['b'])
    }))

  it('limits extra sweep work to an operator park after the submission latch', () =>
    withStore(async (store) => {
      for (const id of ['a', 'b', 'c', 'd']) await filling(store, id, receiver)
      await store.prepareCarrierAttempt('a', {})
      const automatic = await submitted(store, 'b')
      await submitted(store, 'c')
      await store.failByOperator('a', 'filling', 'prepared only')
      await store.fail('b', 'filling', 'operator park: ordinary error')
      await store.failByOperator('c', 'filling', 'halt')
      expect(await store.settleCarrierAttempt('b', automatic, txid)).toBe(false)
      expect((await store.listNonTerminal()).map((row) => row.id)).toEqual(['d'])
      expect((await store.listForSweep()).map((row) => row.id).sort()).toEqual(['c', 'd'])
    }))

  it('starts writes only for the current filling attempt and lets park proceed before the reply', () =>
    withStore(async (store) => {
      await filling(store, 'a', receiver)
      const current = await submitted(store, 'a')
      const write = vi.fn(async () => 'sent')
      const stale = { ...current, binding: { graph: 'stale' } }
      await expect(store.startCarrierWrite('a', stale, write)).rejects.toThrow('inactive')
      let reply!: (result: string) => void
      const pending = new Promise<string>((resolve) => (reply = resolve))
      const started = vi.fn(() => pending)
      const sending = store.startCarrierWrite('a', current, started)
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce())
      expect(await store.failByOperator('a', 'filling', 'halt market')).toBe(true)
      await expect(store.startCarrierWrite('a', current, write)).rejects.toThrow('inactive')
      expect(write).not.toHaveBeenCalled()
      reply('first reply')
      expect(await sending).toBe('first reply')
      expect((await store.listUnresolvedCarrierAttempts()).records).toMatchObject([{ attempt: current }])
    }))

  it('refuses never-submitted or cancelled attempts with their parent and audit transitions', () =>
    withStore(async (store) => {
      await filling(store, 'b', receiver)
      await filling(store, 'c', receiver)
      store.onTransition = vi.fn()
      await store.prepareCarrierAttempt('b', {})
      expect(await store.refuseNeverSubmittedCarrierAttempt('b', await attempt(store, 'b'), 'quote expired')).toBe(true)
      expect(await store.get('b')).toMatchObject({ state: 'refused', failureReason: 'quote expired' })
      expect((await attempt(store, 'b')).phase).toBe('not_submitted')

      const sent = await submitted(store, 'c')
      await expect(
        store.cancelCarrierAttempt('c', sent, { ...sent, phase: 'cancelling', binding: { graph: 'other' } }),
      ).rejects.toThrow('only extend it')
      const cancelling: TaxiAttempt = { ...sent, phase: 'cancelling', binding: { ...sent.binding, conflict: 'k' } }
      expect(await store.cancelCarrierAttempt('c', sent, cancelling)).toBe(true)
      expect(await store.refuseCancelledCarrierAttempt('c', await attempt(store, 'c'), 'conflict landed')).toBe(true)
      expect(await store.get('c')).toMatchObject({ state: 'refused', failureReason: 'conflict landed' })
      expect(await store.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
      expect(vi.mocked(store.onTransition!).mock.calls).toEqual([
        [{ id: 'b', from: 'filling', to: 'refused' }],
        [{ id: 'c', from: 'filling', to: 'refused' }],
      ])
    }))

  it('records only the exact parked cancellation and leaves an automatic stop alone', () =>
    withStore(async (store) => {
      for (const id of ['a', 'b']) {
        await filling(store, id, receiver)
        const sent = await submitted(store, id)
        await store.cancelCarrierAttempt(id, sent, {
          ...sent,
          phase: 'cancelling',
          binding: { ...sent.binding, conflict: txid },
        })
      }
      await store.failByOperator('a', 'filling', 'halt market')
      await store.fail('b', 'filling', 'unrelated spender')
      const current = await attempt(store, 'a')
      const stale = { ...current, binding: { ...current.binding, conflict: 'other' } }
      store.onTransition = vi.fn()
      expect(await store.refuseCancelledCarrierAttempt('a', stale, 'stale')).toBe(false)
      expect(await store.refuseCancelledCarrierAttempt('b', current, 'automatic')).toBe(false)
      expect((await store.listUnresolvedCarrierAttempts()).records).toHaveLength(2)
      expect(await store.refuseCancelledCarrierAttempt('a', current, 'conflict landed')).toBe(true)
      expect(await store.refuseCancelledCarrierAttempt('a', current, 'duplicate')).toBe(false)
      expect(await store.settleCarrierAttempt('a', current, txid)).toBe(false)
      expect(await store.get('a')).toMatchObject({ state: 'refused', fillTxid: null, failureReason: 'conflict landed' })
      expect(await attempt(store, 'a')).toEqual({ ...current, phase: 'cancelled' })
      expect(await rawIds(store)).toEqual(['b'])
      expect((await store.history('a')).at(-1)).toMatchObject({ from: 'stuck', to: 'refused' })
      expect(store.onTransition).toHaveBeenCalledExactlyOnceWith({ id: 'a', from: 'stuck', to: 'refused' })
    }))

  it('refuses an unattempted fill only on a recycle row, and never one with an attempt', () =>
    withStore(async (store) => {
      await filling(store, 'd', receiver)
      await filling(store, 'e', purchase)
      await filling(store, 'f', receiver)
      await expect(store.prepareCarrierAttempt('e', {})).rejects.toThrow('not quoted as a recycle')
      expect(await store.refuseUnattemptedCarrierFill('e', 'no attempt')).toBe(false)
      await store.prepareCarrierAttempt('f', {})
      expect(await store.refuseUnattemptedCarrierFill('f', 'no attempt')).toBe(false)
      expect(await store.refuseUnattemptedCarrierFill('d', 'no attempt')).toBe(true)
      expect(await store.get('d')).toMatchObject({ state: 'refused', failureReason: 'no attempt' })
    }))

  it('queries only unresolved checkpoints, including terminal ones whose parent is still filling', () =>
    withStore(async (store) => {
      for (const id of ['d', 'e', 'f', 'g']) await filling(store, id, receiver)
      await store.prepareCarrierAttempt('d', {})
      await store.refuseNeverSubmittedCarrierAttempt('d', await attempt(store, 'd'), 'quote expired')
      await store.prepareCarrierAttempt('e', {})
      for (const [id, fillTxid] of [
        ['f', 'ac'.repeat(32)],
        ['g', 'ad'.repeat(32)],
      ] as const) {
        await submitted(store, id)
        await store.settleCarrierAttempt(id, await attempt(store, id), fillTxid)
      }
      await store.transition('f', 'filling', 'filled', { fill_txid: 'ac'.repeat(32) })
      expect(await rawIds(store)).toEqual(['e', 'g'])
      expect((await store.listUnresolvedCarrierAttempts()).records.map(({ row }) => row.id)).toEqual(['e', 'g'])
    }))

  it('keeps unreadable checkpoints in the raw query and fails closed with the row id', () =>
    withStore(async (store) => {
      for (const id of ['h', 'i']) await filling(store, id, receiver)
      await store.prepareCarrierAttempt('h', { inputs })
      for (const unreadable of ['{}', 'not json at all', '{"v":1,"phase":"prepared","snapshot":7}']) {
        await rewrite(store, 'i', unreadable)
        expect(await rawIds(store)).toContain('i')
        await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow('asset_rfq_swap row i')
      }
    }))

  it('quarantines unknown or non-string phases beside pinned inputs and keeps reads failing closed', async () => {
    for (const [phase, reason] of [
      ['warping', "'warping'"],
      [{ toString: 0 }, 'object'],
    ] as const) {
      await withStore(async (store) => {
        for (const id of ['h', 'i']) await filling(store, id, receiver)
        await store.prepareCarrierAttempt('h', { inputs })
        await rewrite(store, 'i', JSON.stringify({ v: 1, phase, snapshot: { inputs: pinned } }))
        const unresolved = await store.listUnresolvedCarrierAttempts()
        expect(unresolved.records.map(({ row, attempt }) => [row.id, attempt.phase])).toEqual([['h', 'prepared']])
        expect(unresolved.quarantined).toEqual([
          { id: 'i', snapshot: { inputs: pinned }, reason: expect.stringContaining(reason) },
        ])
        await expect(store.readCarrierAttempt('i')).rejects.toThrow(reason)
      })
    }
  })

  it('accepts only canonical envelopes for terminal phases', () =>
    withStore(async (store) => {
      for (const id of ['h', 'i']) await filling(store, id, receiver)
      await store.prepareCarrierAttempt('h', { inputs })
      const bound = { graph: 'g' }
      const rejected: [string, Record<string, unknown>][] = [
        ['filling', { v: 2, phase: 'cancelled', snapshot: {} }],
        ['refused', { v: 2, phase: 'cancelled', snapshot: {} }],
        ['filled', { v: 2, phase: 'settled', snapshot: {} }],
        ['refused', { phase: 'cancelled', snapshot: {} }],
        ['refused', { v: true, phase: 'cancelled', snapshot: {} }],
        ['filled', { v: 1, phase: 'settled', snapshot: {} }],
        ['filled', { v: 1, phase: 'settled', snapshot: {}, binding: bound }],
        ['refused', { v: 1, phase: 'not_submitted', snapshot: 7 }],
        ['refused', { v: 1, phase: 'not_submitted', snapshot: {}, binding: 7 }],
        ['refused', { v: 1, phase: 'not_submitted', snapshot: {}, fill_txid: txid }],
        ['refused', { v: 1, phase: 'cancelled', snapshot: {} }],
        ['refused', { v: 1, phase: 'cancelled', snapshot: {}, binding: bound, fill_txid: txid }],
        ['filled', { v: 1, phase: 'settled', snapshot: {}, binding: bound, fill_txid: txid.toUpperCase() }],
        ['filled', { v: 1, phase: 'settled', snapshot: {}, binding: bound, fill_txid: 'ab'.repeat(31) }],
        ['filled', { v: 1, phase: 'settled', snapshot: {}, binding: bound, fill_txid: 'ab'.repeat(31) + '\u0000x' }],
        ['filled', { v: 1, phase: 'settled', snapshot: {}, binding: bound, fill_txid: txid + '\u0000x' }],
      ]
      for (const [state, envelope] of rejected) {
        await rewrite(store, 'i', JSON.stringify(envelope), state)
        expect(await rawIds(store)).toContain('i')
        await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow('asset_rfq_swap row i')
      }
      const resolved: [string, TaxiAttempt][] = [
        ['refused', { phase: 'not_submitted', snapshot: {} }],
        ['refused', { phase: 'not_submitted', snapshot: {}, binding: bound }],
        ['refused', { phase: 'cancelled', snapshot: {}, binding: bound }],
        ['filled', { phase: 'settled', snapshot: {}, binding: bound, fillTxid: txid }],
      ]
      for (const [state, carrierAttempt] of resolved) {
        await rewrite(store, 'i', encodeTaxiAttempt(carrierAttempt), state)
        expect(await rawIds(store)).not.toContain('i')
        expect((await store.listUnresolvedCarrierAttempts()).records.map(({ row }) => row.id)).toEqual(['h'])
      }
    }))

  it('refuses to start on a readable terminal checkpoint its row state contradicts', () =>
    withStore(async (store) => {
      await filling(store, 'i', receiver)
      await store.prepareCarrierAttempt('i', { inputs: pinned })
      await rewrite(
        store,
        'i',
        encodeTaxiAttempt({ phase: 'cancelled', snapshot: { inputs: pinned }, binding: { graph: 'g' } }),
      )
      await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow(
        /row i is 'filling' under a 'cancelled' carrier attempt/,
      )
    }))

  it('preserves own __proto__ keys through storage and rejects cancels that drop one', async () => {
    const parsed = JSON.parse('{"__proto__":{"evil":1},"quote":"q-1"}') as object
    await withStore(async (store) => {
      await filling(store, 'g', receiver)
      expect(await store.prepareCarrierAttempt('g', parsed)).toBe(true)
      const stored = await attempt(store, 'g')
      expect(Object.keys(stored.snapshot)).toEqual(['__proto__', 'quote'])
      expect(Object.getPrototypeOf(stored.snapshot)).toBe(Object.prototype)
      expect(await store.bindCarrierAttempt('g', stored, { graph: 'g' })).toBe(true)

      await filling(store, 'h', receiver)
      await store.prepareCarrierAttempt('h', {})
      await store.bindCarrierAttempt('h', await attempt(store, 'h'), JSON.parse('{"__proto__":{},"graph":"g"}'))
      await store.markCarrierAttemptSubmitting('h', await attempt(store, 'h'))
      const sent = await attempt(store, 'h')
      expect(Object.keys(sent.binding!)).toEqual(['__proto__', 'graph'])
      await expect(
        store.cancelCarrierAttempt('h', sent, { ...sent, phase: 'cancelling', binding: { graph: 'g', conflict: 'k' } }),
      ).rejects.toThrow('only extend it')
    })
  })
})
