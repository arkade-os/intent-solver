import type { Timestamp } from '../../domain/shared/time.js'
import { Observation, ObservedState } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { FromLeg, Transfer } from '../../ports/leg.js'
import type { OwnClaims } from '../../ports/own_claims.js'

/** A client's lockup on Arkade whose claim, sent and never saved, is known again by the preimage it showed. */
export class FromArkadeProven implements FromLeg {
  constructor(
    private readonly lockup: FromLeg,
    private readonly claims: OwnClaims,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const seen = await this.lockup.observe(swap, now)
    // Only of a lockup that is being claimed and reads short, which the leg under it reports as unknown.
    const isShort = seen.state === ObservedState.Unusable || seen.state === ObservedState.Unknown
    const isClaimUnproven = isShort && swap.preimage !== null
    if (isClaimUnproven && (await this.claims.isClaimedByUs(swap.id))) {
      return Observation.claimed()
    }
    return seen
  }

  settle(swap: Swap): Promise<Transfer> {
    return this.lockup.settle(swap)
  }

  refund(swap: Swap): Promise<Transfer> {
    return this.lockup.refund(swap)
  }
}
