import { RuleViolated, SettleBlocked } from '../../domain/shared/error.js'
import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import { Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { LegState, Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { HoldStatus, type HoldInvoiceNode } from '../../ports/lightning.js'
import { Transfer, type FromLeg } from '../../ports/leg.js'

export interface Hold {
  readonly status: HoldStatus
  /** When the held HTLC fails back to its payer. Null when the node gives no usable time: then it must not be filled against. */
  readonly htlcExpiresAt: Timestamp | null
}

const hold = (status: HoldStatus, htlcExpiresAt: Timestamp | null = null): Hold => ({ status, htlcExpiresAt })

const toTimestamp = (seconds: number | null): Timestamp | null => {
  const whole = seconds === null ? null : Math.floor(seconds)
  return whole !== null && Number.isSafeInteger(whole) && whole >= 0 ? Timestamp.ofUnixSeconds(whole) : null
}

/** The `from` leg of a Lightning receive: our node holds the payer's payment until we settle it with the preimage. */
export class FromLightning implements FromLeg {
  constructor(private readonly node: HoldInvoiceNode) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    if (swap.to.state === LegState.Pending) {
      return this.observeBeforeFill(swap)
    }
    // While our payout waits for the client the hold can only end by our own settle.
    if (swap.to.state !== LegState.Claimed) {
      return Observation.unknown()
    }
    // A settle whose answer was lost is read off the node before it is sent again.
    const isSettleStarted = swap.from.state === LegState.Claiming
    if (isSettleStarted && (await this.read(swap)).status === HoldStatus.Settled) {
      return Observation.claimed()
    }
    const expiresAt = swap.from.refundOpensAt
    const hasExpired = expiresAt !== null && now.isAtOrAfter(expiresAt)
    return hasExpired ? Observation.refundable({ refundOpensAt: expiresAt }) : Observation.unknown()
  }

  private async observeBeforeFill(swap: Swap): Promise<Observation> {
    const { status, htlcExpiresAt } = await this.read(swap)
    if (status !== HoldStatus.Armed) {
      return Observation.unknown()
    }
    return Observation.locked({ units: swap.from.amount.units, refundOpensAt: htlcExpiresAt ?? undefined })
  }

  /** Only `armed` may be filled against. */
  async read(swap: Swap): Promise<Hold> {
    const hash = swap.hashlock
    const isFillStarted = swap.to.state !== LegState.Pending
    let seen
    try {
      seen = await this.node.getHoldState(hash)
    } catch (error) {
      // Before the fill this answer decides the fill, so a failed read is the caller's to handle.
      // After it the node may have dropped the invoice, and the swap goes by the expiry saved on the leg.
      if (!isFillStarted) {
        throw error
      }
      return hold(HoldStatus.Unknown)
    }
    switch (seen.status) {
      case HoldStatus.Armed:
        return hold(HoldStatus.Armed, toTimestamp(seen.expiresAt))
      case HoldStatus.Pending:
        // A hold we filled against was armed once. A node that now calls it pending has forgotten it.
        return hold(isFillStarted ? HoldStatus.Unknown : HoldStatus.Pending)
      case HoldStatus.Settled:
      case HoldStatus.Cancelled:
        return hold(seen.status)
      default:
        return hold(HoldStatus.Unknown)
    }
  }

  async settle(swap: Swap): Promise<Transfer> {
    const { hashlock, preimage } = swap
    if (preimage === null) {
      throw new RuleViolated(`swap ${swap.id}: no preimage to settle the hold with`)
    }
    if (!Preimage.opens(preimage, hashlock)) {
      throw new RuleViolated(`swap ${swap.id}: the preimage does not open the hashlock`)
    }
    try {
      await this.node.settleHold(preimage)
    } catch (error) {
      // A node can settle and still fail to say so: what it holds now is the answer.
      const held = await this.read(swap).catch(() => null)
      if (held?.status === HoldStatus.Settled) {
        return Transfer.final()
      }
      // With no expiry on record nothing can say when to stop trying.
      if (swap.from.refundOpensAt === null) {
        throw new SettleBlocked(Reason.of(ReasonCode.HoldExpiryUnknown))
      }
      throw error
    }
    return Transfer.final()
  }

  /** A node cannot promise to hand a held payment back: it fails back to its payer when its HTLC expires. */
  async refund(swap: Swap): Promise<Transfer> {
    throw new RuleViolated(`swap ${swap.id}: a held payment is not handed back, it expires`)
  }

  async closeDeposit(swap: Swap): Promise<void> {
    const hash = swap.hashlock
    const isUntouched = swap.from.state === LegState.Pending && swap.to.state === LegState.Pending
    if (!isUntouched || !this.node.cancelHold) {
      return
    }
    try {
      // A node cannot promise to hand a held payment back, so only an invoice nobody paid is cancelled.
      if ((await this.node.getHoldState(hash)).status === HoldStatus.Pending) {
        await this.node.cancelHold(hash)
      }
    } catch {
      return
    }
  }
}
