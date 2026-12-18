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
const filling = async (store: AssetRfqSwapStore, id: string, carrierTerms?: AssetRfqCarrierTerms) => {
  await store.insertQuote(record(id, carrierTerms))
  await store.transition(id, 'quoted', 'funded', { deposit_txid: 'ff'.repeat(32), deposit_vout: 0 })
  await store.transition(id, 'funded', 'filling')
}
const attempt = async (store: AssetRfqSwapStore, id: string) => (await store.readCarrierAttempt(id))!
const rawDriver = (store: AssetRfqSwapStore) =>
  (
    store as unknown as {
      driver: {
        run: (text: string, params: unknown[]) => Promise<unknown>
        all: (text: string) => Promise<{ id: string }[]>
      }
    }
  ).driver

describe('asset RFQ carrier terms', () => {
  it('round-trips each mode and refuses terms that do not add up', () => {
    for (const terms of [purchase, receiver]) expect(carrierTermsFromJson(carrierTermsToJson(terms))).toEqual(terms)
    const json = carrierTermsToJson(receiver)
    expect(() => carrierTermsFromJson({ ...carrierTermsToJson(purchase), taxi_url: 'https://x' })).toThrow(
      "unknown key 'taxi_url'",
    )
    expect(() => carrierTermsFromJson({ ...json, loan_sats: '328' })).toThrow('loan_sats must equal physical_sats')
    expect(() => carrierTermsFromJson({ ...carrierTermsToJson(purchase), priced_sats: '2' })).toThrow(
      'physical carrier plus the service fare',
    )
    expect(() => carrierTermsFromJson({ ...json, service_fare_sats: '1' })).toThrow('service_fare_sats must be zero')
    expect(() => carrierTermsFromJson({ ...carrierTermsToJson(purchase), quote_id: 'q' })).toThrow(
      "unknown key 'quote_id'",
    )
    // A row this solver no longer writes: the sender-paid split is refused like any other unknown mode.
    expect(() => carrierTermsFromJson({ ...json, mode: 'recycle' })).toThrow("mode 'recycle' is unknown")
  })

  it('refuses invalid terms before writing the row', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await expect(store.insertQuote(record('x', { ...receiver, loanSats: 1n }))).rejects.toThrow(
      'loan_sats must equal physical_sats',
    )
    expect(await store.findById('x')).toBeUndefined()
    await store.close()
  })
})

