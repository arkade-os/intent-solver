/**
 * The SQL drivers this runtime ships. The PORT type lives in core
 * (`core/driver.ts`) — a corridor's store must compile against nothing but
 * that interface, and this file's implementation is the runtime-specific
 * half: file pragmas on Node.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import Database from 'better-sqlite3'
import { ensureDatabaseDir } from '@arkade-os/solver-core/util/sqlite.js'
import { UniqueConstraintError, type SqlDriver } from '@arkade-os/solver-core/core/driver.js'

export type { SqlDriver } from '@arkade-os/solver-core/core/driver.js'

// Two codes, one condition: SQLite words a primary-key violation as UNIQUE too.
const SQLITE_UNIQUE_CODES = new Set(['SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY'])

/** Node driver: better-sqlite3 over a file path (or ':memory:' in tests). */
export const betterSqliteDriver = (path: string): SqlDriver => {
  ensureDatabaseDir(path)
  const db = new Database(path)
  // The durability pragmas are a Node-file concern, so they live in this
  // driver and not in the store.
  db.pragma('journal_mode = WAL')
  // WAL's default (NORMAL) can lose the most recent commit on power loss, and
  // the most recent commit is precisely the one recording that we are about to
  // spend money. Durability is worth more here than write throughput.
  db.pragma('synchronous = FULL')
  // A transaction stays open across awaits on this one connection. A statement from anywhere else would run
  // inside it and be rolled back with it, so it waits until the transaction ends.
  // Inside a transaction `foreign()` is false, and that does not make a second one safe: transactions do not
  // nest, and `BEGIN` inside one throws.
  const transactionOf = new AsyncLocalStorage<object>()
  let open: { readonly ended: Promise<void> } | null = null
  const foreign = (): boolean => open !== null && transactionOf.getStore() !== open
  // Callers loop on this. A waiter resumes a step after the transaction ends, and by then another waiter may
  // have opened the next one.
  const untilFree = async (): Promise<void> => {
    if (open !== null) await open.ended
  }
  return {
    exec: async (sql) => {
      while (foreign()) await untilFree()
      db.exec(sql)
    },
    run: async (sql, params = []) => {
      while (foreign()) await untilFree()
      try {
        return { changes: db.prepare(sql).run(...(params as never[])).changes }
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (typeof code === 'string' && SQLITE_UNIQUE_CODES.has(code)) {
          throw new UniqueConstraintError((error as Error).message, { cause: error })
        }
        throw error
      }
    },
    get: async <T>(sql: string, params: unknown[] = []) => {
      while (foreign()) await untilFree()
      return db.prepare(sql).get(...(params as never[])) as T | undefined
    },
    all: async <T>(sql: string, params: unknown[] = []) => {
      while (foreign()) await untilFree()
      return db.prepare(sql).all(...(params as never[])) as T[]
    },
    // `fn` must issue its statements on this driver itself. If it awaits work that was started outside it and
    // that work then needs the database, that work waits for this transaction and the transaction waits for it.
    transaction: async <T>(fn: () => Promise<T>): Promise<T> => {
      while (foreign()) await untilFree()
      // Manual BEGIN/COMMIT rather than db.transaction(), which wraps a SYNC
      // function — our driver surface is async. A failure rolls back and rethrows.
      db.exec('BEGIN IMMEDIATE')
      let end = (): void => {}
      const mine = { ended: new Promise<void>((resolve) => (end = resolve)) }
      open = mine
      try {
        const result = await transactionOf.run(mine, fn)
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        open = null
        // An enabled store is copied into every promise the process creates on Node 22, for as long as it stays
        // enabled, and `run` enables it again.
        transactionOf.disable()
        end()
      }
    },
    close: async () => {
      // Guarded, not merely tolerated. Under the consolidated layout every
      // store shares this handle and each one closes it, so this runs up to
      // five times per shutdown. better-sqlite3 11 happens to make the repeats
      // a no-op, but that is a property of the installed version rather than a
      // documented guarantee, and `Services.close()` would log four spurious
      // failures the day it changed. `open` is the library's own flag.
      if (db.open) db.close()
    },
  }
}
