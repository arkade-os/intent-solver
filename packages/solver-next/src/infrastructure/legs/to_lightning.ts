import type { ValueOf } from '../../domain/shared/brand.js'
import { FillBlocked, PreimageMismatch, RuleViolated } from '../../domain/shared/error.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, ObservedState, Observation, type FillTerms } from '../../domain/swap/leg.js'
import { MAX_ORPHANED_REGISTRATION, MIN_INVOICE_LIFE, blocksToDuration } from '../../domain/contract/timing.js'
import { LightningPayment, feeLimitSats, isWithinLookupGrace } from '../../domain/contract/lightning_payment.js'
import type { Swap } from '../../domain/swap/swap.js'
import {
  HoldStatus,
  PaymentResultStatus,
  SendHtlcStatus,
  PaymentEvidence,
  PaymentHashRegistered,
  PaymentNotStarted,
  type PayingNode,
  type PaymentResult,
  type InvoicesToPay,
} from '../../ports/lightning.js'
import type { ToLeg } from '../../ports/leg.js'

export const PaymentStatus = {
  /** Certain: the node holds nothing against the hash. */
  NotSent: 'not_sent',
  InFlight: 'in_flight',
  Paid: 'paid',
  /** Over, and nothing was delivered. */
  Failed: 'failed',
  /** No payment id is on record and the node cannot be asked by hash. */
  Unknown: 'unknown',
} as const

export type PaymentStatus = ValueOf<typeof PaymentStatus>

export interface PaymentSeen {
  readonly status: PaymentStatus
  /** A paid payment can be without one for a while. Nothing can be collected until it is here. */
  readonly preimage: Preimage | null
  readonly feePaidSats: number | null
  /** The node says it failed because it never heard of it. Right after sending, wait before believing that. */
  readonly hasNoRecord: boolean
}

const seenAs = (status: PaymentStatus, known: Partial<PaymentSeen> = {}): PaymentSeen => ({
  status,
  preimage: null,
  feePaidSats: null,
  hasNoRecord: false,
  ...known,
})

export const PaymentUnusable = {
  NoIdempotencyKey: 'paying state with no idempotency key',
  WrongPreimage: 'preimage does not match the payment hash',
  Failed: 'lightning payment failed terminally',
  OwnInvoiceUnpaid: 'self-payment failed terminally; our own node says it was never paid',
} as const

// The key production already sends, so a payment started by today's code is not paid again.
export const idempotencyKeyOf = (swap: Swap): string => `swap-${swap.hashlock}`

// The words of the send orchestrator: an operator finds such a row by them.
const orphanedRegistration = (error: Error): string =>
  `orphaned registration: ${error.message}, yet it reports no commitment for this hash — ` +
  'unpayable and unclearable by retrying. Read the wallet transfers before refunding or claiming.'

// As today: a node that answers with a wrong preimage is not asked again, a person looks at the payment.
const unusableOnMismatch = (error: unknown): Observation => {
  if (error instanceof PreimageMismatch) {
    return Observation.unusable(PaymentUnusable.WrongPreimage)
  }
  throw error
}

const parsePreimage = (revealed: string): Preimage | null => {
  try {
    return Preimage.of(revealed.toLowerCase())
  } catch {
    return null
  }
}

interface NodeIdentity {
  readonly backend: string | null
  readonly wallet: string | null
}

const isKnownToDiffer = (one: string | null, other: string | null): boolean => Boolean(one && other && one !== other)

const nameOf = ({ backend, wallet }: NodeIdentity): string => `${backend ?? '?'}/${wallet ?? '?'}`

/** The `to` leg of a Lightning send: our node pays the client's invoice and learns the preimage. */
export class ToLightning implements ToLeg {
  constructor(
    private readonly node: PayingNode,
    private readonly invoices: InvoicesToPay,
    private readonly backendName?: string,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    if (swap.to.state === LegState.Locking) {
      return this.observeSent(swap, now).catch(unusableOnMismatch)
    }
    if (swap.to.state !== LegState.Pending) {
      return Observation.unknown()
    }
    return this.observeUnsent(swap, now)
  }

  private async observeUnsent(swap: Swap, now: Timestamp): Promise<Observation> {
    const { validUntil } = swap.quote
    const isExpiringSoon =
      validUntil !== null && validUntil.isAfter(now) && now.until(validUntil).isShorterThan(MIN_INVOICE_LIFE)
    if (isExpiringSoon) {
      return Observation.unusable('refused to pay: invoice_expires_too_soon')
    }
    return Observation.pending(await this.fillTerms(swap, now))
  }

  private async fillTerms(swap: Swap, now: Timestamp): Promise<FillTerms> {
    const { blocks } = await this.invoices.of(swap)
    const payment = LightningPayment.of(blocks)
    return {
      refundOpensAt: now.plus(blocksToDuration(payment.minCltvDelta() + 1)),
      unilateralRefundAfter: blocks.enforcesRouteCltv ? null : blocksToDuration(payment.maxCltvDelta()),
    }
  }

