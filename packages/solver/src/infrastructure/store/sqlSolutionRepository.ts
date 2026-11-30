import { UniqueConstraintError, type SqlDriver } from '@arkade-os/solver-core/core/driver.js'
import { Solution, type SolutionId } from '../../domain/solution/solution.js'
import { Taken, type SolutionRepository, type StoredSolution } from '../../ports/solutionRepository.js'
import { fromJson, toJson } from '../json.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS solver_solution (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  request TEXT NOT NULL,
  body TEXT NOT NULL,
  live INTEGER NOT NULL,
  held INTEGER NOT NULL,
  position TEXT NOT NULL,
  halt_reason TEXT
);
CREATE INDEX IF NOT EXISTS solver_solution_live ON solver_solution (live) WHERE live = 1;
CREATE TABLE IF NOT EXISTS solver_claim (
  key TEXT PRIMARY KEY,
  solution_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS solver_claim_solution ON solver_claim (solution_id);
`

const claimsOf = (solution: Solution): string[] => {
  const keys = solution.intents.map((intent) => `intent:${intent}`)
  const { link } = solution
  if (link.kind !== 'hashlock') return keys
  const rails = new Set(Solution.incoming(solution).map((leg) => leg.value.rail))
  return [...keys, ...[...rails].map((rail) => `hash:${rail}:${link.hash}`)]
}

// Derived at every write, for the scheduler, the console and the claims.
const columns = (solution: Solution) => ({
  body: toJson(solution),
  live: Solution.isDone(solution) ? 0 : 1,
  held: Solution.isReusable(solution) ? 0 : 1,
  position: Solution.position(solution),
  haltReason: solution.haltReason,
})

export class SqlSolutionRepository implements SolutionRepository {
  private constructor(private readonly db: SqlDriver) {}

  static async open(db: SqlDriver): Promise<SqlSolutionRepository> {
    await db.exec(SCHEMA)
    return new SqlSolutionRepository(db)
  }

  async add(solution: Solution, request: string): Promise<void> {
    const row = columns(solution)
    await this.db.transaction(async () => {
      const existing = await this.db.get<{ held: number }>('SELECT held FROM solver_solution WHERE id = ?', [
        solution.id,
      ])
      if (existing?.held === 1) throw new Taken(`solution ${solution.id} is taken`)
      try {
        for (const key of claimsOf(solution)) {
          await this.db.run('INSERT INTO solver_claim (key, solution_id) VALUES (?, ?)', [key, solution.id])
        }
      } catch (error) {
        if (error instanceof UniqueConstraintError) throw new Taken(`solution ${solution.id} is taken`)
        throw error
      }
      // A replaced row keeps counting, so a pass still holding the old one cannot save over the new.
      await this.db.run(
        `INSERT INTO solver_solution (id, version, request, body, live, held, position, halt_reason)
         VALUES (?, 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET version = version + 1, request = excluded.request, body = excluded.body,
           live = excluded.live, held = excluded.held, position = excluded.position, halt_reason = excluded.halt_reason`,
        [solution.id, request, row.body, row.live, row.held, row.position, row.haltReason],
      )
    })
  }

  async load(id: SolutionId): Promise<StoredSolution | null> {
    const row = await this.db.get<{ body: string; version: number; request: string }>(
      'SELECT body, version, request FROM solver_solution WHERE id = ?',
      [id],
    )
    if (row === undefined) return null
    return { solution: Solution.restore(fromJson<Solution>(row.body)), version: row.version, request: row.request }
  }

  async save(solution: Solution, version: number): Promise<number> {
    const row = columns(solution)
    return this.db.transaction(async () => {
      const { changes } = await this.db.run(
        `UPDATE solver_solution SET version = version + 1, body = ?, live = ?, held = ?, position = ?, halt_reason = ?
         WHERE id = ? AND version = ?`,
        [row.body, row.live, row.held, row.position, row.haltReason, solution.id, version],
      )
      if (changes === 0) throw new Error(`solution ${solution.id} changed since loaded`)
      if (row.held === 0) await this.db.run('DELETE FROM solver_claim WHERE solution_id = ?', [solution.id])
      return version + 1
    })
  }

  async live(): Promise<readonly SolutionId[]> {
    const rows = await this.db.all<{ id: string }>('SELECT id FROM solver_solution WHERE live = 1')
    return rows.map((row) => row.id)
  }
}
