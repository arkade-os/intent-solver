import type { SwapId } from '../domain/shared/ids.js'
import type { Timestamp } from '../domain/shared/time.js'
import { FillBlocked, FillPrepared, NothingSent, RuleViolated, SettleBlocked } from '../domain/shared/error.js'
import { FactKind, LegState, Observation, ObservedState, Reference, Side } from '../domain/swap/leg.js'
import { FillRefusal, HaltReason, StepKind } from '../domain/swap/next_step.js'
import type { Swap } from '../domain/swap/swap.js'
import { SwapOutcome } from '../domain/swap/swap_state.js'
import type { Transfer } from '../ports/leg.js'
import type { SwapRepository } from '../ports/swap_repository.js'
import type { Decision } from './route.js'
import { RouteRegistry, type ActingRoute } from './route_registry.js'

/** What one `advance` left: the swap as saved, the step it took, and whether another pass may have more to do. */
export interface Pass extends Decision {
  readonly hasMoved: boolean
}

const causeOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export class SwapService {
  private readonly routes: RouteRegistry

  constructor(
    routes: readonly ActingRoute[],
    private readonly swaps: SwapRepository,
  ) {
    this.routes = RouteRegistry.of(routes)
  }

  async decide(swap: Swap, now: Timestamp): Promise<Decision> {
    return this.routes.for(swap).decide(swap, now)
  }

  /**
   * One pass that acts: saves what the legs show, carries out the one step that follows and saves how it went.
   * What is about to be sent is saved before it is sent. A throw keeps what was saved so far: advance again.
   */
  async advance(id: SwapId, now: Timestamp): Promise<Pass> {
    const loaded = await this.swaps.load(id)
    const route = this.routes.for(loaded)
    const decision = await route.decide(loaded, now)
    const swap = await this.carryOut(route, loaded, decision, now)
    return { ...decision, swap, hasMoved: swap.hasMovedSince(loaded) }
  }

  private async carryOut(route: ActingRoute, loaded: Swap, decision: Decision, now: Timestamp): Promise<Swap> {
    // A swap refused on an earlier pass: this one is the sweep that hands its deposit back.
    if (loaded.hasDepositToReturn) {
      return this.returnDeposit(route, loaded, now)
    }
    const isFillDead = loaded.to.state === LegState.Locking && decision.swap.outcome === SwapOutcome.Refused
    if (isFillDead && loaded.outcome === null) {
      return this.closeDeadFill(route, loaded, decision.swap, now)
    }
    const recorded = await this.saveIfChanged(loaded, decision.swap)
    return this.act(route, { ...decision, swap: recorded }, now)
  }

  /**
   * As today: the deposit goes back before the swap is closed, so a crash in between finds the fill dead again.
   * A swap whose deposit did not go back is left to a person; refused, nothing would tell it from one made whole.
   */
  private async closeDeadFill(route: ActingRoute, loaded: Swap, refused: Swap, now: Timestamp): Promise<Swap> {
    const notReturned = loaded.halt(`${refused.outcomeReason}; ${HaltReason.DepositNotReturned}`)
    if (!(await route.gates.takeDeposit(refused)) || (await route.legs.to.hasUnrecordedFill(refused))) {
      return this.swaps.save(notReturned)
    }
    let transfer: Transfer
    try {
      transfer = await route.legs.from.refund(refused)
    } catch {
      // Whatever stopped the hand-back, the fill is dead and the deposit is still held: both go to a person.
      return this.swaps.save(notReturned)
    }
    if (transfer.reference === null) {
      return this.swaps.save(notReturned)
    }
    return this.swaps.save(this.withReturned(refused, transfer, now))
  }

  private withReturned(swap: Swap, transfer: Transfer, now: Timestamp): Swap {
    if (transfer.isFinal) {
      return swap.record(Side.From, Observation.refunded(transfer.reference ?? undefined), now)
    }
    return swap.recordFact(Side.From, FactKind.Refund, transfer.reference)
  }

  private act(route: ActingRoute, decision: Decision, now: Timestamp): Promise<Swap> {
    const { swap, step } = decision
    switch (step.kind) {
      case StepKind.Wait:
        return Promise.resolve(swap)
      case StepKind.Refuse:
        return this.swaps.save(this.refused(swap, step.reason, now))
      case StepKind.Halt:
        return this.swaps.save(swap.halt(step.reason))
      case StepKind.Fill:
        return this.fill(route, decision, now)
      case StepKind.Settle:
        return this.settle(route, decision, now)
      case StepKind.Refund:
        return this.refund(route, swap, now)
    }
  }

  // A refusal while the fill is started comes only where the rail is certain that it never left.
  private refused(swap: Swap, reason: string, now: Timestamp): Swap {
    return swap.to.state === LegState.Locking ? swap.abortFill(now).refuse(reason) : swap.refuse(reason)
  }

  private async fill(route: ActingRoute, { swap, observed }: Decision, now: Timestamp): Promise<Swap> {
    const isResend = swap.to.state === LegState.Locking
    const started = isResend ? swap : await this.swaps.save(swap.startFill(now))
    let reference: Reference
    try {
      reference = await route.legs.to.fill(started, now)
    } catch (error) {
      if (error instanceof FillPrepared) {
        return started
      }
      if (error instanceof FillBlocked) {
        return this.swaps.save(started.halt(error.message))
      }
      if (!(error instanceof NothingSent)) {
        throw error
      }

      // A resend that sent nothing says nothing of the send before it, unless the rail was certain of that too.
      const isNothingOut = !isResend || (observed.to.state === ObservedState.Pending && observed.to.wasNotSent)
      if (!isNothingOut || !started.canAbortFill) {
        return started
      }
      const refused = await this.swaps.save(this.refused(started, FillRefusal.NotSent, now))
      return this.returnDeposit(route, refused, now)
    }
    return this.swaps.save(started.recordFact(Side.To, FactKind.Funding, reference))
  }

  private async settle(route: ActingRoute, { swap, observed }: Decision, now: Timestamp): Promise<Swap> {
    const started = swap.from.state === LegState.Claiming ? swap : await this.swaps.save(swap.startSettle(now))
    let transfer: Transfer
    try {
      transfer = await route.legs.from.settle(started)
    } catch (error) {
      if (error instanceof SettleBlocked) {
        const { claim } = error
        const kept = claim === null ? started : started.recordFact(Side.From, FactKind.Claim, Reference.of(claim))
        return this.swaps.save(kept.halt(error.message))
      }
      if (observed.from.state !== ObservedState.Refundable) {
        throw error
      }
      return this.swaps.save(started.halt(`${HaltReason.SettleFailedRefundOpen}: ${causeOf(error)}`))
    }
    if (transfer.isFinal) {
      const { reference } = transfer
      const claimed = reference === null ? Observation.claimed() : Observation.claimed({ reference })
      return this.swaps.save(started.record(Side.From, claimed, now))
    }
    return this.swaps.save(started.recordFact(Side.From, FactKind.Claim, transfer.reference))
  }

  private async refund(route: ActingRoute, swap: Swap, now: Timestamp): Promise<Swap> {
    const started = swap.to.state === LegState.Refunding ? swap : await this.swaps.save(swap.startRefund(now))
    const reference = await route.legs.to.refund(started, now)
    return reference === null ? started : this.swaps.save(started.recordFact(Side.To, FactKind.Refund, reference))
  }

  /** The deposit backs one swap alone: it is handed back only by the swap that holds it. */
  private async returnDeposit(route: ActingRoute, swap: Swap, now: Timestamp): Promise<Swap> {
    if (!swap.hasDepositToReturn || !(await route.gates.takeDeposit(swap))) {
      return swap
    }
    if (await route.legs.to.hasUnrecordedFill(swap)) {
      throw new RuleViolated(
        `swap ${swap.id}: deposit not handed back: the rail shows a fill the swap has no record of`,
      )
    }
    let transfer: Transfer
    try {
      transfer = await route.legs.from.refund(swap)
    } catch (error) {
      if (error instanceof NothingSent) {
        // Not open yet, or not readable: a later pass hands it back.
        return swap
      }
      throw error
    }
    return this.saveIfChanged(swap, this.withReturned(swap, transfer, now))
  }

  private saveIfChanged(before: Swap, after: Swap): Promise<Swap> {
    return after === before ? Promise.resolve(before) : this.swaps.save(after)
  }
}
