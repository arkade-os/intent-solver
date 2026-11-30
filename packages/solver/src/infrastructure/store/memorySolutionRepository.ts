import { Solution, type SolutionId } from '../../domain/solution/solution.js'
import { Taken, type SolutionRepository, type StoredSolution } from '../../ports/solutionRepository.js'

export const conflicts = (solution: Solution, other: Solution): boolean => {
  if (other.intents.some((intent) => solution.intents.includes(intent))) return true
  const { link } = solution
  if (link.kind !== 'hashlock' || other.link.kind !== 'hashlock' || link.hash !== other.link.hash) return false
  const rails = new Set(Solution.incoming(solution).map((leg) => leg.value.rail))
  return Solution.incoming(other).some((leg) => rails.has(leg.value.rail))
}

/** Copies in and out, and checks on the way out, as a database row would. */
export class MemorySolutionRepository implements SolutionRepository {
  private readonly rows = new Map<SolutionId, { body: Solution; version: number; request: string }>()

  async add(solution: Solution, request: string): Promise<void> {
    const held = [...this.rows.values()].map(({ body }) => body).filter((other) => !Solution.isReusable(other))
    if (held.some((other) => other.id === solution.id || conflicts(solution, other))) {
      throw new Taken(`solution ${solution.id} is taken`)
    }
    // A replaced row keeps counting, so a pass still holding the old one cannot save over the new.
    const version = (this.rows.get(solution.id)?.version ?? -1) + 1
    this.rows.set(solution.id, { body: structuredClone(solution), version, request })
  }

  async load(id: SolutionId): Promise<StoredSolution | null> {
    return this.peek(id)
  }

  peek(id: SolutionId): StoredSolution | null {
    const row = this.rows.get(id)
    if (row === undefined) return null
    return { solution: Solution.restore(structuredClone(row.body)), version: row.version, request: row.request }
  }

  async save(solution: Solution, version: number): Promise<number> {
    const row = this.rows.get(solution.id)
    if (row?.version !== version) throw new Error(`solution ${solution.id} changed since loaded`)
    this.rows.set(solution.id, { ...row, body: structuredClone(solution), version: version + 1 })
    return version + 1
  }

  async live(): Promise<readonly SolutionId[]> {
    return [...this.rows.values()].filter(({ body }) => !Solution.isDone(body)).map(({ body }) => body.id)
  }
}
