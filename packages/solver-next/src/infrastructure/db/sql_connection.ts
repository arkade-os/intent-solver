/** The calls of the SQL driver a repository over the legacy tables needs. */
export interface SqlConnection {
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>
  /** Short and of statements only: the one connection is held until it ends, so no rail is called inside. */
  transaction<T>(fn: () => Promise<T>): Promise<T>
}