  private async observeSent(swap: Swap, now: Timestamp): Promise<Observation> {
    const node = this.hasNoPaymentId(swap) ? await this.answeringNode(swap) : null
    if (node?.other) {
      return Observation.unusable(`refused to re-submit: ${node.other} — reconcile before retry`)
    }
    const seen = await this.read(swap)
    if (seen.status === PaymentStatus.Paid && seen.preimage !== null) {
      return Observation.claimed({ preimage: seen.preimage })
    }
    if (node?.isUnconfirmed) {
      throw new RuleViolated(`swap ${swap.id}: not re-submitting: cannot read which Lightning node is answering`)
    }
    return this.observeUnpaid(swap, now, seen)
  }

  private async observeUnpaid(swap: Swap, now: Timestamp, { status, hasNoRecord }: PaymentSeen): Promise<Observation> {
    const isWithinGrace = isWithinLookupGrace(swap.to.since, now)
    if (status === PaymentStatus.NotSent && isWithinGrace) {
      return (await this.hasNoKey(swap))
        ? Observation.unusable(PaymentUnusable.NoIdempotencyKey)
        : Observation.unknown()
    }
    const canOnlyResend = this.hasNoPaymentId(swap) && !this.node.getSendHtlcState
    if (status === PaymentStatus.NotSent || canOnlyResend) {
      return this.observeNeverSeen(swap, now, canOnlyResend)
    }
    if (status !== PaymentStatus.Failed) {
      return Observation.unknown()
    }
    if (hasNoRecord && isWithinGrace) {
      return Observation.unknown()
    }
    await this.assertAnsweredByPayingNode(swap)
    return this.observeFailed(swap)
  }

  // Thrown, not halted: a node that was the wrong one for a minute must not strand a payment in flight.
  private async assertAnsweredByPayingNode(swap: Swap): Promise<void> {
    const { other, isUnconfirmed } = await this.answeringNode(swap)
    if (other !== null || isUnconfirmed) {
      const why = other ?? 'cannot read which Lightning node is answering'
      throw new RuleViolated(`swap ${swap.id}: not believing that the payment failed: ${why}`)
    }
  }

  // Either way the payment is sent again, and never without the key that makes it the same payment.
  private async observeNeverSeen(swap: Swap, now: Timestamp, canOnlyResend: boolean): Promise<Observation> {
    const { idempotencyKey } = await this.invoices.of(swap)
    if (idempotencyKey === null) {
      return Observation.unusable(PaymentUnusable.NoIdempotencyKey)
    }
    // Sent again from where it stands, as today: an invoice about to lapse is the node's to turn down.
    if (!canOnlyResend) {
      return Observation.pendingNotSent(await this.fillTerms(swap, now))
    }
    const again = await this.observeUnsent(swap, now)
    return again.state === ObservedState.Pending ? Observation.pendingResendable(again) : again
  }

  // Never waited on: a row without its key was not written by a send of ours, so no answer is on its way.
  private async hasNoKey(swap: Swap): Promise<boolean> {
    return (await this.invoices.of(swap)).idempotencyKey === null
  }

  private hasNoPaymentId(swap: Swap): boolean {
    return swap.to.fact(FactKind.Funding) === null
  }

  // The invoice may be our own: then the payer is another client of ours, and our node could still collect on
  // this hash after the payment to it failed. Nothing is certain until our node says the invoice was never paid.
  private async observeFailed(swap: Swap): Promise<Observation> {
    const notAsked = Observation.unusable(
      'lightning payment failed terminally; the self-payment probe could not be asked',
    )
    let own
    try {
      if (!this.node.getOwnInvoiceState) {
        return notAsked
      }
      own = await this.node.getOwnInvoiceState(swap.hashlock)
    } catch {
      return notAsked
    }
    if (own !== null) {
      const isUnpaid = own.status === HoldStatus.Pending || own.status === HoldStatus.Cancelled
      return isUnpaid
        ? Observation.unusableNotSent(PaymentUnusable.OwnInvoiceUnpaid)
        : Observation.unusable(
            'lightning payment failed terminally; refund withheld — our own node may still collect against this hash',
          )
    }
    // A failure learned by the hash is handled like one learned by polling the payment id.
    return Observation.unusableNotSent(PaymentUnusable.Failed)
  }

  // A payment committed on another node is invisible to this one, so asking by the hash proves nothing and
  // sending again would pay twice. A side that kept nothing cannot be compared and does not count as different.
  private async answeringNode(swap: Swap): Promise<{ other: string | null; isUnconfirmed: boolean }> {
    const { startedOn } = await this.invoices.of(swap)
    const wallet = await this.node.walletFingerprint?.().catch(() => undefined)
    const started: NodeIdentity = { backend: startedOn?.backend ?? null, wallet: startedOn?.wallet ?? null }
    const answering: NodeIdentity = { backend: this.backendName ?? null, wallet: wallet ?? null }
    const isDifferent =
      isKnownToDiffer(started.backend, answering.backend) || isKnownToDiffer(started.wallet, answering.wallet)
    const other = isDifferent
      ? `payment attempted on ${nameOf(started)}, now on ${nameOf(answering)}; a payment there is invisible here`
      : null
    return { other, isUnconfirmed: Boolean(started.wallet && !answering.wallet) }
  }

