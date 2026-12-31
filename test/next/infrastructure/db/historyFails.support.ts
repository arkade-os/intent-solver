import type { SqlDriver } from '@arkade-os/solver-corridors/db/driver.js'

export const HISTORY_FAILED = 'history table is not writable'

/** The driver, except that no row of a `_event` table can be written. */
export const withFailingHistory = (driver: SqlDriver): SqlDriver => ({
  ...driver,
  run: (sql, params) =>
    /INSERT INTO \w+_event/.test(sql) ? Promise.reject(new Error(HISTORY_FAILED)) : driver.run(sql, params),
})
