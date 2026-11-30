import type { Intent, Time } from '../domain/intent.js'
import { DomainError } from '../domain/error.js'
import type { SolutionId } from '../domain/solution/solution.js'
import type { RailId } from '../domain/value.js'
import type { Rail } from '../ports/rail.js'
import { Taken, type SolutionRepository } from '../ports/solutionRepository.js'
import type { Strategy } from '../ports/strategy.js'
import type { Leg, Observation } from '../domain/solution/leg.js'
import { nextStep, type Step } from '../domain/solution/next.js'
import { Solution, type Plan } from '../domain/solution/solution.js'

/** A strategy that throws loses its own plan, not the others'. */
export const proposals = (
  intent: Intent,
  strategies: readonly Strategy[],
  now: Time,
): { plans: Plan[]; faults: unknown[] } => {
  const plans: Plan[] = []
  const faults: unknown[] = []
  for (const strategy of strategies) {
    try {
      const plan = strategy.propose(intent, now)
      if (plan !== null) plans.push(plan)
    } catch (fault) {
      faults.push(fault)
    }
  }
  return { plans, faults }
}

/** An atomic plan's transaction is its legs' contract, so nothing is written for it. */
export const written = async (plan: Plan, rails: ReadonlyMap<RailId, Rail>): Promise<Plan> => {
  if (plan.link.kind === 'atomic') return plan
  const legs = await Promise.all(
    plan.legs.map(async (leg) => ({ ...leg, contract: await railOf(rails, leg.value.rail).contract(leg, plan.link) })),
  )
  // Each leg keeps its kind; TypeScript cannot follow that through the union of plans.
  return { ...plan, legs } as Plan
}

/** The only reasons a client hears. What went wrong inside goes to `report`. */
export type Refused = 'unsupported_pair' | 'unsupported_payload' | 'pricing_unavailable' | 'quote_conflict'

const WAIT: Step = { do: 'wait' }

const refusalFor = (faults: readonly unknown[]): Refused => {
  if (faults.some((fault) => fault instanceof DomainError && fault.code === 'invalid')) return 'unsupported_payload'
  return faults.length > 0 ? 'pricing_unavailable' : 'unsupported_pair'
}

// Sorted keys, bigints as decimal strings: one intent, one string.
const canonical = (intent: Intent): string =>
  JSON.stringify(intent, (_, item: unknown) => {
    if (typeof item === 'bigint') return item.toString()
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
  })

export class Solver {
  constructor(
    private readonly strategies: readonly Strategy[],
    private readonly rails: ReadonlyMap<RailId, Rail>,
    private readonly solutions: SolutionRepository,
    private readonly now: () => Time,
    private readonly report: (fault: unknown) => void,
  ) {}

  /** The client accepts by funding it: there is no accept message. */
  async quote(intent: Intent): Promise<Solution | { refused: Refused }> {
    const id = intent.id
    const request = canonical(intent)
    const known = await this.known(id, request)
    if (known !== null) return known

    const now = this.now()
    const { plans, faults } = proposals(intent, this.strategies, now)
    faults.forEach(this.report)
    // The first strategy that proposes wins.
    const plan = plans[0]
    if (plan === undefined) return { refused: refusalFor(faults) }
    let solution: Solution
    try {
      solution = Solution.commit(await written(plan, this.rails), now)
    } catch (fault) {
      this.report(fault)
      return { refused: refusalFor([fault]) }
    }
    try {
      await this.solutions.add(solution, request)
      return solution
    } catch (fault) {
      if (!(fault instanceof Taken)) throw fault
      return (await this.known(id, request)) ?? { refused: 'quote_conflict' }
    }
  }

  /** One pass: look, decide, save, act. A scheduler outside calls it until the solution is done. */
  async advance(id: SolutionId): Promise<Step> {
    const loaded = await this.load(id)
    // One instant per pass: every rule of one decision reads the same clock.
    const now = this.now()
    const observations = await Promise.all(loaded.solution.legs.map((leg) => this.look(leg, loaded.solution)))
    let solution = loaded.solution.legs.reduce(
      (looked, leg, i) => Solution.record(looked, leg.id, observations[i] ?? { state: 'unknown' }, now),
      loaded.solution,
    )
    let step = nextStep(solution, now)
    // A rail we cannot see stops opens only: what is ours on the other rails is still taken.
    if (step.do === 'open' && observations.includes(undefined)) step = WAIT
    solution = await this.decided(solution, step, now)
    // The act and its contract are on record before it is sent, and only one pass gets to record them.
    let { version } = loaded
    if (solution !== loaded.solution) version = await this.solutions.save(solution, version)
    if ('leg' in step) {
      const leg = Solution.leg(solution, step.leg)
      // A throw here leaves the act on record as begun. The next pass looks before it does anything.
      const railRef = await this.rail(leg)[step.do](leg, solution)
      const after =
        railRef === null
          ? Solution.abort(solution, leg.id, now)
          : Solution.record(solution, leg.id, { state: 'unknown', railRef }, now)
      if (after !== solution) await this.solutions.save(after, version)
    }
    return step
  }

  /** A person's change. Loses to a pass that saved first, like any other. */
  async change(id: SolutionId, change: (solution: Solution) => Solution): Promise<Solution> {
    const { solution, version } = await this.load(id)
    const changed = change(solution)
    if (changed !== solution) await this.solutions.save(changed, version)
    return changed
  }

  // RFQ § 4.5: the same request re-emits a live quote; a negotiation that ended with nothing locked is quoted fresh.
  private async known(id: SolutionId, request: string): Promise<Solution | { refused: Refused } | null> {
    let held = await this.solutions.load(id)
    if (held === null) return null
    // Past its time unfunded: a pass ends it, looking at the rails first, so a deposit that landed is not missed.
    if (Solution.position(held.solution) === 'waiting' && this.now() >= held.solution.validUntil) {
      await this.advance(id)
      held = (await this.solutions.load(id))!
    }
    const { solution } = held
    if (Solution.isReusable(solution)) return null
    const same = held.request === request && Solution.position(solution) === 'waiting'
    return same ? solution : { refused: 'quote_conflict' }
  }

  private async load(id: SolutionId) {
    const loaded = await this.solutions.load(id)
    if (loaded === null) throw new DomainError('invalid', `no solution ${id}`)
    return loaded
  }

  private look(leg: Leg, solution: Solution): Promise<Observation | undefined> {
    return this.rail(leg)
      .observe(leg, solution)
      .catch((fault) => void this.report(fault))
  }

  private async decided(solution: Solution, step: Step, now: Time): Promise<Solution> {
    switch (step.do) {
      case 'wait':
        return solution
      case 'close':
        return Solution.close(solution, step.reason)
      case 'halt':
        return Solution.halt(solution, step.reason)
      default: {
        const begun = Solution.begin(solution, step.leg, step.do, now)
        const leg = Solution.leg(begun, step.leg)
        if (step.do !== 'open' || leg.contract === null) return begun
        // Written from the deadline in force: an owed leg opened late refunds later than quoted.
        return Solution.bind(begun, leg.id, await this.rail(leg).contract(leg, begun.link))
      }
    }
  }

  private rail(leg: Leg): Rail {
    return railOf(this.rails, leg.value.rail)
  }
}

const railOf = <R>(rails: ReadonlyMap<RailId, R>, id: RailId): R => {
  const rail = rails.get(id)
  if (rail === undefined) throw new DomainError('invalid', `no rail ${id}`)
  return rail
}
