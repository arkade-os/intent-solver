import type { FundedOutput } from '@arkade-os/solver-arkade/arkade/wallet.js'
import type { OnchainSendReads } from '@arkade-os/solver-core/core/onchainSendPlan.js'

type Recorded =
  | 'now'
  | 'providerKeyCurrent'
  | 'lockups'
  | 'approved'
  | 'lockupHeld'
  | 'payoutOutputs'
  | 'spend'
  | 'fundingOutcome'
  | 'refundOutcome'

/** What the planner read while deciding one tick, under the name of each read. A read it did not make is absent. */
export type OnchainSendReadsSeen = { [K in Recorded]?: Awaited<ReturnType<OnchainSendReads[K]>> } & {
  canCosignRefund?: boolean
  /** Every output at the lockup address, when a read fetched them. */
  available?: readonly FundedOutput[]
  /** With a decision to fund: whether the lockup was taken for this swap, or already belongs to another. */
  ownsLockup?: boolean
}

/** The same reads, each keeping a copy of its answer. Nothing is read that the planner does not ask for. */
export const recordingOnchainReads = (
  reads: OnchainSendReads,
): { reads: OnchainSendReads; seen: Omit<OnchainSendReadsSeen, 'available' | 'ownsLockup'> } => {
  const seen: Omit<OnchainSendReadsSeen, 'available' | 'ownsLockup'> = {}
  return {
    seen,
    reads: {
      ...reads,
      get canCosignRefund() {
        return reads.canCosignRefund ? (seen.canCosignRefund = true) : false
      },
      now: () => (seen.now = reads.now()),
      providerKeyCurrent: () => (seen.providerKeyCurrent = reads.providerKeyCurrent()),
      lockups: async () => (seen.lockups = await reads.lockups()),
      approved: async () => (seen.approved = await reads.approved()),
      lockupHeld: async () => (seen.lockupHeld = await reads.lockupHeld()),
      payoutOutputs: async () => (seen.payoutOutputs = await reads.payoutOutputs()),
      spend: async () => (seen.spend = await reads.spend()),
      fundingOutcome: async () => (seen.fundingOutcome = await reads.fundingOutcome()),
      refundOutcome: async () => (seen.refundOutcome = await reads.refundOutcome()),
    },
  }
}
