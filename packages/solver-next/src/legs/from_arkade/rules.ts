import { Seconds, UnixSeconds } from '../../domain/shared/time.js'
import { SHORTEST_INVOICE_LIFE_LEFT } from '../shared/timing.js'

const MINUTE = 60

export const LONGEST_WAIT_FOR_THE_LOCKUP = Seconds.of(15 * MINUTE)

export const lockupDeadline = (
  quotedAt: UnixSeconds,
  invoiceExpiresAt: UnixSeconds | null,
  longestWait: Seconds = LONGEST_WAIT_FOR_THE_LOCKUP,
): UnixSeconds => {
  const waitedOut = UnixSeconds.after(quotedAt, longestWait)
  if (invoiceExpiresAt === null) return waitedOut
  return UnixSeconds.earliest(waitedOut, UnixSeconds.before(invoiceExpiresAt, SHORTEST_INVOICE_LIFE_LEFT))
}

export interface ClientLockupSeen {
  /** Everything at the lockup address, spendable by a claim or not. */
  readonly heldSats: number
  readonly spendableSats: readonly number[]
}

export interface LockupRules {
  readonly amountSats: number
  readonly maxOutputs: number
  readonly quotedAt: UnixSeconds
  /** Null where the quote has no invoice to outlive. */
  readonly invoiceExpiresAt: UnixSeconds | null
  readonly longestWait: Seconds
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

export const LOCKUP_ARRIVED_LATE = 'lockup arrived after the funding deadline'

// The words are what clients and logs already see.
const whyTooLate = (rules: LockupRules, claimable: number, now: UnixSeconds): string => {
  if (rules.invoiceExpiresAt !== null && now >= rules.invoiceExpiresAt)
    return 'invoice expired before funding completed'
  if (claimable >= rules.amountSats) return LOCKUP_ARRIVED_LATE
  return claimable > 0 ? `lockup timeout with partial ${claimable} sats` : 'lockup timeout'
}

export const whatToDoWithTheLockup = (seen: ClientLockupSeen, rules: LockupRules, now: UnixSeconds): LockupStep => {
  const { heldSats, spendableSats } = seen
  const { amountSats, maxOutputs } = rules
  const refuse = (reason: string): LockupStep => ({
    kind: LockupStepKind.Refuse,
    reason,
    heldSats: heldSats > 0 ? heldSats : null,
  })
  const claimable = spendableSats.reduce((sum, sats) => sum + sats, 0)

  const overfunded = claimable > amountSats
  const inTooManyOutputs = claimable === amountSats && spendableSats.length > maxOutputs
  const coveredOnlyByWhatAClaimCannotSpend = claimable < amountSats && heldSats >= amountSats
  if (overfunded) return refuse(`overfunded lockup: ${claimable} > ${amountSats} sats`)
  if (inTooManyOutputs) {
    return refuse(`lockup funded in ${spendableSats.length} outputs, over ${maxOutputs}`)
  }
  if (coveredOnlyByWhatAClaimCannotSpend) {
    return refuse(`lockup funded on an asset vtxo a claim cannot spend: ${heldSats} held, ${claimable} spendable`)
  }
  const tooLate = now >= lockupDeadline(rules.quotedAt, rules.invoiceExpiresAt, rules.longestWait)
  if (tooLate) return refuse(whyTooLate(rules, claimable, now))
  return claimable === amountSats ? { kind: LockupStepKind.Adopt } : { kind: LockupStepKind.Wait }
}

/** True is the problem: with the Arkade server gone, the client could refund before the refund we quoted. */
export const clientMayRefundAloneEarly = (
  secondsToRefundAlone: Seconds,
  refundOpensAt: UnixSeconds,
  quotedAt: UnixSeconds,
): boolean => secondsToRefundAlone < refundOpensAt - quotedAt
