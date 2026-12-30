/**
 * The SQL driver port: one async surface.
 *
 * The port lives in core because a corridor's store is a corridor's own code —
 * a corridor package owns its store and must be able to compile it against
 * nothing but this interface. The driver stays out of this file:
 * `better-sqlite3` is a native binding, and it would make core unshippable as
 * a type-level package.
 *
 * The surface is async even though better-sqlite3 is synchronous, so a store
 * does not change the day a driver that speaks promises is put behind it.
 */
export interface SqlDriver {
  /** Run one or more statements that return no rows (schema, ALTER TABLE). */
  exec(sql: string): Promise<void>
  /**
   * Run one write statement. `changes` is SQLite's changes() count — the compare-and-swap depends on it.
   * Drivers whose runtime spells a refused UNIQUE write differently must normalise to `UniqueConstraintError`.
   */
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>
  /** First row or undefined. Drivers whose runtime says "no row" differently must normalise to undefined. */
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  /**
   * Run `fn` inside a transaction, rolling back if it throws.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>
  close(): Promise<void>
}

/**
 * A write a UNIQUE index or primary key refused. A TYPE, not a wording, because
 * an unrelated failure is free to contain the word and be answered as duplicate.
 */
export class UniqueConstraintError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'UniqueConstraintError'
  }
}