describe('an asset RFQ carrier attempt', () => {
  it('walks from prepared to settled, and a stale expectation loses every compare-and-swap', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'a', receiver)
    expect(await store.prepareCarrierAttempt('a', { quote: 'q-1' })).toBe(true)
    expect(await store.prepareCarrierAttempt('a', { quote: 'q-1' })).toBe(false)
    const prepared = await attempt(store, 'a')
    expect(prepared).toEqual({ phase: 'prepared', snapshot: { quote: 'q-1' } })
    expect(await store.bindCarrierAttempt('a', prepared, { graph: 'g' })).toBe(true)
    expect(await store.bindCarrierAttempt('a', prepared, { graph: 'h' })).toBe(false)
    expect(await store.markCarrierAttemptSubmitting('a', await attempt(store, 'a'))).toBe(true)
    expect(await store.settleCarrierAttempt('a', await attempt(store, 'a'), 'ab'.repeat(32))).toBe(true)
    const unresolved = await store.listUnresolvedCarrierAttempts()
    expect(unresolved.records.map(({ row, attempt }) => [row.id, attempt.phase])).toEqual([['a', 'settled']])
    await store.transition('a', 'filling', 'filled', { fill_txid: 'ab'.repeat(32) })
    expect(await store.listUnresolvedCarrierAttempts()).toEqual({ records: [], quarantined: [] })
    await store.close()
  })

  it('refuses a never-submitted or cancelled attempt together with its parent', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'b', receiver)
    await filling(store, 'c', receiver)
    store.onTransition = vi.fn()
    await store.prepareCarrierAttempt('b', {})
    expect(await store.refuseNeverSubmittedCarrierAttempt('b', await attempt(store, 'b'), 'quote expired')).toBe(true)
    expect(await store.get('b')).toMatchObject({ state: 'refused', failureReason: 'quote expired' })
    expect((await attempt(store, 'b')).phase).toBe('not_submitted')
    await store.prepareCarrierAttempt('c', {})
    await store.bindCarrierAttempt('c', await attempt(store, 'c'), { graph: 'g' })
    await store.markCarrierAttemptSubmitting('c', await attempt(store, 'c'))
    const sent = await attempt(store, 'c')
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
    await store.close()
  })

  it('refuses an unattempted fill only on a recycle row, and never one with an attempt', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'd', receiver)
    await filling(store, 'e', purchase)
    await filling(store, 'f', receiver)
    await expect(store.prepareCarrierAttempt('e', {})).rejects.toThrow('not quoted as a recycle')
    expect(await store.refuseUnattemptedCarrierFill('e', 'no attempt')).toBe(false)
    await store.prepareCarrierAttempt('f', {})
    expect(await store.refuseUnattemptedCarrierFill('f', 'no attempt')).toBe(false)
    expect(await store.refuseUnattemptedCarrierFill('d', 'no attempt')).toBe(true)
    expect(await store.get('d')).toMatchObject({ state: 'refused', failureReason: 'no attempt' })
    await store.close()
  })

  it('leaves a resolved attempt out of the query, not out of the rows it decoded', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    const settle = async (id: string, txid: string) => {
      await store.prepareCarrierAttempt(id, {})
      await store.bindCarrierAttempt(id, await attempt(store, id), { graph: 'g' })
      await store.markCarrierAttemptSubmitting(id, await attempt(store, id))
      await store.settleCarrierAttempt(id, await attempt(store, id), txid)
    }
    for (const id of ['d', 'e', 'f', 'g']) await filling(store, id, receiver)
    await store.prepareCarrierAttempt('d', {})
    await store.refuseNeverSubmittedCarrierAttempt('d', await attempt(store, 'd'), 'quote expired')
    await store.prepareCarrierAttempt('e', {})
    await settle('f', 'ac'.repeat(32))
    await store.transition('f', 'filling', 'filled', { fill_txid: 'ac'.repeat(32) })
    await settle('g', 'ad'.repeat(32))
    const rows = await (
      store as unknown as { driver: { all: (text: string) => Promise<{ id: string }[]> } }
    ).driver.all(sql.unresolvedCarrierAttempts)
    expect(rows.map(({ id }) => id)).toEqual(['e', 'g'])
    expect((await store.listUnresolvedCarrierAttempts()).records.map(({ row }) => row.id)).toEqual(['e', 'g'])
    await store.close()
  })

  it('keeps a checkpoint whose phase the query cannot read, so no pin is dropped', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'h', receiver)
    await store.prepareCarrierAttempt('h', {})
    const driver = rawDriver(store)
    await driver.run(`UPDATE asset_rfq_swap SET carrier_attempt = '{}' WHERE id = ?`, ['h'])
    expect((await driver.all(sql.unresolvedCarrierAttempts)).map(({ id }) => id)).toEqual(['h'])
    // Malformed JSON would otherwise fail the whole query, so the row could never be named.
    await driver.run(`UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?`, ['not json at all', 'h'])
    expect((await driver.all(sql.unresolvedCarrierAttempts)).map(({ id }) => id)).toEqual(['h'])
    await store.close()
  })

  it('names the row of an attempt it cannot read, and keeps failing closed', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    for (const id of ['h', 'i']) await filling(store, id, receiver)
    await store.prepareCarrierAttempt('h', { inputs: [{ txid: 'aa'.repeat(32), vout: 0 }] })
    for (const unreadable of ['{}', 'not json at all', '{"v":1,"phase":"prepared","snapshot":7}']) {
      await rawDriver(store).run(`UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?`, [unreadable, 'i'])
      await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow('asset_rfq_swap row i')
    }
    await store.close()
  })

  it('quarantines an unreadable phase beside the inputs it still names', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    for (const id of ['h', 'i']) await filling(store, id, receiver)
    const healthy = [{ txid: 'aa'.repeat(32), vout: 0 }]
    const pinned = [{ txid: 'bb'.repeat(32), vout: 1 }]
    await store.prepareCarrierAttempt('h', { inputs: healthy })
    await rawDriver(store).run(`UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?`, [
      JSON.stringify({ v: 1, phase: 'warping', snapshot: { inputs: pinned } }),
      'i',
    ])
    const unresolved = await store.listUnresolvedCarrierAttempts()
    expect(unresolved.records.map(({ row, attempt }) => [row.id, attempt.phase])).toEqual([['h', 'prepared']])
    expect(unresolved.quarantined).toEqual([
      { id: 'i', snapshot: { inputs: pinned }, reason: expect.stringContaining("'warping'") },
    ])
    // Still refused on the read every tick takes, so the row is never replayed or released.
    await expect(store.readCarrierAttempt('i')).rejects.toThrow("'warping'")
    await store.close()
  })

  it('hands a terminal phase to the decoder unless the envelope is one this build wrote', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    for (const id of ['h', 'i']) await filling(store, id, receiver)
    await store.prepareCarrierAttempt('h', { inputs: [{ txid: 'aa'.repeat(32), vout: 0 }] })
    const driver = rawDriver(store)
    const foreign = [
      ['filling', { v: 2, phase: 'cancelled', snapshot: {} }],
      ['refused', { v: 2, phase: 'cancelled', snapshot: {} }],
      ['filled', { v: 2, phase: 'settled', snapshot: {} }],
      ['refused', { phase: 'cancelled', snapshot: {} }],
      ['refused', { v: true, phase: 'cancelled', snapshot: {} }],
    ] as const
    for (const [state, envelope] of foreign) {
      await driver.run(`UPDATE asset_rfq_swap SET state = ?, carrier_attempt = ? WHERE id = ?`, [
        state,
        JSON.stringify(envelope),
        'i',
      ])
      expect((await driver.all(sql.unresolvedCarrierAttempts)).map(({ id }) => id)).toContain('i')
      await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow('asset_rfq_swap row i')
    }
    await store.close()
  })

  it('hands a terminal phase to the decoder unless the envelope carries what that phase needs', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    for (const id of ['h', 'i']) await filling(store, id, receiver)
    await store.prepareCarrierAttempt('h', { inputs: [{ txid: 'aa'.repeat(32), vout: 0 }] })
    const driver = rawDriver(store)
    const txid = 'ab'.repeat(32)
    const bound = { graph: 'g' }
    const malformed = [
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
    ] as const
    for (const [state, envelope] of malformed) {
      await driver.run(`UPDATE asset_rfq_swap SET state = ?, carrier_attempt = ? WHERE id = ?`, [
        state,
        JSON.stringify(envelope),
        'i',
      ])
      expect((await driver.all(sql.unresolvedCarrierAttempts)).map(({ id }) => id)).toContain('i')
      await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow('asset_rfq_swap row i')
    }
    const resolved = [
      ['refused', { phase: 'not_submitted', snapshot: {} }],
      ['refused', { phase: 'not_submitted', snapshot: {}, binding: bound }],
      ['refused', { phase: 'cancelled', snapshot: {}, binding: bound }],
      ['filled', { phase: 'settled', snapshot: {}, binding: bound, fillTxid: txid }],
    ] as const satisfies readonly (readonly [string, CarrierAttempt])[]
    for (const [state, attempt] of resolved) {
      await driver.run(`UPDATE asset_rfq_swap SET state = ?, carrier_attempt = ? WHERE id = ?`, [
        state,
        encodeCarrierAttempt(attempt),
        'i',
      ])
      expect((await driver.all(sql.unresolvedCarrierAttempts)).map(({ id }) => id)).not.toContain('i')
      expect((await store.listUnresolvedCarrierAttempts()).records.map(({ row }) => row.id)).toEqual(['h'])
    }
    await store.close()
  })

  it('refuses to start on a readable terminal checkpoint its row state contradicts', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'i', receiver)
    const pinned = [{ txid: 'bb'.repeat(32), vout: 1 }]
    await store.prepareCarrierAttempt('i', { inputs: pinned })
    await rawDriver(store).run(`UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?`, [
      encodeCarrierAttempt({ phase: 'cancelled', snapshot: { inputs: pinned }, binding: { graph: 'g' } }),
      'i',
    ])
    await expect(store.listUnresolvedCarrierAttempts()).rejects.toThrow(
      /row i is 'filling' under a 'cancelled' carrier attempt/,
    )
    await store.close()
  })

  it('quarantines a phase no string coercion survives, beside the inputs it still names', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'h', receiver)
    const pinned = [{ txid: 'bb'.repeat(32), vout: 1 }]
    await store.prepareCarrierAttempt('h', { inputs: pinned })
    await rawDriver(store).run(`UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?`, [
      JSON.stringify({ v: 1, phase: { toString: 0 }, snapshot: { inputs: pinned } }),
      'h',
    ])
    const unresolved = await store.listUnresolvedCarrierAttempts()
    expect(unresolved.records).toEqual([])
    expect(unresolved.quarantined).toEqual([
      { id: 'h', snapshot: { inputs: pinned }, reason: expect.stringContaining('object') },
    ])
    await expect(store.readCarrierAttempt('h')).rejects.toThrow('object')
    await store.close()
  })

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

  it('carries an own __proto__ key through the copy and back out of the store', async () => {
    const parsed = JSON.parse('{"__proto__":{"evil":1},"quote":"q-1"}') as object
    const copy = detachJsonObject(parsed, 'snapshot')
    expect(Object.keys(copy)).toEqual(['__proto__', 'quote'])
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype)
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'g', receiver)
    expect(await store.prepareCarrierAttempt('g', parsed)).toBe(true)
    const stored = await attempt(store, 'g')
    expect(stored.snapshot).toEqual(copy)
    expect(await store.bindCarrierAttempt('g', stored, { graph: 'g' })).toBe(true)
    await store.close()
  })

  it('refuses a cancel that drops an own __proto__ key from the binding', async () => {
    const store = await AssetRfqSwapStore.open(':memory:', () => 1_000)
    await filling(store, 'h', receiver)
    await store.prepareCarrierAttempt('h', {})
    await store.bindCarrierAttempt('h', await attempt(store, 'h'), JSON.parse('{"__proto__":{},"graph":"g"}'))
    await store.markCarrierAttemptSubmitting('h', await attempt(store, 'h'))
    const sent = await attempt(store, 'h')
    expect(Object.keys(sent.binding!)).toEqual(['__proto__', 'graph'])
    await expect(
      store.cancelCarrierAttempt('h', sent, { ...sent, phase: 'cancelling', binding: { graph: 'g', conflict: 'k' } }),
    ).rejects.toThrow('only extend it')
    await store.close()
  })
})
