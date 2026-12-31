import type { SwapId } from '../domain/shared/ids.js'
import { Reason, ReasonCode } from '../domain/shared/reason.js'
import type { Timestamp } from '../domain/shared/time.js'
import {
  causeOf,
  DepositSettledByFill,
  RouteRegisteredTwice,
  StaleSwap,
  UnknownRoute,
  FillDeferred,
  UnrecordedFill,
} from '../domain/shared/error.js'
import { FactKind, Observation, ObservedState, Sent, Side } from '../domain/swap/leg.js'
import { StepKind } from '../domain/swap/next_step.js'
import type { Swap } from '../domain/swap/swap.js'
import { SwapOutcome } from '../domain/swap/swap_state.js'
import { DepositReturnKind, FillKind, SettlementKind, Transfer, TransferKind, type FromLeg } from '../ports/leg.js'
import type { SwapRepository } from '../ports/swap_repository.js'
import type { Decision } from '../domain/swap/route.js'
import type { ActingRoute } from './route_legs.js'
import { assertUnreachable } from '../domain/shared/unreachable.js'

/** What one `advance` left: the swap as saved, the step it took, and whether another pass may have more to do. */
export interface Pass extends Decision {
  readonly hasMoved: boolean
}

export class SwapService {
  constructor(
    private readonly routes: readonly ActingRoute[],
    private readonly swaps: SwapRepository,
  ) {
    const ids = routes.map(({ route }) => route.id)
    const twice = ids.find((id, at) => ids.indexOf(id) !== at)
    if (twice !== undefined) {
      throw new RouteRegisteredTwice(twice)
    }
  }

  async decide(swap: Swap, now: Timestamp): Promise<Decision> {
    return this.routeOf(swap).decide(swap, now)
  }

  /** Throws `UnknownRoute`. */
  private routeOf(swap: Swap): ActingRoute {
    const found = this.routes.find(({ route }) => route.serves(swap))
    if (found === undefined) {
      throw new UnknownRoute(swap.id, `${swap.from.rail}/${swap.from.contract} -> ${swap.to.rail}/${swap.to.contract}`)
    }
    return found
  }

  /**
   * One pass that acts: saves what the legs show, carries out the one step that follows and saves how it went.
   * What is about to be sent is saved before it is sent. A throw keeps what was saved so far: advance again.
   */
  async advance(id: SwapId, now: Timestamp): Promise<Pass> {
    const loaded = await this.swaps.load(id)
    const route = this.routeOf(loaded)
    const decision = await route.decide(loaded, now)
    const moved = (swap: Swap): Pass => ({ ...decision, swap, hasMoved: swap.hasMovedSince(loaded) })

    // A swap refused on an earlier pass: this one is the sweep that hands its deposit back.
    if (loaded.hasDepositToReturn) {
      return moved(await this.returnDeposit(route, loaded, now))
    }

    if (loaded.hasDepositLeftAfterRefund) {
      return moved(await this.releaseDeposit(route, loaded, now))
    }

    const isFillDead = loaded.isFilling && decision.swap.outcome === SwapOutcome.Refused
    if (isFillDead && loaded.outcome === null) {
      return moved(await this.closeDeadFill(route, loaded, decision.swap, now))
    }

    const swap = await this.saveIfChanged(loaded, decision.swap)
    const recorded = { ...decision, swap }
    const { step } = decision
    switch (step.kind) {
      case StepKind.Wait:
        return moved(swap)
      case StepKind.Refuse:
        if (swap.isDepositPending) {
          await route.legs.from.closeDeposit(swap)
        }
        return moved(await this.swaps.save(this.refused(swap, step.reason, now)))
      case StepKind.Halt:
        return moved(await this.swaps.save(swap.halt(step.reason)))
      case StepKind.Fill:
        return moved(await this.fill(route, recorded, now))
      case StepKind.Settle:
        return moved(await this.settle(route, recorded, now))
      case StepKind.Refund:
        return moved(await this.refund(route, swap, now))
      default:
        return assertUnreachable(step)
    }
  }

