import type { ValueOf } from '../../domain/shared/brand.js'
import { RuleViolated } from '../../domain/shared/error.js'
import type { UnixSeconds } from '../../domain/shared/time.js'
import { Preimage, type Hashlock } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, Shown, type Observation } from '../../domain/swap/leg.js'
import {
  SECONDS_PER_BLOCK,
  SHORTEST_INVOICE_LIFE_LEFT,
  blocksThePaymentMayTake,
  routingFeeCapSats,
  tooSoonToBelieveNoRecord,
  type HtlcBlocks,
} from './lightning_send_rules.js'
import type { Swap } from '../../domain/swap/swap.js'
import {
  HoldStatus,
  PaymentResultStatus,
  SendHtlcStatus,
  type PayingNode,
  type PaymentResult,
} from '../../ports/lightning.js'
import type { ToLeg } from './leg.js'

export const SEND_INVOICE_EXPIRES_TOO_SOON = 'refused to pay: invoice_expires_too_soon'
export const SEND_PAYMENT_FAILED = 'lightning payment failed terminally'
export const SEND_PAYMENT_RETURNED = 'lightning payment returned by the backend'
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

export interface InvoiceToPay {
  readonly invoice: string
  readonly blocks: HtlcBlocks
  /** The routing fee the quote was priced with. Null where the quote kept none. */
  readonly quotedRoutingFeeSats: number | null
  /** The node the payment was started on, as far as that was kept. */
  readonly startedOn?: { readonly backend: string | null; readonly wallet: string | null }
}

const payment = (status: PaymentStatus, known: Partial<Payment> = {}): Payment => ({
  status,
  preimage: null,
  feePaidSats: null,
  noRecord: false,
  ...known,
})

