import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { betterSqliteDriver, type SqlDriver } from '@arkade-os/solver-db/driver.js'
import { LegState } from '@arkade-os/solver-next/domain/swap/leg.js'
import { SwapOutcome } from '@arkade-os/solver-next/domain/swap/swap_state.js'
import { MIGRATIONS } from '@arkade-os/solver-next/infrastructure/db/migrations/migrations.js'
import { Migrator } from '@arkade-os/solver-next/infrastructure/db/migrations/migrator.js'
import { drawSchema } from './drawSchema.support.js'

const HASH = 'a'.repeat(64)
let db: SqlDriver

const quote = async (id: string, hash: string): Promise<void> => {
  await db.run("INSERT INTO swap (id, created_at, amount_mode, payment_hash) VALUES (?, 1, 'exactOut', ?)", [id, hash])
  await db.run("INSERT INTO swap_leg VALUES (?, 'from', 'vhtlc', 'BTC', '1000', NULL, 'locked', 1, 99)", [id])
  await db.run("INSERT INTO swap_leg VALUES (?, 'to', 'onchain-htlc', 'BTC', '990', NULL, 'pending', 1, NULL)", [id])
}
const pay = (number: number) =>
  db.run("INSERT INTO attempt (swap_id, side, action, number, started_at) VALUES ('A', 'to', 'lock', ?, 5)", [number])
const handBack = () =>
  db.run("INSERT INTO attempt (swap_id, side, action, number, started_at) VALUES ('A', 'from', 'refund', 1, 5)")
const paymentEnded = (number: number, result: string, reference: string | null = null) =>
  db.run("UPDATE attempt SET result = ?, reference = ? WHERE side = 'to' AND number = ?", [result, reference, number])
const end = (id: string, outcome: string) =>
  db.run('UPDATE swap SET outcome = ?, reason = ?, outcome_at = 7 WHERE id = ?', [
    outcome,
    '{"code":"quote_expired"}',
    id,
  ])
const moveTo = (state: string) => db.run("UPDATE swap_leg SET state = ? WHERE swap_id = 'A' AND side = 'to'", [state])

beforeEach(async () => {
  db = betterSqliteDriver(':memory:')
  await db.exec('PRAGMA foreign_keys = ON')
  await Migrator.of(MIGRATIONS, () => 1).migrate(db)
  await db.run("INSERT INTO asset VALUES ('BTC', 8), ('USD', 2)")
  await quote('A', HASH)
})
afterEach(() => db.close())

describe('what the database holds about a payout and its deposit', () => {
  it('keeps the deposit until every payment is known to be over', async () => {
    await pay(1)
    await pay(2)
    await paymentEnded(2, 'not_sent')
    await expect(handBack()).rejects.toThrow('payout_may_be_out')
    await paymentEnded(1, 'returned')
    await handBack()
  })

  it('lets the deposit go once the payout came back to us', async () => {
    await pay(1)
    await paymentEnded(1, 'sent', 'tx')
    await expect(handBack()).rejects.toThrow('payout_may_be_out')
    await moveTo(LegState.Refunded)
    await handBack()
  })

  it('starts no payout after the deposit went back, nor for a swap that is over', async () => {
    await handBack()
    await expect(pay(1)).rejects.toThrow('deposit_already_handed_back')
    await end('A', SwapOutcome.Stuck)
    await expect(pay(1)).rejects.toThrow('swap_is_over')
  })

  it('keeps each attempt, once, with the one way it ended', async () => {
    await pay(1)
    await expect(pay(1)).rejects.toThrow('UNIQUE')
    await expect(paymentEnded(1, 'sent')).rejects.toThrow('CHECK')
    await paymentEnded(1, 'sent', 'tx')
    await expect(paymentEnded(1, 'not_sent', 'tx')).rejects.toThrow('attempt_already_ended')
    await expect(db.run('DELETE FROM attempt')).rejects.toThrow('attempt_is_kept')
  })

  it('holds one live swap to a hash', async () => {
    await expect(quote('B', HASH)).rejects.toThrow('UNIQUE')
    await end('A', SwapOutcome.Refused)
    await quote('B', HASH)
  })

  it('gives an output to one swap', async () => {
    await quote('B', 'b'.repeat(64))
    const take = (id: string) => db.run("INSERT INTO leg_output VALUES ('t', 0, ?, 'from', '1000', NULL, NULL)", [id])
    await take('A')
    await expect(take('B')).rejects.toThrow('UNIQUE')
  })
})

