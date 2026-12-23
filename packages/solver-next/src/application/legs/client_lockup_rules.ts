import type { UnixSeconds } from '../../domain/shared/time.js'
import { SHORTEST_INVOICE_LIFE_LEFT } from './lightning_send_rules.js'

const MINUTE = 60

export const LONGEST_WAIT_FOR_THE_LOCKUP = 15 * MINUTE

/** The lockup must be funded by this moment, and an invoice, where there is one, must still have life left. */
export const lockupDeadline = (
  quotedAt: number,
  invoiceExpiresAt: number | null,
  longestWait = LONGEST_WAIT_FOR_THE_LOCKUP,
): number =>
  invoiceExpiresAt === null
    ? quotedAt + longestWait
    : Math.min(quotedAt + longestWait, invoiceExpiresAt - SHORTEST_INVOICE_LIFE_LEFT)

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
  readonly longestWait: number
}

export const LockupDo = {
  Adopt: 'adopt',
  Wait: 'wait',
  Refuse: 'refuse',
} as const

export type LockupStep =
  | { readonly do: typeof LockupDo.Adopt }
  | { readonly do: typeof LockupDo.Wait }
  /** `heldSats` is what the client has to take back. Null when nothing is there. */
  | { readonly do: typeof LockupDo.Refuse; readonly reason: string; readonly heldSats: number | null }

export const LOCKUP_ARRIVED_LATE = 'lockup arrived after the funding deadline'

// The words are what clients and logs already see.
const whyTooLate = (rules: LockupRules, claimable: number, now: number): string => {
  if (rules.invoiceExpiresAt !== null && now >= rules.invoiceExpiresAt)
    return 'invoice expired before funding completed'
  if (claimable >= rules.amountSats) return LOCKUP_ARRIVED_LATE
  return claimable > 0 ? `lockup timeout with partial ${claimable} sats` : 'lockup timeout'
}

/** Only a lockup of exactly the amount is adopted. More than the amount is refused at once: it is never paid against. */
export const whatToDoWithTheLockup = (seen: ClientLockupSeen, rules: LockupRules, now: UnixSeconds): LockupStep => {
  const { heldSats, spendableSats } = seen
  const { amountSats, maxOutputs } = rules
  const refuse = (reason: string): LockupStep => ({
    do: LockupDo.Refuse,
    reason,
    heldSats: heldSats > 0 ? heldSats : null,
  })
  const claimable = spendableSats.reduce((sum, sats) => sum + sats, 0)

  if (claimable > amountSats) return refuse(`overfunded lockup: ${claimable} > ${amountSats} sats`)
  if (claimable === amountSats && spendableSats.length > maxOutputs) {
    return refuse(`lockup funded in ${spendableSats.length} outputs, over ${maxOutputs}`)
  }
  if (claimable < amountSats && heldSats >= amountSats) {
    return refuse(`lockup funded on an asset vtxo a claim cannot spend: ${heldSats} held, ${claimable} spendable`)
  }
  const tooLate = now >= lockupDeadline(rules.quotedAt, rules.invoiceExpiresAt, rules.longestWait)
  if (tooLate) return refuse(whyTooLate(rules, claimable, now))
  return claimable === amountSats ? { do: LockupDo.Adopt } : { do: LockupDo.Wait }
}

/** True is the problem: with the Arkade server gone, the client could refund before the refund we quoted. */
export const clientMayRefundAloneEarly = (
  secondsToRefundAlone: number,
  refundOpensAt: number,
  quotedAt: number,
): boolean => secondsToRefundAlone < refundOpensAt - quotedAt
