import type { Contract, ContractTerms, Leg, Observation } from '../domain/solution/leg.js'
import type { Link } from '../domain/solution/link.js'
import type { Solution } from '../domain/solution/solution.js'
import type { RailId } from '../domain/value.js'

/** Everything odd about a chain ends here: it answers in `Observation`s, so no rule above knows the rail. */
export interface Rail {
  readonly id: RailId
  /**
   * The contract a leg's value sits in: writing it makes the leg payable and refundable (an invoice minted,
   * a refund registered). Safe to repeat. Throws `DomainError('invalid')` when the parties cannot be bound to the link.
   */
  contract(terms: ContractTerms, link: Link): Promise<Contract>
  /** `unknown` when the rail cannot say for sure. */
  observe(leg: Leg, solution: Solution): Promise<Observation>
  /** Puts our value in. Null only when it is certain nothing left our wallet; a throw is not that. */
  open(leg: Leg, solution: Solution): Promise<string | null>
  /** `collect` and `reclaim` must be safe to repeat. */
  collect(leg: Leg, solution: Solution): Promise<string>
  reclaim(leg: Leg, solution: Solution): Promise<string>
}
