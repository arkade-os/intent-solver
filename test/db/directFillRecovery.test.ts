import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { OfferFillStore, RETRIES_EXHAUSTED } from '@arkade-os/solver-corridors/db/offerFills.js'
import { AssetRfqSwapStore, OPERATOR_PARK } from '@arkade-os/solver-corridors/db/assetRfqSwaps.js'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'
import { OFFER_CONTRACT_V1 } from '@arkade-os/solver-core/core/offerContract.js'

const deposit = 'aa'.repeat(32)
const original = 'bb'.repeat(32)
const conflict = 'cc'.repeat(32)
const script = `5120${'dd'.repeat(32)}`
const proof = { id: 'parent', depositTxid: deposit, depositVout: 0, offerPkScript: script }
const intent = (id: string) => ({
  id,
  offerTxid: deposit,
  offerVout: 0,
  offerPkScript: script,
  contractVersion: OFFER_CONTRACT_V1,
  wantAssetId: null,
  wantAmount: 10n,
  offerAssetId: null,
  offerAmount: 20n,
})
const quote = (id: string, rfqId: string) => ({
  id,
  rfqId,
  pair: 'arkade:BTC->arkade:BTC',
  fromAssetId: null,
  fromAmount: 20n,
  toAssetId: null,
  toAmount: 10n,
  makerPkScript: script,
  makerPublicKey: 'ee'.repeat(32),
  offerPkScript: script,
  offerAddress: 'ark1qoffer',
  solverPubkey: 'ff'.repeat(32),
  validUntil: 2000,
})

