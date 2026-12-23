import { describe, expect, it, vi } from 'vitest'
import {
  AssetRfqSwapStore,
  carrierTermsFromJson,
  carrierTermsToJson,
  type AssetRfqCarrierTerms,
} from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import * as sql from '@arkade-os/solver-corridors/db/assetRfqSwaps.sql.js'
import {
  decodeCarrierAttempt,
  detachJsonObject,
  encodeCarrierAttempt,
  type CarrierAttempt,
} from '@arkade-os/solver-corridors/db/carrierAttempt.js'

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
  it('round-trips each mode and refuses inconsistent terms', () => {
    for (const terms of [purchase, receiver]) expect(carrierTermsFromJson(carrierTermsToJson(terms))).toEqual(terms)
    const purchaseJson = carrierTermsToJson(purchase)
    const receiverJson = carrierTermsToJson(receiver)
    const invalid: [Record<string, unknown>, string][] = [
      [{ ...purchaseJson, taxi_url: 'https://x' }, "unknown key 'taxi_url'"],
      [{ ...receiverJson, loan_sats: '328' }, 'loan_sats must equal physical_sats'],
      [{ ...purchaseJson, priced_sats: '2' }, 'physical carrier plus the service fare'],
      [{ ...receiverJson, service_fare_sats: '1' }, 'service_fare_sats must be zero'],
      [{ ...purchaseJson, quote_id: 'q' }, "unknown key 'quote_id'"],
      [{ ...receiverJson, mode: 'recycle' }, "mode 'recycle' is unknown"],
    ]
    for (const [json, error] of invalid) expect(() => carrierTermsFromJson(json)).toThrow(error)
  })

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
      await store.transition('a', 'filling', 'filled', { fill_txid: txid })
      expect(await store.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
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
      const cancelling: CarrierAttempt = { ...sent, phase: 'cancelling', binding: { ...sent.binding, conflict: 'k' } }
      expect(await store.cancelCarrierAttempt('c', sent, cancelling)).toBe(true)
      expect(await store.refuseCancelledCarrierAttempt('c', await attempt(store, 'c'), 'conflict landed')).toBe(true)
      expect(await store.get('c')).toMatchObject({ state: 'refused', failureReason: 'conflict landed' })
      expect(await store.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
      expect(vi.mocked(store.onTransition!).mock.calls).toEqual([
        [{ id: 'b', from: 'filling', to: 'refused' }],
        [{ id: 'c', from: 'filling', to: 'refused' }],
      ])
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
      const resolved: [string, CarrierAttempt][] = [
        ['refused', { phase: 'not_submitted', snapshot: {} }],
        ['refused', { phase: 'not_submitted', snapshot: {}, binding: bound }],
        ['refused', { phase: 'cancelled', snapshot: {}, binding: bound }],
        ['filled', { phase: 'settled', snapshot: {}, binding: bound, fillTxid: txid }],
      ]
      for (const [state, carrierAttempt] of resolved) {
        await rewrite(store, 'i', encodeCarrierAttempt(carrierAttempt), state)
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
        encodeCarrierAttempt({ phase: 'cancelled', snapshot: { inputs: pinned }, binding: { graph: 'g' } }),
      )
      await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow(
        /row i is 'filling' under a 'cancelled' carrier attempt/,
      )
    }))

  it('decodes only the envelope this build wrote', () => {
    const quoted: CarrierAttempt = { phase: 'quoted', snapshot: { b: 1, a: [true, null] }, binding: { q: 'x' } }
    const encoded = encodeCarrierAttempt(quoted)
    expect(encoded).toBe('{"v":1,"phase":"quoted","snapshot":{"a":[true,null],"b":1},"binding":{"q":"x"}}')
    expect(decodeCarrierAttempt(encoded)).toEqual(quoted)
    expect(() => decodeCarrierAttempt('{"v":2,"phase":"prepared","snapshot":{}}')).toThrow('version')
    expect(() => decodeCarrierAttempt('{"v":1,"phase":"quoted","snapshot":{}}')).toThrow('no quote binding')
    expect(() =>
      encodeCarrierAttempt({ phase: 'settled', snapshot: {}, binding: {}, fillTxid: 'AB'.repeat(32) }),
    ).toThrow('not canonical')
    expect(() => detachJsonObject({ amount: 1n }, 'snapshot')).toThrow('bigint')
    expect(() => detachJsonObject({ at: new Date() }, 'snapshot')).toThrow('live instance')
    expect(() => detachJsonObject({ n: 2 ** 53 }, 'snapshot')).toThrow('exactly representable')
  })

  it('preserves own __proto__ keys through copies and storage, and rejects cancels that drop one', async () => {
    const parsed = JSON.parse('{"__proto__":{"evil":1},"quote":"q-1"}') as object
    const copy = detachJsonObject(parsed, 'snapshot')
    expect(Object.keys(copy)).toEqual(['__proto__', 'quote'])
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype)
    await withStore(async (store) => {
      await filling(store, 'g', receiver)
      expect(await store.prepareCarrierAttempt('g', parsed)).toBe(true)
      const stored = await attempt(store, 'g')
      expect(stored.snapshot).toEqual(copy)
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
