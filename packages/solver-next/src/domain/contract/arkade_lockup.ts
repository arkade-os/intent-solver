import { Duration, Timestamp } from '../shared/time.js'
import { MIN_INVOICE_LIFE } from './timing.js'

export const MAX_LOCKUP_WAIT = Duration.minutes(15)

export const lockupDeadline = (
  quotedAt: Timestamp,
  invoiceExpiresAt: Timestamp | null,
  maxWait: Duration = MAX_LOCKUP_WAIT,
): Timestamp => {
  const waitEnds = quotedAt.plus(maxWait)
  if (invoiceExpiresAt === null) return waitEnds
  return Timestamp.earliest(waitEnds, invoiceExpiresAt.minus(MIN_INVOICE_LIFE))
}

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

// The words are what clients and logs already see.
const lateReason = (rules: LockupRules, claimable: number, now: Timestamp): string => {
  if (rules.invoiceExpiresAt !== null && now.isAtOrAfter(rules.invoiceExpiresAt))
    return 'invoice expired before funding completed'
  if (claimable >= rules.amountSats) return LockupRefusal.ArrivedLate
  return claimable > 0 ? `lockup timeout with partial ${claimable} sats` : 'lockup timeout'
}

export const lockupStep = (seen: ClientLockupSeen, rules: LockupRules, now: Timestamp): LockupStep => {
  const { heldSats, spendableSats } = seen
  const { amountSats, maxOutputs } = rules
  const refuse = (reason: string): LockupStep => ({
    kind: LockupStepKind.Refuse,
    reason,
    heldSats: heldSats > 0 ? heldSats : null,
  })
  const claimable = spendableSats.reduce((sum, sats) => sum + sats, 0)

  const isOverfunded = claimable > amountSats
  const hasTooManyOutputs = claimable === amountSats && spendableSats.length > maxOutputs
  const isCoveredByUnclaimable = claimable < amountSats && heldSats >= amountSats
  if (isOverfunded) return refuse(`overfunded lockup: ${claimable} > ${amountSats} sats`)
  if (hasTooManyOutputs) {
    return refuse(`lockup funded in ${spendableSats.length} outputs, over ${maxOutputs}`)
  }
  if (isCoveredByUnclaimable) {
    return refuse(`lockup funded on an asset vtxo a claim cannot spend: ${heldSats} held, ${claimable} spendable`)
  }
  const isTooLate = now.isAtOrAfter(lockupDeadline(rules.quotedAt, rules.invoiceExpiresAt, rules.maxWait))
  if (isTooLate) return refuse(lateReason(rules, claimable, now))
  return claimable === amountSats ? { kind: LockupStepKind.Adopt } : { kind: LockupStepKind.Wait }
}

/** True is the problem: with the Arkade server gone, the client could refund before the refund we quoted. */
export const canClientRefundUnilaterally = (
  unilateralRefundDelay: Duration,
  refundOpensAt: Timestamp,
  quotedAt: Timestamp,
): boolean => unilateralRefundDelay.isShorterThan(refundOpensAt.since(quotedAt))