  /**
   * The deposit goes back before the swap is closed, so a crash in between finds the fill dead again.
   * A swap whose deposit did not go back is left to a person; refused, nothing would tell it from one made whole.
   */
  private async closeDeadFill(route: ActingRoute, loaded: Swap, refused: Swap, now: Timestamp): Promise<Swap> {
    const notReturned = loaded.halt(Reason.depositNotReturned(refused.outcomeReason))
    if (!(await route.gates.takeDeposit(refused)) || (await route.legs.to.hasUnrecordedFill(refused))) {
      return this.swaps.save(notReturned)
    }
    let transfer: Transfer
    try {
      transfer = await this.handBack(route.legs.from, refused)
    } catch {
      // Whatever stopped the hand-back, the fill is dead and the deposit is still held: both go to a person.
      return this.swaps.save(notReturned)
    }
    switch (transfer.kind) {
      case TransferKind.Final:
      case TransferKind.Partial:
        return this.saveRefund(refused, Side.From, transfer, now)
      case TransferKind.NothingLeft:
      case TransferKind.NotSent:
      case TransferKind.Blocked:
      case TransferKind.BlockedAfterPartial:
        return this.swaps.save(notReturned)
      default:
        return assertUnreachable(transfer)
    }
  }

  private async handBack({ depositReturn }: FromLeg, swap: Swap): Promise<Transfer> {
    switch (depositReturn.kind) {
      case DepositReturnKind.ByUs:
        return depositReturn.refund(swap)
      case DepositReturnKind.ByExpiry:
      case DepositReturnKind.ByClient:
        return Transfer.notSent('the deposit is not ours to hand back')
      default:
        return assertUnreachable(depositReturn)
    }
  }

  /** Saves a transfer on `side` as a refund. Nothing is saved where nothing was sent. */
  private async saveRefund(swap: Swap, side: Side, transfer: Transfer, now: Timestamp): Promise<Swap> {
    switch (transfer.kind) {
      case TransferKind.Final:
        return this.saveSent(swap, (it) => it.record(side, Observation.refunded(transfer.reference), now))
      case TransferKind.NothingLeft:
        return this.saveIfChanged(swap, swap.record(side, Observation.refunded(), now))
      case TransferKind.Partial:
        return this.saveSent(swap, (it) => it.recordFact(side, FactKind.Refund, transfer.reference))
      case TransferKind.NotSent:
        return swap
      case TransferKind.Blocked:
        return this.swaps.save(swap.halt(transfer.reason))
      case TransferKind.BlockedAfterPartial: {
        const sent = await this.saveSent(swap, (it) => it.recordFact(side, FactKind.Refund, transfer.reference))
        return this.swaps.save(sent.halt(transfer.reason))
      }
      default:
        return assertUnreachable(transfer)
    }
  }

  // A refusal while the fill is started comes only where the rail is certain that it never left.
  private refused(swap: Swap, reason: Reason, now: Timestamp): Swap {
    return swap.isFilling ? swap.abortFill(now).refuse(reason) : swap.refuse(reason)
  }

  private async fill(route: ActingRoute, { swap, observed }: Decision, now: Timestamp): Promise<Swap> {
    const isResend = swap.isFilling
    const started = await this.swaps.save(isResend ? swap.resendFill(now) : swap.startFill(now))
    const fill = await route.legs.to.fill(started, now)
    switch (fill.kind) {
      case FillKind.Sent:
        return this.saveSent(started, (it) => it.recordFact(Side.To, FactKind.Funding, fill.reference))
      case FillKind.Final: {
        const taken = Observation.claimed({ reference: fill.reference })
        return this.saveSent(started, (it) =>
          it
            .recordFact(Side.To, FactKind.Funding, fill.reference)
            .record(Side.To, taken, now)
            .record(Side.From, taken, now),
        )
      }
      case FillKind.Prepared:
        return started
      case FillKind.Blocked:
        return this.swaps.save(started.halt(fill.reason))
      case FillKind.Deferred:
        // Only a first send is taken back: a send before this one may be out.
        if (!isResend && started.canAbortFill) {
          await this.swaps.save(started.abortFill(now))
        }
        // TODO(shadow): thrown because today's code throws here, and the comparison holds the two alike.
        throw new FillDeferred(fill.cause)
      case FillKind.NotSent: {
        // A resend that sent nothing says nothing of the send before it, unless the rail was certain of that too.
        const isNothingOut =
          !isResend || (observed.to.state === ObservedState.Pending && observed.to.sent === Sent.Never)
        if (!isNothingOut || !started.canAbortFill) {
          return started
        }
        const refused = await this.swaps.save(this.refused(started, Reason.of(ReasonCode.FillNotSent), now))
        return this.returnDeposit(route, refused, now)
      }
      default:
        return assertUnreachable(fill)
    }
  }

