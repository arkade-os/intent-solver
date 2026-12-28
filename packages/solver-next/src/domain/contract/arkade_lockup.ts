import { Duration, Timestamp } from '../shared/time.js'
import { MIN_INVOICE_LIFE } from './timing.js'

export const MAX_LOCKUP_WAIT = Duration.minutes(15)

export interface ClientLockupSeen {
  /** Everything at the lockup address, spendable by a claim or not. */
  readonly heldSats: number
  readonly spendableSats: readonly number[]
}

export interface LockupRules {
  readonly amountSats: number
  readonly maxOutputs: number
  readonly quotedAt: Timestamp
  /** Null where the quote has no invoice to outlive. */
  readonly invoiceExpiresAt: Timestamp | null
  readonly maxWait: Duration
}

export const LockupStepKind = {
  Adopt: 'adopt',
  Wait: 'wait',
  Refuse: 'refuse',
} as const

export type LockupStep =
  | { readonly kind: typeof LockupStepKind.Adopt }
  | { readonly kind: typeof LockupStepKind.Wait }
  /** `heldSats` is what the client has to take back. Null when nothing is there. */
  | { readonly kind: typeof LockupStepKind.Refuse; readonly reason: string; readonly heldSats: number | null }

export const LockupRefusal = { ArrivedLate: 'lockup arrived after the funding deadline' } as const

/** The client's lockup on Arkade, by the terms it was quoted under. */
export class ArkadeLockup {
  private constructor(private readonly rules: LockupRules) {}

  static of(rules: LockupRules): ArkadeLockup {
    return new ArkadeLockup(rules)
  }

  /** The last moment the lockup may arrive. */
  get deadline(): Timestamp {
    const { quotedAt, invoiceExpiresAt, maxWait } = this.rules
    const waitEnds = quotedAt.plus(maxWait)
    if (invoiceExpiresAt === null) {
      return waitEnds
    }
    return Timestamp.earliest(waitEnds, invoiceExpiresAt.minus(MIN_INVOICE_LIFE))
  }

  step(seen: ClientLockupSeen, now: Timestamp): LockupStep {
    const { heldSats, spendableSats } = seen
    const { amountSats, maxOutputs } = this.rules
    const refuse = (reason: string): LockupStep => ({
      kind: LockupStepKind.Refuse,
      reason,
      heldSats: heldSats > 0 ? heldSats : null,
    })
    const claimable = spendableSats.reduce((sum, sats) => sum + sats, 0)

    const isOverfunded = claimable > amountSats
    const hasTooManyOutputs = claimable === amountSats && spendableSats.length > maxOutputs
    const isCoveredByUnclaimable = claimable < amountSats && heldSats >= amountSats
    if (isOverfunded) {
      return refuse(`overfunded lockup: ${claimable} > ${amountSats} sats`)
    }
    if (hasTooManyOutputs) {
      return refuse(`lockup funded in ${spendableSats.length} outputs, over ${maxOutputs}`)
    }
    if (isCoveredByUnclaimable) {
      return refuse(`lockup funded on an asset vtxo a claim cannot spend: ${heldSats} held, ${claimable} spendable`)
    }
    const isTooLate = now.isAtOrAfter(this.deadline)
    if (isTooLate) {
      return refuse(this.lateReason(claimable, now))
    }
    return claimable === amountSats ? { kind: LockupStepKind.Adopt } : { kind: LockupStepKind.Wait }
  }

  // These strings are what clients and logs already see.
  private lateReason(claimable: number, now: Timestamp): string {
    const { invoiceExpiresAt, amountSats } = this.rules
    if (invoiceExpiresAt !== null && now.isAtOrAfter(invoiceExpiresAt)) {
      return 'invoice expired before funding completed'
    }
    if (claimable >= amountSats) {
      return LockupRefusal.ArrivedLate
    }
    return claimable > 0 ? `lockup timeout with partial ${claimable} sats` : 'lockup timeout'
  }
}

/** True means the quote is unsafe: with the Arkade server gone, the client could refund before the refund we quoted. */
export const canClientRefundUnilaterally = (
  unilateralRefundDelay: Duration,
  refundOpensAt: Timestamp,
  quotedAt: Timestamp,
): boolean => quotedAt.plus(unilateralRefundDelay).isBefore(refundOpensAt)