  async read(swap: Swap): Promise<PaymentSeen> {
    const hash = swap.hashlock
    const id = swap.to.fact(FactKind.Funding)
    if (id !== null) {
      return this.toPayment(swap, await this.node.getPayment(id))
    }
    // A crash between paying and recording the id leaves only the hash to ask by.
    if (!this.node.getSendHtlcState) {
      return seenAs(PaymentStatus.Unknown)
    }
    const htlc = await this.node.getSendHtlcState(hash)
    switch (htlc?.status) {
      case undefined:
        return seenAs(PaymentStatus.NotSent)
      case SendHtlcStatus.Committed:
        return seenAs(PaymentStatus.InFlight)
      case SendHtlcStatus.Settled:
        return seenAs(PaymentStatus.Paid, { preimage: this.verifiedPreimage(swap, htlc.preimage) })
      case SendHtlcStatus.Returned:
        return seenAs(PaymentStatus.Failed)
      default:
        return seenAs(PaymentStatus.Unknown)
    }
  }

  /** A payment is one call to the node: nothing goes on record ahead of it. */
  async prepareFill(): Promise<boolean> {
    return false
  }

  /** As today: a refused swap is not looked up on this rail again. */
  async hasUnrecordedFill(): Promise<boolean> {
    return false
  }

  async fill(swap: Swap, now: Timestamp): Promise<Reference | null> {
    const deadline = swap.from.refundOpensAt
    if (deadline === null) {
      throw new RuleViolated(`swap ${swap.id}: the deposit has no deadline to pay within`)
    }
    const { invoice, blocks, quotedRoutingFeeSats } = await this.invoices.of(swap)
    const payment = LightningPayment.of(blocks)
    const maxCltvBlocks = payment.cltvLimit(deadline, now)
    const minRoute = payment.minCltvDelta()
    // `nextStep` refuses such a fill in the same pass. Checked again here, so no caller can send an order no route fits.
    const hasNoRoute = maxCltvBlocks <= minRoute
    if (hasNoRoute) {
      throw new RuleViolated(`swap ${swap.id}: the deposit ends too soon for the payment's HTLC`)
    }
    const order = {
      invoice,
      maxFeeSats: quotedRoutingFeeSats ?? feeLimitSats(Number(swap.to.amount.units)),
      maxCltvBlocks,
      idempotencyKey: idempotencyKeyOf(swap),
    }
    try {
      return Reference.of((await this.node.payInvoice(order)).id)
    } catch (error) {
      if (error instanceof PaymentNotStarted) {
        return null
      }
      throw this.isOrphanedRegistration(swap, now, error) ? new FillBlocked(orphanedRegistration(error)) : error
    }
  }

  // The node refuses the hash yet holds nothing for it. Counted from the start of the fill, which is on record,
  // so a restart does not start the count again. A node that cannot be asked by hash has contradicted nothing.
  private isOrphanedRegistration(swap: Swap, now: Timestamp, error: unknown): error is PaymentHashRegistered {
    const isBlocked = error instanceof PaymentHashRegistered && this.node.getSendHtlcState !== undefined
    return isBlocked && now.since(swap.to.since).isAtLeast(MAX_ORPHANED_REGISTRATION)
  }

  /** A failed Lightning payment returns to us without a refund transaction. */
  async refund(): Promise<null> {
    return null
  }

  private toPayment(swap: Swap, seen: PaymentResult): PaymentSeen {
    switch (seen.status) {
      case PaymentResultStatus.Succeeded:
        return seenAs(PaymentStatus.Paid, {
          preimage: this.verifiedPreimage(swap, seen.preimage),
          feePaidSats: seen.feePaidSats ?? null,
        })
      case PaymentResultStatus.Pending:
        return seenAs(PaymentStatus.InFlight)
      case PaymentResultStatus.Failed:
        return seenAs(PaymentStatus.Failed, { hasNoRecord: seen.evidence === PaymentEvidence.NoRecord })
      default:
        return seenAs(PaymentStatus.Unknown)
    }
  }

  private verifiedPreimage(swap: Swap, revealed: string | undefined): Preimage | null {
    if (!revealed) {
      return null
    }
    const preimage = parsePreimage(revealed)
    if (preimage === null || !Preimage.opens(preimage, swap.hashlock)) {
      throw new PreimageMismatch(`swap ${swap.id}: the node reported a preimage that does not open the hashlock`)
    }
    return preimage
  }
}