const hashOf = (swap: Swap): Hashlock => {
  if (swap.hashlock === null) throw new RuleViolated(`swap ${swap.id}: a Lightning payment needs a hashlock`)
  return swap.hashlock
}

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
    private readonly invoices: { of(swap: Swap): Promise<InvoiceToPay> },
    private readonly backendName?: string,
  ) {}

  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    if (swap.to.state === LegState.Locking) return this.sent(swap, now)
    if (swap.to.state !== LegState.Pending) return { state: Shown.Unknown }
    return this.unsent(swap, now)
  }

  private async unsent(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const { validUntil } = swap.quote
    const lifeLeft = validUntil === null ? Infinity : validUntil - now
    if (lifeLeft > 0 && lifeLeft < SHORTEST_INVOICE_LIFE_LEFT) {
      return { state: Shown.Unusable, reason: SEND_INVOICE_EXPIRES_TOO_SOON }
    }
    // The shortest HTLC the invoice can be paid with, and the longest one a node that cannot cap the route may get.
    const { blocks } = await this.invoices.of(swap)
    const { finalHop, bestRouteHint, worstRouteHint, routeBudget, nodeCapsTheRoute } = blocks
    const hint = nodeCapsTheRoute ? bestRouteHint : worstRouteHint
    return {
      state: Shown.Pending,
      expiresAt: (now + (finalHop + hint + 1) * SECONDS_PER_BLOCK) as UnixSeconds,
      refundAloneAfter: nodeCapsTheRoute ? undefined : (finalHop + hint + routeBudget) * SECONDS_PER_BLOCK,
    }
  }

  private async sent(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const byHashAlone = swap.to.fact(FactKind.Funding) === null
    const node = byHashAlone ? await this.nodeAnswering(swap) : null
    if (node?.other)
      return { state: Shown.Unusable, reason: `refused to re-submit: ${node.other} — reconcile before retry` }
    const { status, preimage, noRecord } = await this.read(swap)
    if (status === PaymentStatus.Paid && preimage !== null) return { state: Shown.Claimed, preimage }
    if (node?.unconfirmed) {
      throw new RuleViolated(`swap ${swap.id}: not re-submitting: cannot read which Lightning node is answering`)
    }
    const justSent = tooSoonToBelieveNoRecord(swap.to.since, now)
    if (status === PaymentStatus.NotSent)
      return justSent ? { state: Shown.Unknown } : { state: Shown.Pending, nothingWentOut: true }
    // A node that cannot be asked by the hash is sent the payment again: the key makes that the same payment.
    if (byHashAlone && !this.node.getSendHtlcState) {
      const again = await this.unsent(swap, now)
      return again.state === Shown.Pending ? { ...again, mayResend: true } : again
    }
    if (status !== PaymentStatus.Failed) return { state: Shown.Unknown }
    if (noRecord && justSent) return { state: Shown.Unknown }
    return this.failed(swap)
  }

  // The invoice may be our own: then the payer is another client of ours, and our node could still collect on
  // this hash after the payment to it failed. Nothing is certain until our node says the invoice was never paid.
  private async failed(swap: Swap): Promise<Observation> {
    const stuck = (reason: string): Observation => ({ state: Shown.Unusable, reason })
    const neverLeft = (reason: string): Observation => ({ state: Shown.Unusable, reason, nothingWentOut: true })
    let own
    try {
      if (!this.node.getOwnInvoiceState) return stuck(SEND_OWN_INVOICE_NOT_ASKED)
      own = await this.node.getOwnInvoiceState(hashOf(swap))
    } catch {
      return stuck(SEND_OWN_INVOICE_NOT_ASKED)
    }
    if (own !== null) {
      const unpaid = own.status === HoldStatus.Pending || own.status === HoldStatus.Cancelled
      return unpaid ? neverLeft(SEND_OWN_INVOICE_NEVER_PAID) : stuck(SEND_OWN_NODE_MAY_COLLECT)
    }
    // Learned by the hash alone, production parks it for a person even with the client refunded.
    return swap.to.fact(FactKind.Funding) === null ? stuck(SEND_PAYMENT_RETURNED) : neverLeft(SEND_PAYMENT_FAILED)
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
    const hash = hashOf(swap)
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
        return payment(PaymentStatus.Paid, { preimage: this.verified(swap, htlc.preimage) })
      case SendHtlcStatus.Returned:
        return payment(PaymentStatus.Failed)
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  /** A throw does not mean nothing was sent: observe again. The HTLC is capped to end before the deposit does. */
  async fill(swap: Swap, now: UnixSeconds): Promise<Reference> {
    const deadline = swap.from.expiresAt
    if (deadline === null) throw new RuleViolated(`swap ${swap.id}: the deposit has no deadline to pay within`)
    const { invoice, blocks, quotedRoutingFeeSats } = await this.invoices.of(swap)
    const maxCltvBlocks = blocksThePaymentMayTake(blocks, deadline, now)
    const shortestRoute = blocks.finalHop + (blocks.nodeCapsTheRoute ? blocks.bestRouteHint : blocks.worstRouteHint)
    // `next` refuses such a fill in the same pass. Checked again here, so no caller can send an order no route fits.
    if (maxCltvBlocks <= shortestRoute) {
      throw new RuleViolated(`swap ${swap.id}: the deposit ends too soon for the payment's HTLC`)
    }
    const sent = await this.node.payInvoice({
      invoice,
      maxFeeSats: quotedRoutingFeeSats ?? routingFeeCapSats(Number(swap.to.amount.units)),
      maxCltvBlocks,
      // The key production already sends, so a payment started by today's code is not paid again.
      idempotencyKey: `swap-${hashOf(swap)}`,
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
          preimage: this.verified(swap, seen.preimage),
          feePaidSats: seen.feePaidSats ?? null,
        })
      case PaymentResultStatus.Pending:
        return payment(PaymentStatus.InFlight)
      case PaymentResultStatus.Failed:
        return payment(PaymentStatus.Failed, { noRecord: seen.evidence === 'no_record' })
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  // A preimage that does not open this swap's hashlock collects nothing: nothing may act on it.
  private verified(swap: Swap, revealed: string | undefined): Preimage | null {
    if (!revealed) return null
    const preimage = wellFormed(revealed)
    if (preimage === null || !Preimage.opens(preimage, hashOf(swap))) {
      throw new RuleViolated(`swap ${swap.id}: the node reported a preimage that does not open the hashlock`)
    }
    return preimage
  }
}