describe('the shape of a row', () => {
  it('knows every state and outcome of the domain', async () => {
    for (const state of Object.values(LegState)) {
      await moveTo(state)
    }
    for (const outcome of Object.values(SwapOutcome)) {
      await end('A', outcome)
    }
  })

  it.each([
    ['an amount of nothing', "UPDATE swap_leg SET amount = '0'", 'CHECK'],
    ['an amount that is no whole number', "UPDATE swap_leg SET amount = '1e3'", 'CHECK'],
    ['an outcome without its reason', "UPDATE swap SET outcome = 'lost'", 'CHECK'],
    ['text for a time', "UPDATE swap SET created_at = 'yesterday'", 'cannot store TEXT'],
    ['a third leg', "INSERT INTO swap_leg VALUES ('A', 'mid', 'vhtlc', 'BTC', '1', NULL, 'pending', 1, NULL)", 'CHECK'],
    [
      'a payment that is also a transaction',
      "INSERT INTO attempt (swap_id, side, action, number, started_at, sent_from, raw_tx) VALUES ('A', 'to', 'lock', 1, 5, 'node', '00')",
      'CHECK',
    ],
    ['an unknown asset', "UPDATE swap_leg SET asset = 'X'", 'FOREIGN KEY'],
  ])('refuses %s', async (_what, sql, error) => {
    await expect(db.run(sql)).rejects.toThrow(error)
  })

  it('writes down by itself what a leg and the outcome were before', async () => {
    await end('A', SwapOutcome.Stuck)
    await db.run('UPDATE swap SET outcome = NULL, reason = NULL, outcome_at = NULL')
    await moveTo(LegState.Locking)
    const history = await db.all<{ subject: string; was: string }>(
      'SELECT subject, was FROM swap_history ORDER BY number',
    )
    expect(history).toEqual([
      { subject: 'outcome', was: 'stuck' },
      { subject: 'to', was: 'pending' },
    ])
  })
})

describe('the ledger', () => {
  const book = (key: string, debit: string, credit: string, asset = 'BTC') =>
    db.run("INSERT INTO ledger_entry VALUES (?, 9, 'A', ?, ?, ?, '1000')", [key, debit, credit, asset])

  beforeEach(async () => {
    await db.run(
      "INSERT INTO account VALUES ('assets:arkade', 'BTC', 'asset'), ('clearing:swap', 'BTC', 'clearing'), ('assets:arkade', 'USD', 'asset')",
    )
    await book('deposit', 'assets:arkade', 'clearing:swap')
  })

  it('books a movement once, between two accounts of its asset', async () => {
    await expect(book('deposit', 'assets:arkade', 'clearing:swap')).rejects.toThrow('UNIQUE')
    await expect(book('other', 'assets:arkade', 'clearing:swap', 'USD')).rejects.toThrow('FOREIGN KEY')
    await expect(book('other', 'assets:arkade', 'assets:arkade')).rejects.toThrow('CHECK')
  })

  it('is never edited', async () => {
    await expect(db.run("UPDATE ledger_entry SET amount = '1'")).rejects.toThrow('ledger_is_append_only')
    await expect(db.run('DELETE FROM ledger_entry')).rejects.toThrow('ledger_is_append_only')
  })
})

describe('reading', () => {
  it.each([
    'SELECT id FROM swap WHERE wake_at <= ? ORDER BY wake_at LIMIT 50',
    'SELECT id FROM swap WHERE payment_hash = ?',
    'SELECT id FROM swap WHERE rfq_id = ?',
    "SELECT id FROM swap WHERE outcome = 'stuck' AND outcome_at >= ? ORDER BY outcome_at",
    'SELECT id FROM swap WHERE created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 50',
    'SELECT * FROM swap_leg WHERE swap_id = ?',
    'SELECT * FROM attempt WHERE swap_id = ?',
    'SELECT * FROM leg_output WHERE swap_id = ?',
    'SELECT swap_id FROM leg_vhtlc WHERE pk_script = ?',
    'SELECT swap_id FROM attempt WHERE reference = ?',
    'SELECT * FROM ledger_entry WHERE swap_id = ?',
    'SELECT amount FROM ledger_entry WHERE debit = ?',
  ])('goes by an index: %s', async (sql) => {
    const plan = await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, [1])
    expect(plan.map(({ detail }) => detail).join()).not.toMatch(/SCAN|TEMP/)
  })

  // After a new migration: pnpm vitest run test/next/infrastructure/db/schema.test.ts -u
  it('is drawn in DATABASE.md as it stands', async () => {
    await expect(await drawSchema(db)).toMatchFileSnapshot('../../../../packages/solver-next/DATABASE.md')
  })
})
