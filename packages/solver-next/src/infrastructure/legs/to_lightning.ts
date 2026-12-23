import type { ValueOf } from '../../domain/shared/brand.js'
import { RuleViolated } from '../../domain/shared/error.js'
import type { Seconds, UnixSeconds } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, ObservedState, type Observation } from '../../domain/swap/leg.js'
import {
  SECONDS_PER_BLOCK,
  SHORTEST_INVOICE_LIFE_LEFT,
  blocksThePaymentMayTake,
  routingFeeCapSats,
  tooSoonToBelieveNoRecord,
  type HtlcBlocks,
} from '../../domain/contract/lightning_send_rules.js'
import type { Swap } from '../../domain/swap/swap.js'
import {
  HoldStatus,
  PaymentResultStatus,
  SendHtlcStatus,
  PaymentEvidence,
  type PayingNode,
  type PaymentResult,
  type InvoicesToPay,
} from '../../ports/lightning.js'
import type { ToLeg } from '../../ports/leg.js'

export const SEND_INVOICE_EXPIRES_TOO_SOON = 'refused to pay: invoice_expires_too_soon'
export const SEND_PAYMENT_FAILED = 'lightning payment failed terminally'
export const SEND_OWN_INVOICE_NEVER_PAID = 'self-payment failed terminally; our own node says it was never paid'
export const SEND_OWN_NODE_MAY_COLLECT = `${SEND_PAYMENT_FAILED}; refund withheld — our own node may still collect against this hash`
export const SEND_OWN_INVOICE_NOT_ASKED = `${SEND_PAYMENT_FAILED}; the self-payment probe could not be asked`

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

export interface Payment {
  readonly status: PaymentStatus
  /** A paid payment can be without one for a while. Nothing can be collected until it is here. */
  readonly preimage: Preimage | null
  readonly feePaidSats: number | null
  /** The node says it failed because it never heard of it. Right after sending, wait before believing that. */
  readonly noRecord: boolean
}

const payment = (status: PaymentStatus, known: Partial<Payment> = {}): Payment => ({
  status,
  preimage: null,
  feePaidSats: null,
  noRecord: false,
  ...known,
})

const wellFormed = (revealed: string): Preimage | null => {
  try {
    return Preimage.of(revealed.toLowerCase())
  } catch {
    return null
  }
}

