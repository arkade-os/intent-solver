/**
 * The SQL drivers this runtime ships. The PORT type lives in core
 * (`core/driver.ts`) — a corridor's store must compile against nothing but
 * that interface, and this file's implementations are the runtime-specific
 * halves: file pragmas on Node, statement splitting on D1.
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
  // driver and not in the store: D1 manages its own durability.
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

/**
 * The subset of Cloudflare D1's `D1Database` this service touches, declared
 * structurally so `@cloudflare/workers-types` never becomes a dependency: a
 * real `D1Database` binding satisfies this by shape, and the tests satisfy it
 * with a fake over better-sqlite3.
 */
export interface D1BoundStatementLike {
  run(): Promise<{ meta: { changes: number } }>
  first<T = unknown>(): Promise<T | null>
  all<T = unknown>(): Promise<{ results: T[] }>
}

export interface D1Like {
  prepare(sql: string): { bind(...params: unknown[]): D1BoundStatementLike }
  exec(sql: string): Promise<unknown>
}

// Unlike better-sqlite3 above this half IS message matching and cannot honestly be
// anything else: D1 throws a plain Error with no code, and buries the SQLite text in
// `cause` on some versions — hence the walk. Its whole phrase, not the bare word, is
// as narrow as the runtime lets this get.
const d1SaysUnique = (error: unknown): boolean => {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth++) {
    if (/UNIQUE constraint failed/i.test(at.message)) return true
  }
  return false
}

/** Cloudflare Workers driver over a D1 binding. */
export const d1Driver = (db: D1Like): SqlDriver => ({
  // D1's exec() dislikes multi-statement strings with comments, and it treats
  // each newline as its own statement — so a multi-line CREATE TABLE fails
  // outright. Split on ';' and flatten every statement to a single line, then
  // exec them one at a time. (Safe for this schema: no string literal here
  // ever contains ';' or meaningful whitespace.)
  exec: async (sql) => {
    const statements = sql
      .split(';')
      .map((statement) => statement.replace(/\s+/g, ' ').trim())
      .filter((statement) => statement.length > 0)
    for (const statement of statements) await db.exec(statement)
  },
  run: async (sql, params = []) => {
    try {
      const { meta } = await db
        .prepare(sql)
        .bind(...params)
        .run()
      return { changes: meta.changes }
    } catch (error) {
      if (d1SaysUnique(error)) throw new UniqueConstraintError((error as Error).message, { cause: error })
      throw error
    }
  },
  get: async <T>(sql: string, params: unknown[] = []) => {
    // D1 says "no row" with null; the port says undefined, so both drivers
    // read identically to the store.
    const row = await db
      .prepare(sql)
      .bind(...params)
      .first<T>()
    return row ?? undefined
  },
  all: async <T>(sql: string, params: unknown[] = []) => {
    const { results } = await db
      .prepare(sql)
      .bind(...params)
      .all<T>()
    return results
  },
  // D1 has no interactive BEGIN/COMMIT across discrete exec calls, so run the
  // body as-is: a body that fails part-way keeps its earlier writes. Issuing a
  // bare `BEGIN` here would instead throw and brick the isolate.
  transaction: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  // A D1 binding has no close: its lifetime is the isolate's, not ours.
  close: async () => {},
})
