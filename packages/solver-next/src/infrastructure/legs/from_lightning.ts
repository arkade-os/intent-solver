import { RuleViolated } from '../../domain/shared/error.js'
import { Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { LegState, Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { HoldStatus, type HoldInvoiceNode } from '../../ports/lightning.js'
import type { LegReader } from '../../ports/leg.js'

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
export class FromLightning implements LegReader {
  constructor(private readonly node: HoldInvoiceNode) {}

  async observe(swap: Swap): Promise<Observation> {
    // Once the fill starts the hold ends by our own settle, which the settle call confirms.
    const isFillStarted = swap.to.state !== LegState.Pending
    if (isFillStarted) {
      return Observation.unknown()
    }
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

  async settle(swap: Swap): Promise<void> {
    const { hashlock, preimage } = swap
    if (preimage === null) {
      throw new RuleViolated(`swap ${swap.id}: no preimage to settle the hold with`)
    }
    if (!Preimage.opens(preimage, hashlock)) {
      throw new RuleViolated(`swap ${swap.id}: the preimage does not open the hashlock`)
    }
    await this.node.settleHold(preimage)
  }

  // Cleanup only: a failure here is ignored so that it cannot stop the swap from ending.
  async cancelIfUnpaid(swap: Swap): Promise<void> {
    const hash = swap.hashlock
    if (swap.to.state !== LegState.Pending || !this.node.cancelHold) {
      return
    }
    try {
      if ((await this.node.getHoldState(hash)).status === HoldStatus.Pending) {
        await this.node.cancelHold(hash)
      }
    } catch {
      return
    }
  }
}
