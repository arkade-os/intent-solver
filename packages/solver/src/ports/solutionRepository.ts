import type { Solution, SolutionId } from '../domain/solution/solution.js'

export class Taken extends Error {
  override readonly name = 'Taken'
}

export interface StoredSolution {
  readonly solution: Solution
  readonly version: number
  /** The request it was quoted for, so a retry can be told from a conflict. */
  readonly request: string
}

export interface SolutionRepository {
  /**
   * Throws `Taken` when a solution that is not reusable holds the id, serves one of the same intents, or takes value
   * under the same hash on one of the same in rails. A reusable one under the id is replaced, its version carried on.
   */
  add(solution: Solution, request: string): Promise<void>
  load(id: SolutionId): Promise<StoredSolution | null>
  /** Returns the new version. Throws when the solution changed since `version`: whoever loses does not act. */
  save(solution: Solution, version: number): Promise<number>
  live(): Promise<readonly SolutionId[]>
}