/** The `to` leg of a Lightning send: our node pays the client's invoice and learns the preimage. */
export class ToLightning implements ToLeg {
  constructor(
    private readonly node: PayingNode,
    private readonly invoices: InvoicesToPay,
    private readonly backendName?: string,
  ) {}

  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    if (swap.to.state === LegState.Locking) return this.sent(swap, now)
    if (swap.to.state !== LegState.Pending) return { state: ObservedState.Unknown }
    return this.unsent(swap, now)
  }

  private async unsent(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const { validUntil } = swap.quote
    const lifeLeft = validUntil === null ? Infinity : validUntil - now
    if (lifeLeft > 0 && lifeLeft < SHORTEST_INVOICE_LIFE_LEFT) {
      return { state: ObservedState.Unusable, reason: SEND_INVOICE_EXPIRES_TOO_SOON }
    }
    const { blocks } = await this.invoices.of(swap)
    const { finalHop, bestRouteHint, worstRouteHint, routeBudget, nodeCapsTheRoute } = blocks
    const hint = nodeCapsTheRoute ? bestRouteHint : worstRouteHint
    const shortestHtlcThatPaysTheInvoice = finalHop + hint + 1
    const longestHtlcAnUncappedRouteMayGet = finalHop + hint + routeBudget
    return {
      state: ObservedState.Pending,
      refundOpensAt: (now + shortestHtlcThatPaysTheInvoice * SECONDS_PER_BLOCK) as UnixSeconds,
      refundAloneAfter: nodeCapsTheRoute
        ? undefined
        : ((longestHtlcAnUncappedRouteMayGet * SECONDS_PER_BLOCK) as Seconds),
    }
  }

  private async sent(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const byHashAlone = swap.to.fact(FactKind.Funding) === null
    const node = byHashAlone ? await this.nodeAnswering(swap) : null
    if (node?.other)
      return { state: ObservedState.Unusable, reason: `refused to re-submit: ${node.other} — reconcile before retry` }
    const { status, preimage, noRecord } = await this.read(swap)
    if (status === PaymentStatus.Paid && preimage !== null) return { state: ObservedState.Claimed, preimage }
    if (node?.unconfirmed) {
      throw new RuleViolated(`swap ${swap.id}: not re-submitting: cannot read which Lightning node is answering`)
    }
    const justSent = tooSoonToBelieveNoRecord(swap.to.since, now)
    if (status === PaymentStatus.NotSent)
      return justSent ? { state: ObservedState.Unknown } : { state: ObservedState.Pending, nothingWentOut: true }
    // Sent again: the idempotency key makes that the same payment.
    const cannotBeAskedByTheHash = byHashAlone && !this.node.getSendHtlcState
    if (cannotBeAskedByTheHash) {
      const again = await this.unsent(swap, now)
      return again.state === ObservedState.Pending ? { ...again, mayResend: true } : again
    }
    if (status !== PaymentStatus.Failed) return { state: ObservedState.Unknown }
    if (noRecord && justSent) return { state: ObservedState.Unknown }
    return this.failed(swap)
  }

  // The invoice may be our own: then the payer is another client of ours, and our node could still collect on
  // this hash after the payment to it failed. Nothing is certain until our node says the invoice was never paid.
  private async failed(swap: Swap): Promise<Observation> {
    const stuck = (reason: string): Observation => ({ state: ObservedState.Unusable, reason })
    const neverLeft = (reason: string): Observation => ({ state: ObservedState.Unusable, reason, nothingWentOut: true })
    let own
    try {
      if (!this.node.getOwnInvoiceState) return stuck(SEND_OWN_INVOICE_NOT_ASKED)
      own = await this.node.getOwnInvoiceState(swap.hashlock)
    } catch {
      return stuck(SEND_OWN_INVOICE_NOT_ASKED)
    }
    if (own !== null) {
      const unpaid = own.status === HoldStatus.Pending || own.status === HoldStatus.Cancelled
      return unpaid ? neverLeft(SEND_OWN_INVOICE_NEVER_PAID) : stuck(SEND_OWN_NODE_MAY_COLLECT)
    }
    // The node's word is the same however it was asked, so a failure learned by the hash ends as a polled one does.
    return neverLeft(SEND_PAYMENT_FAILED)
  }

  // A payment committed on another node is invisible to this one, so asking by the hash proves nothing and
  // sending again would pay twice. A side that kept nothing cannot be compared and does not count as different.
  private async nodeAnswering(swap: Swap): Promise<{ other: string | null; unconfirmed: boolean }> {
    const { startedOn } = await this.invoices.of(swap)
    const wallet = await this.node.walletFingerprint?.().catch(() => undefined)
    const { backend = null, wallet: startedWallet = null } = startedOn ?? {}
    const differs =
      Boolean(backend && this.backendName && backend !== this.backendName) ||
      Boolean(startedWallet && wallet && startedWallet !== wallet)
    const other = differs
      ? `payment attempted on ${backend ?? '?'}/${startedWallet ?? '?'}, ` +
        `now on ${this.backendName ?? '?'}/${wallet ?? '?'}; a payment there is invisible here`
      : null
    return { other, unconfirmed: Boolean(startedWallet && !wallet) }
  }

  async read(swap: Swap): Promise<Payment> {
    const hash = swap.hashlock
    const id = swap.to.fact(FactKind.Funding)
    if (id !== null) return this.judged(swap, await this.node.getPayment(id))
    // A crash between paying and recording the id leaves only the hash to ask by.
    if (!this.node.getSendHtlcState) return payment(PaymentStatus.Unknown)
    const htlc = await this.node.getSendHtlcState(hash)
    switch (htlc?.status) {
      case undefined:
        return payment(PaymentStatus.NotSent)
      case SendHtlcStatus.Committed:
        return payment(PaymentStatus.InFlight)
      case SendHtlcStatus.Settled:
        return payment(PaymentStatus.Paid, { preimage: this.thatOpensOrThrow(swap, htlc.preimage) })
      case SendHtlcStatus.Returned:
        return payment(PaymentStatus.Failed)
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  async fill(swap: Swap, now: UnixSeconds): Promise<Reference> {
    const deadline = swap.from.refundOpensAt
    if (deadline === null) throw new RuleViolated(`swap ${swap.id}: the deposit has no deadline to pay within`)
    const { invoice, blocks, quotedRoutingFeeSats } = await this.invoices.of(swap)
    const maxCltvBlocks = blocksThePaymentMayTake(blocks, deadline, now)
    const shortestRoute = blocks.finalHop + (blocks.nodeCapsTheRoute ? blocks.bestRouteHint : blocks.worstRouteHint)
    // `nextStep` refuses such a fill in the same pass. Checked again here, so no caller can send an order no route fits.
    const noRouteFits = maxCltvBlocks <= shortestRoute
    if (noRouteFits) {
      throw new RuleViolated(`swap ${swap.id}: the deposit ends too soon for the payment's HTLC`)
    }
    const sent = await this.node.payInvoice({
      invoice,
      maxFeeSats: quotedRoutingFeeSats ?? routingFeeCapSats(Number(swap.to.amount.units)),
      maxCltvBlocks,
      // The key production already sends, so a payment started by today's code is not paid again.
      idempotencyKey: `swap-${swap.hashlock}`,
    })
    return Reference.of(sent.id)
  }

  /** A payment that fails comes back by itself: there is nothing to take back. */
  async refund(): Promise<null> {
    return null
  }

  private judged(swap: Swap, seen: PaymentResult): Payment {
    switch (seen.status) {
      case PaymentResultStatus.Succeeded:
        return payment(PaymentStatus.Paid, {
          preimage: this.thatOpensOrThrow(swap, seen.preimage),
          feePaidSats: seen.feePaidSats ?? null,
        })
      case PaymentResultStatus.Pending:
        return payment(PaymentStatus.InFlight)
      case PaymentResultStatus.Failed:
        return payment(PaymentStatus.Failed, { noRecord: seen.evidence === PaymentEvidence.NoRecord })
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  private thatOpensOrThrow(swap: Swap, revealed: string | undefined): Preimage | null {
    if (!revealed) return null
    const preimage = wellFormed(revealed)
    if (preimage === null || !Preimage.opens(preimage, swap.hashlock)) {
      throw new RuleViolated(`swap ${swap.id}: the node reported a preimage that does not open the hashlock`)
    }
    return preimage
  }
}
