/** What the migrator needs from a database. A transaction that throws leaves nothing behind, schema included. */
export interface MigrationDatabase {
  exec(sql: string): Promise<void>
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>
  all<T>(sql: string, params?: unknown[]): Promise<T[]>
  transaction<T>(fn: () => Promise<T>): Promise<T>
}
