import { LIGHTNING_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { NO_GATES, RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import type { SendAction } from '@arkade-os/solver-core/core/sendPlan.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { decodeInvoice } from '@arkade-os/solver-core/invoice/decode.js'
import type { SendSwapRow } from '@arkade-os/solver-corridors/db/swaps.js'
import { THREW, type SendReadsSeen, type SendStepSeen } from '@arkade-os/solver-corridors/send/readsSeen.js'
import { Cover, FromArkadeLockupReader } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { ToLightningPayment } from '@arkade-os/solver-next/infrastructure/legs/to_lightning_payment.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'
import { Duration, Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { StepKind } from '@arkade-os/solver-next/domain/swap/next_step.js'
import { LightningReceiveRowState } from '@arkade-os/solver-next/infrastructure/db/lightning_receive_row.js'
import {
  LightningSendRowState,
  swapFromLightningSendRow,
} from '@arkade-os/solver-next/infrastructure/db/lightning_send_row.js'
import {
  lightningSendStep,
  type LightningSendStep,
} from '@arkade-os/solver-next/infrastructure/db/lightning_send_step.js'
import type { Swap } from '@arkade-os/solver-next/domain/swap/swap.js'
import type { ClientLockupContract } from '@arkade-os/solver-next/ports/arkade.js'
import type { PayingNode } from '@arkade-os/solver-next/ports/lightning.js'
import { clientLockupOutput, holdState } from './shadowReads.js'
import { shadowReport } from './shadowReport.js'

export interface SendShadowDeps {
  readonly providerPubkey: () => string
  readonly ln: { readonly routeCltvBudgetBlocks: number; readonly enforcesRouteCltv: boolean }
  readonly backendName?: string
  readonly hintDenylist: ReadonlySet<string>
  readonly lockupTimeout: number
  readonly maxLockupOutputs: number
  readonly now: () => number
  readonly log: (line: string) => void
  /** Differences and failures, once each: they reach a person. */
  readonly alert: (line: string) => void
}

const readOnly = async (): Promise<never> => {
  throw new Error('the shadow only reads')
}

const notRead = (what: string) => (): never => {
  throw new Error(`today's planner did not read ${what}`)
}

const contractOf = (row: SendSwapRow): ClientLockupContract => ({
  id: SwapId.of(row.id),
  outputScript: OutputScript.of(row.pkScript),
  amountSats: row.amountSats,
  lockedSats: row.lockupValue,
  adopted: row.lockupOutpoints === null ? null : JSON.parse(row.lockupOutpoints),
  quotedAt: Timestamp.ofUnixSeconds(row.createdAt),
  quotedRefundOpensAt: Timestamp.ofUnixSecondsOrNull(row.quotedRefundDeadline),
  refundLocktime: row.refundLocktime,
  refundWithoutReceiverDelay: row.refundWithoutReceiverDelay,
})

// A payment between two of our own clients, and everything after the payment is started, is not compared yet.
const NOT_COMPARED: readonly SendAction['do'][] = ['collect', 'refuse_coupled', 'hand_over']

/** Where a step leaves a row whose payment is started, in words both sides can be put in. */
const After = {
  InFlight: 'in_flight',
  Resent: 'resent',
  Claiming: LightningSendRowState.Claiming,
  Stuck: LightningSendRowState.Stuck,
  Refused: LightningSendRowState.Refused,
} as const
const REFUND_DID_NOT_LAND = 'the refund did not land'
const RETURNED_BY_HASH = 'lightning payment returned by the backend'
// The table tells a payment the node has not failed (`paid`) from one not yet asked about (`paying`); a swap does not.
const afterPayment = ({ state, failureReason }: SendSwapRow, seen: SendStepSeen): string => {
  // Where a resent payment left the row is the node's answer to the send, not a decision.
  if (seen.resent) return After.Resent
  if (state === LightningSendRowState.Paying || state === LightningSendRowState.Paid) return After.InFlight
  if (state === LightningSendRowState.Claimed) return After.Claiming
  // The step chose to refuse and give the lockup back; the row is parked only because that send did not land.
  const notOurInvoice = state === LightningSendRowState.Stuck && seen.ownInvoice === null
  const refusedButNotRefunded = notOurInvoice && failureReason?.includes(REFUND_DID_NOT_LAND)
  // Deliberate difference: today's code parks a payment the node returned when it was found by its hash.
  const returnedByHash = notOurInvoice && failureReason === RETURNED_BY_HASH
  return refusedButNotRefunded || returnedByHash ? After.Refused : state
}

const notCompared = (row: SendSwapRow, old: SendAction, seen: SendReadsSeen): boolean => {
  if (NOT_COMPARED.includes(old.do) || seen.coupledReceive) return true
  const failed = seen.failedReceive
  return Boolean(
    failed &&
    failed.state === LightningReceiveRowState.Refused &&
    failed.invoice.toLowerCase() === row.invoice.toLowerCase(),
  )
}

/**
 * Asks the new model what it would do with a `swap` row and logs where that differs from what today's
 * planner decided. It answers the new model only from what today's planner read on this tick, and reads
 * nothing itself. It holds no way to pay, claim, refund or write.
 */
export const createLightningSendShadow = (deps: SendShadowDeps) => {
  const report = shadowReport('send_shadow', deps.log, deps.alert)

  const read = (row: SendSwapRow) => {
    const invoice = decodeInvoice(row.invoice, deps.hintDenylist)
    return {
      swap: swapFromLightningSendRow({ ...row, invoiceSats: invoice.amountSats }),
      toPay: {
        of: async () => ({
          invoice: row.invoice,
          quotedRoutingFeeSats: row.quotedRoutingFeeSats,
          idempotencyKey: row.idempotencyKey,
          startedOn: { backend: row.paymentBackend, wallet: row.paymentWallet },
          blocks: {
            finalCltvDelta: invoice.minFinalCltvBlocks,
            maxRouteHintCltvDelta: invoice.worstRouteHintCltvBlocks,
            minRouteHintCltvDelta: invoice.bestRouteHintCltvBlocks,
            routeCltvBudget: deps.ln.routeCltvBudgetBlocks,
            enforcesRouteCltv: deps.ln.enforcesRouteCltv,
          },
        }),
      },
    }
  }

  const lockup = (row: SendSwapRow, seen: Partial<SendReadsSeen>) =>
    new FromArkadeLockupReader(
      { contract: async () => contractOf(row) },
      {
        available: async () => (seen.available ?? notRead('the lockup')()).map(clientLockupOutput),
        isClaimKeyCurrent: () => row.receiverPubkey === deps.providerPubkey(),
        canClaimExpiredBatch: () => seen.claimsOutlastTheBatch ?? notRead('the batch')(),
        refundOpensAt: async () => Timestamp.ofUnixSeconds(seen.refundDeadline ?? notRead('the refund deadline')()),
        unilateralRefundDelay: () => Duration.seconds(rawDelaySeconds(row.refundWithoutReceiverDelay)),
      },
      {
        maxLockupOutputs: deps.maxLockupOutputs,
        maxLockupWait: Duration.seconds(deps.lockupTimeout),
        isExpiryRequired: true,
        cover: Cover.AllOutputs,
        neededUntil: null,
      },
    )

  // Deliberate difference: a row holding the preimage that opens its hash is claimed by the new model in a
  // state where today's code still pays, polls or refuses. Only a hand edit leaves such a row.
  const claimsOnItsPreimage = (row: SendSwapRow): boolean =>
    row.preimage !== null && row.state !== LightningSendRowState.Claiming && read(row).swap.preimage !== null

  const ourStep = async (row: SendSwapRow, seen: SendReadsSeen): Promise<LightningSendStep> => {
    const { swap, toPay } = read(row)
    const legs = {
      from: lockup(row, seen),
      to: new ToLightningPayment(
        {
          payInvoice: readOnly,
          getPayment: readOnly,
          getSendHtlcState: readOnly,
          walletFingerprint: readOnly,
          getOwnInvoiceState: readOnly,
        },
        toPay,
      ),
    }
    // Asking for approval and taking the lockup are actions. A gate today's code never reached is let
    // through, so a fill it did not get to shows as a difference.
    const gates = { isApproved: async () => seen.approved ?? true, takeDeposit: async () => seen.ownsLockup ?? true }
    return lightningSendStep(
      swap,
      await new RouteLegs(LIGHTNING_SEND, legs, gates).decide(swap, Timestamp.ofUnixSeconds(deps.now())),
    )
  }

  // Today these states decide and send in one step. The new model records what it sees in one pass and
  // decides in the next, so it is run until it has nothing more to record.
  const stateAfter = async (row: SendSwapRow, seen: SendStepSeen): Promise<string> => {
    const { swap: before, toPay } = read(row)
    const node: PayingNode = {
      payInvoice: readOnly,
      getPayment: async () => seen.payment ?? notRead('the payment')(),
      getSendHtlcState: async () =>
        seen.canAskByHash && seen.htlc !== undefined ? seen.htlc : notRead('the payment by its hash')(),
      walletFingerprint: async () => (typeof seen.wallet === 'string' ? seen.wallet : notRead('the wallet')()),
      getOwnInvoiceState: async () => {
        if (seen.ownInvoice === THREW) throw new Error('the node could not be asked about its own invoice')
        if (!seen.canAskOwnInvoice || seen.ownInvoice === undefined) return notRead('our own invoice')()
        return seen.ownInvoice && holdState(seen.ownInvoice)
      },
    }
    const legs = { from: lockup(row, seen), to: new ToLightningPayment(node, toPay, deps.backendName) }
    let swap: Swap = before
    for (let pass = 0; pass < 3; pass++) {
      const decision = await new RouteLegs(LIGHTNING_SEND, legs, NO_GATES).decide(
        swap,
        Timestamp.ofUnixSeconds(deps.now()),
      )
      if (decision.swap.outcome !== null) return decision.swap.outcome
      if (decision.step.kind === StepKind.Settle) return After.Claiming
      if (decision.step.kind === StepKind.Fill) return After.Resent
      if (decision.step.kind === StepKind.Halt) return After.Stuck
      if (decision.step.kind === StepKind.Refuse) return After.Refused
      if (decision.swap === swap) break
      swap = decision.swap
    }
    return After.InFlight
  }

  return {
    counts: report.counts,

    /** Never throws: a shadow that fails is counted, and today's code goes on as if it were not there. */
    async compare(row: SendSwapRow, old: SendAction, seen: SendReadsSeen): Promise<void> {
      try {
        if (notCompared(row, old, seen)) return report.skipped()
        if (claimsOnItsPreimage(row)) return report.onPurpose()
        const next = await ourStep(row, seen)
        const lockupValue = 'lockupValue' in old ? old.lockupValue : undefined
        const sameValue = lockupValue === next.lockupValue
        const reason = 'reason' in old ? old.reason : undefined
        report.compared(
          row,
          { kind: old.do, reason },
          sameValue ? next : { ...next, kind: `${next.kind} (other lockup value)` },
        )
      } catch (error) {
        report.failed(row, error)
      }
    },

    /** The same for one step of a row whose payment is started: where the step left the row, against where the model would. */
    async compareStep(before: SendSwapRow, after: SendSwapRow, seen: SendStepSeen): Promise<void> {
      try {
        // No writer leaves a `paying` row without its key; only a hand edit does, and a swap has no such state.
        if (before.state === LightningSendRowState.Paying && before.idempotencyKey === null) return report.skipped()
        if (claimsOnItsPreimage(before)) return report.onPurpose()
        const next = await stateAfter(before, seen)
        report.compared(before, { kind: afterPayment(after, seen) }, { kind: next }, after.failureReason)
      } catch (error) {
        report.failed(before, error)
      }
    },
  }
}
