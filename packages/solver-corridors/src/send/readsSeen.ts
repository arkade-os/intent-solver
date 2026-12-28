import type { FundedOutput } from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { SendReads } from '@arkade-os/solver-core/core/sendPlan.js'
import type { HoldState, PaymentResult, SendHtlcState } from '@arkade-os/solver-core/ports/lightning.js'

type Recorded = 'lockups' | 'refundDeadline' | 'coupledReceive' | 'failedReceive' | 'payDeadline' | 'approved'

/** What the planner read while deciding one tick, under the name of each read. A read it did not make is absent. */
export type SendReadsSeen = { [K in Recorded]?: Awaited<ReturnType<SendReads[K]>> } & {
  /** Every output at the lockup address, when a read fetched them. */
  available?: readonly FundedOutput[]
  /** With a decision to pay: whether the lockup was taken for this swap, or already belongs to another. */
  ownsLockup?: boolean
  /** Whether a claim of this lockup still works after its batch expires. */
  claimsOutlastTheBatch: boolean
}

/** Stands for an answer the node failed to give. */
export const THREW = 'threw'

/** What the node answered during one step of a row whose payment is started. A question not asked is absent. */
export interface SendStepSeen {
  /** Whether this node can be asked about a payment by its hash. */
  canAskByHash: boolean
  payment?: PaymentResult
  /** Null: the node holds nothing against the hash. */
  htlc?: SendHtlcState | null
  canAskOwnInvoice: boolean
  /** Which wallet answered when the step asked. Null: it could not be read. */
  wallet?: string | null
  claimsOutlastTheBatch: boolean
  /** The lockup as the step read it before sending the payment again. */
  available?: readonly FundedOutput[]
  refundDeadline?: number
  /** The step sent the payment again; where it left the row then depends on the node's answer. */
  resent?: boolean
  /** Null: the invoice is not this node's. */
  ownInvoice?: HoldState | null | typeof THREW
}

/** The same reads, each keeping a copy of its answer. Nothing is read that the planner does not ask for. */
export const recordingReads = (
  reads: SendReads,
): { reads: SendReads; seen: Omit<SendReadsSeen, 'claimsOutlastTheBatch'> } => {
  const seen: Omit<SendReadsSeen, 'claimsOutlastTheBatch'> = {}
  return {
    seen,
    reads: {
      ...reads,
      lockups: async () => (seen.lockups = await reads.lockups()),
      refundDeadline: async () => (seen.refundDeadline = await reads.refundDeadline()),
      coupledReceive: async () => (seen.coupledReceive = await reads.coupledReceive()),
      failedReceive: async () => (seen.failedReceive = await reads.failedReceive()),
      payDeadline: async (refundDeadline) => (seen.payDeadline = await reads.payDeadline(refundDeadline)),
      approved: async () => (seen.approved = await reads.approved()),
    },
  }
}