  private async settle(route: ActingRoute, { swap, observed }: Decision, now: Timestamp): Promise<Swap> {
    const { settlement } = route.legs.from
    if (settlement.kind === SettlementKind.ByFill) {
      throw new DepositSettledByFill(swap.id)
    }
    const started = swap.isSettling ? swap : await this.swaps.save(swap.startSettle(now))
    let transfer: Transfer
    try {
      transfer = await settlement.settle(started)
    } catch (error) {
      if (observed.from.state !== ObservedState.Refundable) {
        throw error
      }
      return this.swaps.save(started.halt(Reason.settleFailedRefundOpen(Reason.unexpectedError(causeOf(error)))))
    }
    switch (transfer.kind) {
      case TransferKind.Final:
        return this.saveSent(started, (it) =>
          it.record(Side.From, Observation.claimed({ reference: transfer.reference }), now),
        )
      case TransferKind.NothingLeft:
        return this.swaps.save(started.record(Side.From, Observation.claimed(), now))
      case TransferKind.Partial:
        return this.saveSent(started, (it) => it.recordFact(Side.From, FactKind.Claim, transfer.reference))
      case TransferKind.NotSent:
        return started
      case TransferKind.Blocked:
        return this.swaps.save(started.halt(transfer.reason))
      case TransferKind.BlockedAfterPartial: {
        const sent = await this.saveSent(started, (it) => it.recordFact(Side.From, FactKind.Claim, transfer.reference))
        return this.swaps.save(sent.halt(transfer.reason))
      }
      default:
        return assertUnreachable(transfer)
    }
  }

  private async refund(route: ActingRoute, swap: Swap, now: Timestamp): Promise<Swap> {
    const started = swap.isRefunding ? swap : await this.swaps.save(swap.startRefund(now))
    const transfer = await route.legs.to.refund(started, now)
    return this.saveRefund(started, Side.To, transfer, now)
  }

  /** The deposit backs one swap alone: it is handed back only by the swap that holds it. */
  private async returnDeposit(route: ActingRoute, swap: Swap, now: Timestamp): Promise<Swap> {
    if (!swap.hasDepositToReturn || !(await route.gates.takeDeposit(swap))) {
      return swap
    }
    if (await route.legs.to.hasUnrecordedFill(swap)) {
      throw new UnrecordedFill(swap.id)
    }
    const transfer = await this.handBack(route.legs.from, swap)
    return this.saveRefund(swap, Side.From, transfer, now)
  }

  /**
   * The deposit of a swap whose payout came back to us goes back too, once the payout leg reads that refund as
   * final. A payout that reads claimed instead keeps the deposit and leaves the swap to a person.
   */
  private async releaseDeposit(route: ActingRoute, swap: Swap, now: Timestamp): Promise<Swap> {
    if (route.legs.from.depositReturn.kind !== DepositReturnKind.ByUs) {
      return swap
    }
    const payout = await route.legs.to.observe(swap, now)
    if (payout.state === ObservedState.Claimed) {
      if (payout.preimage === undefined) {
        throw new UnrecordedFill(swap.id)
      }
      return this.saveIfChanged(swap, swap.haltOnClaimAfterRefund(payout.preimage))
    }
    if (payout.state !== ObservedState.Refunded || !(await route.gates.takeDeposit(swap))) {
      return swap
    }
    const transfer = await this.handBack(route.legs.from, swap)
    return this.saveRefund(swap, Side.From, transfer, now)
  }

  /**
   * Saves what a send came to. Another pass may have saved the swap while this one was sending: what was sent then
   * goes on record over what that pass wrote, and the lost race is thrown all the same.
   */
  private async saveSent(swap: Swap, withResult: (swap: Swap) => Swap): Promise<Swap> {
    try {
      return await this.swaps.save(withResult(swap).liftHaltOnceSettled())
    } catch (error) {
      if (error instanceof StaleSwap) {
        await this.saveSent(await this.swaps.load(swap.id), withResult)
      }
      throw error
    }
  }

  private saveIfChanged(before: Swap, after: Swap): Promise<Swap> {
    return after === before ? Promise.resolve(before) : this.swaps.save(after)
  }
}
