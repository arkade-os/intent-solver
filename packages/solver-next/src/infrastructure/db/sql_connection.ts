/** The two calls of the SQL driver a repository over the legacy tables needs. */
export interface SqlConnection {
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>
}
