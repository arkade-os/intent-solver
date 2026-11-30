import { proposals, Solver, written } from '@arkade-os/solver/application/solver.js'
import type { Intent } from '@arkade-os/solver/domain/intent.js'
import { DomainError } from '@arkade-os/solver/domain/error.js'
import type { SolutionId } from '@arkade-os/solver/domain/solution/solution.js'
import type { Time } from '@arkade-os/solver/domain/intent.js'
import type { RailId } from '@arkade-os/solver/domain/value.js'
import type { Rail } from '@arkade-os/solver/ports/rail.js'
import { MemorySolutionRepository } from '@arkade-os/solver/infrastructure/store/memorySolutionRepository.js'
import type { Strategy } from '@arkade-os/solver/ports/strategy.js'
import { etherSwap } from '@arkade-os/solver/infrastructure/rails/ethereum.js'
import { vhtlc, type ArkadeSettings } from '@arkade-os/solver/infrastructure/rails/arkade/rail.js'
import type { Contract, Leg, LegTerms, Observation } from '@arkade-os/solver/domain/solution/leg.js'
import { hashOf, type Link } from '@arkade-os/solver/domain/solution/link.js'
import { Solution, type Plan } from '@arkade-os/solver/domain/solution/solution.js'

export const MINUTE = 60
export const HOUR = 60 * MINUTE
export const START = 1_800_000_000

export const SECRET = 'aa'.repeat(32)
export const HASH = hashOf(SECRET)

export const VHTLC: ArkadeSettings = {
  id: 'arkade',
  // arkade-os/executor `templates/htlc`: the artifact compiled from `vhtlc.ark`.
  contract: 'bf90a9b841d57b1bc07ef6a898918c95a12f95ce47573709c0441dcfc5d88ff3',
  delays: { claim: 4_194_312, refund: 4_194_328, refundWithoutReceiver: 4_194_344 },
  maxFee: 0,
  templates: { claim: 'claim', refund: 'refund' },
}

type Write = (terms: LegTerms, link: Link) => Contract

/** Ours for a hold invoice on the link's hash; the payee's invoice for a payout, which must be for the same hash. */
const bolt11: Write = (terms, link) => {
  if (link.kind !== 'hashlock') throw new DomainError('invalid', 'an invoice is bound by a hash')
  if (terms.direction === 'in') return { definition: 'bolt11', arguments: { invoice: `ours:${link.hash}` } }
  const invoice = terms.payee?.invoice
  if (invoice === undefined || !invoice.endsWith(link.hash)) {
    throw new DomainError('invalid', `leg ${terms.id}: no invoice for the hash`)
  }
  return { definition: 'bolt11', arguments: { invoice } }
}

/** A rail that holds what it is told to. The test plays the other side through `lock`, `claim` and `takeBack`. */
export class FakeRail implements Rail {
  readonly id: RailId
  readonly acts: string[] = []
  /** A payment rail: the payee takes an opened leg at once and shows this secret. */
  payeeSecret: string | null = null
  /** `lost`: the open fails and nothing went out. `landed`: it went out and the answer was lost. */
  failOpen: 'lost' | 'landed' | null = null
  /** The rail cannot be seen. */
  blind = false
  readonly held = new Map<string, Observation>()

  constructor(
    id: string,
    private readonly write: Write,
  ) {
    this.id = id
  }

  async contract(terms: LegTerms, link: Link): Promise<Contract> {
    return this.write(terms, link)
  }

  private put(solution: Solution, leg: string, observation: Observation): void {
    this.held.set(`${solution.id}/${leg}`, observation)
  }

  /** The client locks, by default all that the leg asks for. */
  lock(solution: Solution, leg: string, deadline?: Time, units = solution.legs.find((l) => l.id === leg)!.value.units) {
    this.put(solution, leg, { state: 'locked', units, ...(deadline === undefined ? {} : { deadline }) })
  }

  claim(solution: Solution, leg: string, secret: string): void {
    this.put(solution, leg, { state: 'released', secret })
  }

  takeBack(solution: Solution, leg: string): void {
    this.put(solution, leg, { state: 'returned' })
  }

  async observe(leg: Leg, solution: Solution): Promise<Observation> {
    if (this.blind) throw new Error(`${this.id} unseen`)
    return this.held.get(`${solution.id}/${leg.id}`) ?? { state: 'absent' }
  }

  async open(leg: Leg, solution: Solution): Promise<string | null> {
    this.acts.push(`open ${leg.id}`)
    if (this.failOpen === 'lost') throw new Error('rail down')
    const railRef = `tx-${this.acts.length}`
    if (solution.link.kind === 'atomic') {
      for (const each of solution.legs) this.put(solution, each.id, { state: 'released', railRef })
    } else if (this.payeeSecret !== null) {
      this.put(solution, leg.id, { state: 'released', secret: this.payeeSecret, railRef })
    } else {
      this.put(solution, leg.id, { state: 'locked', railRef })
    }
    if (this.failOpen === 'landed') throw new Error('answer lost')
    return railRef
  }

  async collect(leg: Leg, solution: Solution): Promise<string> {
    this.acts.push(`collect ${leg.id}`)
    const { link, secret } = solution
    if (link.kind !== 'hashlock' || secret === null || hashOf(secret) !== link.hash) {
      throw new Error('wrong secret')
    }
    this.put(solution, leg.id, { state: 'released' })
    return `tx-${this.acts.length}`
  }

  async reclaim(leg: Leg, solution: Solution): Promise<string> {
    this.acts.push(`reclaim ${leg.id}`)
    this.put(solution, leg.id, { state: 'returned' })
    return `tx-${this.acts.length}`
  }
}

export const world = (strategies: readonly Strategy[] = []) => {
  let clock = START
  const arkade = new FakeRail('arkade', (terms, link) => vhtlc(VHTLC, terms, link))
  // The same VHTLC artifact on L1, settled by the executor's onchain templates.
  const bitcoin = new FakeRail('bitcoin', (terms, link) => vhtlc({ ...VHTLC, id: 'bitcoin' }, terms, link))
  const ethereum = new FakeRail(
    'ethereum',
    etherSwap({ address: `0x${'e7'.repeat(20)}`, heightAt: (time) => BigInt(Math.floor((time - START) / 12)) }),
  )
  const lightning = new FakeRail('lightning', bolt11)
  const rails = new Map<RailId, Rail>([arkade, bitcoin, ethereum, lightning].map((rail) => [rail.id, rail]))
  const store = new MemorySolutionRepository()
  const faults: unknown[] = []
  const solver = new Solver(
    strategies,
    rails,
    store,
    () => clock,
    (fault) => faults.push(fault),
  )
  return {
    arkade,
    bitcoin,
    ethereum,
    lightning,
    solver,
    faults,
    now: () => clock,
    pass: (seconds: number) => void (clock += seconds),
    propose: (intent: Intent) => proposals(intent, strategies, clock),
    /** Quoted, or the test fails with the refusal. */
    quote: async (intent: Intent): Promise<Solution> => {
      const quoted = await solver.quote(intent)
      if ('refused' in quoted) throw new Error(`refused: ${quoted.refused}`)
      return quoted
    },
    /** A plan no strategy here makes: its contracts written by the rails, committed and stored. */
    commit: async (plan: Plan): Promise<Solution> => {
      const solution = Solution.commit(await written(plan, rails), clock)
      await store.add(solution, plan.id)
      return solution
    },
    advance: (solution: Solution) => solver.advance(solution.id),
    read: (solution: Solution): Solution => store.peek(solution.id)!.solution,
    version: (solution: Solution) => store.peek(solution.id)?.version,
  }
}