for (const kind of ['public', 'rfq'] as const) {
  describe(`${kind} direct fill recovery`, () => {
    async function fixture(run: (store: OfferFillStore | AssetRfqSwapStore, driver: SqlDriver) => Promise<void>) {
      const directory = mkdtempSync(join(tmpdir(), 'solver-direct-fill-db-'))
      const path = join(directory, 'parents.sqlite')
      const driver = betterSqliteDriver(path)
      const store = kind === 'public' ? await OfferFillStore.open(driver) : await AssetRfqSwapStore.open(driver)
      try {
        if (store instanceof OfferFillStore) {
          await store.insertIntent(intent(proof.id))
          await store.transition(proof.id, 'fillable', 'filling')
        } else {
          await store.insertQuote(quote(proof.id, 'ee'.repeat(32)))
          await store.transition(proof.id, 'quoted', 'funded', { deposit_txid: deposit, deposit_vout: 0 })
          await store.transition(proof.id, 'funded', 'filling')
        }
        await run(store, driver)
      } finally {
        await store.close()
        if (
          dirname(resolve(directory)) !== resolve(tmpdir()) ||
          !basename(directory).startsWith('solver-direct-fill-db-')
        )
          throw new Error('unexpected temporary directory')
        rmSync(directory, { recursive: true })
      }
    }
    const events = (driver: SqlDriver) =>
      driver.all(`SELECT * FROM ${kind === 'public' ? 'offer_fill_event' : 'asset_rfq_swap_event'}`)
    for (const state of ['filling', 'stuck'] as const) {
      it(`recovers the original from ${state} exactly once`, () =>
        fixture(async (store, driver) => {
          if (state === 'stuck') await store.fail(proof.id, 'filling', 'lost reply')
          const before = (await events(driver)).length
          store.onTransition = vi.fn()
          expect(await store.recoverDirectFill(proof, original)).toBe(true)
          expect(await store.recoverDirectFill(proof, original)).toBe(true)
          expect(await store.recoverDirectFill(proof, conflict)).toBe(false)
          expect(await store.cancelDirectFill(proof, conflict)).toBe(false)
          expect(await store.findById(proof.id)).toMatchObject({
            state: 'filled',
            fillTxid: original,
            failureReason: null,
          })
          expect((await events(driver)).length).toBe(before + 1)
          expect(store.onTransition).toHaveBeenCalledExactlyOnceWith({ id: proof.id, from: state, to: 'filled' })
        }))
      it(`records a scoped conflict from ${state} exactly once`, () =>
        fixture(async (store, driver) => {
          if (state === 'stuck') await store.fail(proof.id, 'filling', 'lost reply')
          const before = (await events(driver)).length
          store.onTransition = vi.fn()
          expect(await store.cancelDirectFill(proof, conflict)).toBe(true)
          expect(await store.cancelDirectFill(proof, conflict)).toBe(true)
          expect(await store.cancelDirectFill(proof, original)).toBe(false)
          expect(await store.recoverDirectFill(proof, original)).toBe(false)
          const to = kind === 'public' ? 'stuck' : 'refused'
          expect(await store.findById(proof.id)).toMatchObject({
            state: to,
            fillTxid: null,
            failureReason: `direct fill cancelled by confirmed conflict ${conflict}`,
          })
          expect((await events(driver)).length).toBe(before + 1)
          expect(vi.mocked(store.onTransition!).mock.calls).toEqual(
            state === to ? [] : [[{ id: proof.id, from: state, to }]],
          )
        }))
    }
    it('records a proven fill on the stuck row, never retaking a key a later row now holds', () =>
      fixture(async (store, driver) => {
        await store.fail(proof.id, 'filling', 'lost reply')
        if (store instanceof OfferFillStore) await store.insertIntent(intent('later'))
        else await store.insertQuote(quote('later', 'dd'.repeat(32)))
        const before = (await events(driver)).length
        store.onTransition = vi.fn()
        expect(await store.recoverDirectFill(proof, original)).toBe(true)
        expect(await store.recoverDirectFill(proof, original)).toBe(true)
        expect(await store.cancelDirectFill(proof, conflict)).toBe(false)
        expect(store.onTransition).toHaveBeenCalledExactlyOnceWith({ id: proof.id, from: 'stuck', to: 'filled' })
        expect(await store.findById(proof.id)).toMatchObject({
          state: 'stuck',
          fillTxid: original,
          failureReason: `direct fill recovered as ${original} after later took its ${kind === 'public' ? 'outpoint' : 'offer script'}`,
        })
        expect((await store.findById('later'))?.state).toBe(kind === 'public' ? 'fillable' : 'quoted')
        expect((await events(driver)).length).toBe(before + 1)
      }))
    for (const mismatch of [{ id: 'other' }, { depositTxid: conflict }, { depositVout: 1 }, { offerPkScript: '00' }]) {
      it(`rejects identity mismatch ${Object.keys(mismatch)[0]}`, () =>
        fixture(async (store, driver) => {
          const before = await events(driver)
          expect(await store.recoverDirectFill({ ...proof, ...mismatch }, original)).toBe(false)
          expect(await store.cancelDirectFill({ ...proof, ...mismatch }, conflict)).toBe(false)
          expect(await events(driver)).toEqual(before)
          expect((await store.findById(proof.id))?.state).toBe('filling')
        }))
    }
    for (const state of kind === 'public' ? ['fillable', 'lost', 'refused'] : ['quoted', 'funded', 'refused']) {
      it(`rejects parent state ${state}`, () =>
        fixture(async (store, driver) => {
          await driver.run(`UPDATE ${kind === 'public' ? 'offer_fill' : 'asset_rfq_swap'} SET state = ? WHERE id = ?`, [
            state,
            proof.id,
          ])
          expect(await store.recoverDirectFill(proof, original)).toBe(false)
          expect(await store.cancelDirectFill(proof, conflict)).toBe(false)
        }))
    }
    it('hands a latched parent back on proof that its attempt sent nothing', () =>
      fixture(async (store, driver) => {
        await driver.run(
          `UPDATE ${kind === 'public' ? 'offer_fill' : 'asset_rfq_swap'} SET fill_phase = 'selecting' WHERE id = ?`,
          [proof.id],
        )
        expect(await store.markSubmitting(proof.id)).toBe(true)
        expect(await store.revertDirectFill({ ...proof, depositVout: 1 })).toBe('unneeded')
        expect(await store.revertDirectFill(proof)).toBe('reverted')
        const restored = { state: kind === 'public' ? 'fillable' : 'funded', fillPhase: null }
        expect(await store.findById(proof.id)).toMatchObject(restored)
        expect(await store.revertDirectFill(proof)).toBe('unneeded')
        expect(await store.findById(proof.id)).toMatchObject(restored)
      }))
    if (kind === 'rfq')
      it('leaves a later deposit its latch where the proof was checked against a stale read', () =>
        fixture(async (store, driver) => {
          await driver.run(`UPDATE asset_rfq_swap SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
          expect(await store.markSubmitting(proof.id)).toBe(true)
          const stale = await store.findById(proof.id)
          await driver.run('UPDATE asset_rfq_swap SET deposit_txid = ? WHERE id = ?', [conflict, proof.id])
          const spy = vi.spyOn(store, 'findById').mockResolvedValue(stale!)
          expect(await store.revertDirectFill(proof)).toBe('blocked')
          spy.mockRestore()
          expect(await store.findById(proof.id)).toMatchObject({
            state: 'filling',
            fillPhase: 'submitting',
            depositTxid: conflict,
          })
        }))
    it('repairs a parent restart recovery parked, and leaves a later attempt its latch', () =>
      fixture(async (store, driver) => {
        const table = kind === 'public' ? 'offer_fill' : 'asset_rfq_swap'
        await driver.run(`UPDATE ${table} SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
        expect(await store.revertDirectFill(proof)).toBe('unneeded')
        expect(await store.markSubmitting(proof.id)).toBe(true)
        await store.fail(proof.id, 'filling', 'lost reply')
        store.onTransition = vi.fn()
        expect(await store.revertDirectFill(proof)).toBe('reverted')
        expect(await store.findById(proof.id)).toMatchObject({
          state: kind === 'public' ? 'fillable' : 'funded',
          fillPhase: null,
          failureReason: null,
          fillTxid: null,
        })
        expect(store.onTransition).toHaveBeenCalledExactlyOnceWith({
          id: proof.id,
          from: 'stuck',
          to: kind === 'public' ? 'fillable' : 'funded',
        })
      }))
    if (kind === 'public')
      it('leaves a deliberate retries-exhausted park exhausted, and lets the journal close it', () =>
        fixture(async (store, driver) => {
          const parked = `arkd refused the fill: already spent; 40${RETRIES_EXHAUSTED}`
          await driver.run(`UPDATE offer_fill SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
          expect(await store.markSubmitting(proof.id)).toBe(true)
          await store.fail(proof.id, 'filling', parked)
          // `unneeded`, not `blocked`, so `handBackLatch` still acknowledges and frees the pins.
          expect(await store.revertDirectFill(proof)).toBe('unneeded')
          expect(await store.findById(proof.id)).toMatchObject({
            state: 'stuck',
            fillTxid: null,
            failureReason: parked,
          })
        }))
    if (kind === 'rfq')
      describe('an operator park, which no no-send proof may walk back', () => {
        it('binds a recovery write to the deposit and rechecks park at dispatch', () =>
          fixture(async (store) => {
            const rfq = store as AssetRfqSwapStore
            await expect(rfq.directFillGuard({ ...proof, depositVout: 1 })).rejects.toThrow('does not match')
            const guard = await rfq.directFillGuard(proof)
            const send = vi.fn(async () => 'sent')
            await rfq.failByOperator(proof.id, 'filling', 'halt')
            expect(await guard!(send)).toBeNull()
            expect(send).not.toHaveBeenCalled()
            expect(await rfq.directFillGuard(proof)).toBeNull()
          }))

        it('permits a pending payment on an automatic park', () =>
          fixture(async (store) => {
            const rfq = store as AssetRfqSwapStore
            await rfq.fail(proof.id, 'filling', 'lost reply')
            const guard = await rfq.directFillGuard(proof)
            const result = await guard!(async () => 'sent')
            expect(await result!.reply).toBe('sent')
          }))

        const parked = async (store: AssetRfqSwapStore, driver: SqlDriver, reason: string) => {
          await driver.run(`UPDATE asset_rfq_swap SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
          expect(await store.markSubmitting(proof.id)).toBe(true)
          expect(await store.failByOperator(proof.id, 'filling', reason)).toBe(true)
        }

        it('keeps the row stuck under the operator reason, and still frees the attempt', () =>
          fixture(async (store, driver) => {
            await parked(store as AssetRfqSwapStore, driver, 'halted by treasury')
            expect(await store.revertDirectFill(proof)).toBe('unneeded')
            expect(await store.findById(proof.id)).toMatchObject({
              state: 'stuck',
              fillTxid: null,
              failureReason: `${OPERATOR_PARK}halted by treasury`,
            })
          }))

        it('refuses the repair under the lock even where the read missed the marker', () =>
          fixture(async (store, driver) => {
            await parked(store as AssetRfqSwapStore, driver, 'halted by treasury')
            const stale = await store.findById(proof.id)
            const spy = vi.spyOn(store, 'findById').mockResolvedValue({ ...stale!, failureReason: 'lost reply' })
            expect(await store.revertDirectFill(proof)).toBe('blocked')
            spy.mockRestore()
            expect(await store.findById(proof.id)).toMatchObject({
              state: 'stuck',
              failureReason: stale!.failureReason,
            })
          }))

        it('cannot be forged by an automatic reason wearing the marker', () =>
          fixture(async (store, driver) => {
            await driver.run(`UPDATE asset_rfq_swap SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
            expect(await store.markSubmitting(proof.id)).toBe(true)
            await store.fail(proof.id, 'filling', `${OPERATOR_PARK}arkd said ${OPERATOR_PARK}no`)
            expect(await store.findById(proof.id)).toMatchObject({
              failureReason: `arkd said ${OPERATOR_PARK}no`,
            })
            expect(await store.revertDirectFill(proof)).toBe('reverted')
            expect(await store.findById(proof.id)).toMatchObject({ state: 'funded', failureReason: null })
          }))

        it('marks an operator reason that already wears the marker exactly once', () =>
          fixture(async (store, driver) => {
            await parked(store as AssetRfqSwapStore, driver, `${OPERATOR_PARK}halted`)
            expect(await store.findById(proof.id)).toMatchObject({ failureReason: `${OPERATOR_PARK}halted` })
            expect(await store.revertDirectFill(proof)).toBe('unneeded')
          }))

        // The park stops the sweep driving the row; it never hides what the in-flight attempt did.
        it('still records a fill that landed on the parked row', () =>
          fixture(async (store, driver) => {
            await parked(store as AssetRfqSwapStore, driver, 'halted by treasury')
            expect(await store.recoverDirectFill(proof, original)).toBe(true)
            expect(await store.findById(proof.id)).toMatchObject({ state: 'filled', fillTxid: original })
          }))

        it('still records a confirmed conflict against the parked row', () =>
          fixture(async (store, driver) => {
            await parked(store as AssetRfqSwapStore, driver, 'halted by treasury')
            expect(await store.cancelDirectFill(proof, conflict)).toBe(true)
            expect(await store.findById(proof.id)).toMatchObject({
              state: 'refused',
              failureReason: `direct fill cancelled by confirmed conflict ${conflict}`,
            })
          }))
      })

    it('leaves a parked parent whose deposit a later row now holds', () =>
      fixture(async (store, driver) => {
        const table = kind === 'public' ? 'offer_fill' : 'asset_rfq_swap'
        await driver.run(`UPDATE ${table} SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
        expect(await store.markSubmitting(proof.id)).toBe(true)
        await store.fail(proof.id, 'filling', 'lost reply')
        if (store instanceof OfferFillStore) await store.insertIntent(intent('later'))
        else await store.insertQuote(quote('later', 'dd'.repeat(32)))
        expect(await store.revertDirectFill(proof)).toBe('unneeded')
        expect(await store.findById(proof.id)).toMatchObject({ state: 'stuck' })
      }))
    it('keeps the no-send proof when the walk-back cannot be written', () =>
      fixture(async (store, driver) => {
        const table = kind === 'public' ? 'offer_fill' : 'asset_rfq_swap'
        await driver.run(`UPDATE ${table} SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
        expect(await store.markSubmitting(proof.id)).toBe(true)
        const run = driver.run.bind(driver)
        const spy = vi
          .spyOn(driver, 'run')
          .mockImplementation((sql, params) =>
            sql.startsWith('UPDATE') ? Promise.resolve({ changes: 0 }) : run(sql, params),
          )
        expect(await store.revertDirectFill(proof)).toBe('blocked')
        spy.mockRestore()
      }))
    it('rolls back the stuck repair when its audit insert fails', () =>
      fixture(async (store, driver) => {
        const table = kind === 'public' ? 'offer_fill' : 'asset_rfq_swap'
        await driver.run(`UPDATE ${table} SET fill_phase = 'selecting' WHERE id = ?`, [proof.id])
        expect(await store.markSubmitting(proof.id)).toBe(true)
        await store.fail(proof.id, 'filling', 'lost reply')
        store.onTransition = vi.fn()
        const before = await events(driver)
        const run = driver.run.bind(driver)
        const spy = vi
          .spyOn(driver, 'run')
          .mockImplementation((sql, params) =>
            sql.startsWith('INSERT INTO') ? Promise.reject(new Error('audit failed')) : run(sql, params),
          )
        await expect(store.revertDirectFill(proof)).rejects.toThrow('audit failed')
        spy.mockRestore()
        expect(await store.findById(proof.id)).toMatchObject({ state: 'stuck', fillTxid: null })
        expect(await events(driver)).toEqual(before)
        expect(store.onTransition).not.toHaveBeenCalled()
      }))
    it('keeps generic stuck lifecycle edges closed', () =>
      fixture(async (store) => {
        await store.fail(proof.id, 'filling', 'lost reply')
        await expect(store.transition(proof.id, 'stuck', 'filled')).rejects.toThrow('illegal transition')
        await expect(store.transition(proof.id, 'stuck', 'refused')).rejects.toThrow('illegal transition')
      }))
    it('preserves recovery and idempotence after reopening SQLite', () =>
      fixture(async (store, driver) => {
        expect(await store.recoverDirectFill(proof, original)).toBe(true)
        const database = await driver.get<{ file: string }>('PRAGMA database_list')
        await store.close()
        const again = betterSqliteDriver(database!.file)
        const reopened = kind === 'public' ? await OfferFillStore.open(again) : await AssetRfqSwapStore.open(again)
        try {
          expect(await reopened.findById(proof.id)).toMatchObject({ state: 'filled', fillTxid: original })
          const before = await events(again)
          expect(await reopened.recoverDirectFill(proof, original)).toBe(true)
          expect(await reopened.findById(proof.id)).toMatchObject({ state: 'filled', fillTxid: original })
          expect(await events(again)).toEqual(before)
        } finally {
          await reopened.close()
        }
      }))
    if (kind === 'rfq') {
      it('excludes recycle_receiver carrier rows', () =>
        fixture(async (store, driver) => {
          const terms = {
            mode: 'recycle_receiver',
            quote_id: 'q',
            physical_sats: '330',
            loan_sats: '330',
            receipt_sats: '0',
            service_fare_sats: '0',
            priced_sats: '0',
            expires_at: 5000,
            taxi_url: 'http://localhost:3000',
            taxi_key: '11'.repeat(32),
          }
          await driver.run('UPDATE asset_rfq_swap SET carrier_terms = ? WHERE id = ?', [
            JSON.stringify(terms),
            proof.id,
          ])
          expect(await store.recoverDirectFill(proof, original)).toBe(false)
          expect(await store.cancelDirectFill(proof, conflict)).toBe(false)
        }))
      it('excludes any existing carrier journal', () =>
        fixture(async (store, driver) => {
          await driver.run('UPDATE asset_rfq_swap SET carrier_attempt = ? WHERE id = ?', ['{}', proof.id])
          expect(await store.recoverDirectFill(proof, original)).toBe(false)
          expect(await store.cancelDirectFill(proof, conflict)).toBe(false)
        }))
    }
    it('does not overwrite a known different fill', () =>
      fixture(async (store, driver) => {
        await driver.run(
          `UPDATE ${kind === 'public' ? 'offer_fill' : 'asset_rfq_swap'} SET fill_txid = ? WHERE id = ?`,
          [conflict, proof.id],
        )
        expect(await store.recoverDirectFill(proof, original)).toBe(false)
        expect(await store.cancelDirectFill(proof, original)).toBe(false)
      }))
    it('rejects malformed transaction identities', () =>
      fixture(async (store) => {
        expect(await store.recoverDirectFill(proof, 'bad')).toBe(false)
        expect(await store.cancelDirectFill(proof, 'bad')).toBe(false)
      }))
    it('rolls back parent change when its audit insert fails', () =>
      fixture(async (store, driver) => {
        store.onTransition = vi.fn()
        const before = await events(driver)
        const run = driver.run.bind(driver)
        const spy = vi
          .spyOn(driver, 'run')
          .mockImplementation((sql, params) =>
            sql.startsWith('INSERT INTO') ? Promise.reject(new Error('audit failed')) : run(sql, params),
          )
        await expect(store.recoverDirectFill(proof, original)).rejects.toThrow('audit failed')
        spy.mockRestore()
        expect(await store.findById(proof.id)).toMatchObject({ state: 'filling', fillTxid: null })
        expect(await events(driver)).toEqual(before)
        expect(store.onTransition).not.toHaveBeenCalled()
      }))
    it('does not audit a lost compare-and-swap', () =>
      fixture(async (store, driver) => {
        const before = await events(driver)
        const run = driver.run.bind(driver)
        const spy = vi
          .spyOn(driver, 'run')
          .mockImplementation((sql, params) =>
            sql.startsWith('UPDATE') ? Promise.resolve({ changes: 0 }) : run(sql, params),
          )
        expect(await store.recoverDirectFill(proof, original)).toBe(false)
        spy.mockRestore()
        expect(await events(driver)).toEqual(before)
      }))
  })
}
