import type { Solver } from '../application/solver.js'
import type { SolutionRepository } from '../ports/solutionRepository.js'

/**
 * Advances every live solution, one pass after another and never two at once: two passes on one solution would only
 * race each other's compare-and-set. A solution that throws is reported and tried again next pass.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null

  constructor(
    private readonly solver: Solver,
    private readonly solutions: SolutionRepository,
    private readonly everyMs: number,
    private readonly report: (id: string, fault: unknown) => void,
  ) {}

  async pass(): Promise<void> {
    for (const id of await this.solutions.live()) {
      await this.solver.advance(id).catch((fault: unknown) => this.report(id, fault))
    }
  }

  start(): void {
    const loop = async () => {
      this.running = this.pass().catch((fault: unknown) => this.report('*', fault))
      await this.running
      this.running = null
      if (this.timer !== null) this.timer = setTimeout(loop, this.everyMs)
    }
    this.timer = setTimeout(loop, 0)
  }

  /** Waits for the pass in flight. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    await this.running
  }
}
