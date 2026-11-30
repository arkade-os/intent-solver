import bolt11 from 'light-bolt11-decoder'
import {
  createHodlInvoice,
  getHeight,
  getInvoice,
  getPayment,
  settleHodlInvoice,
  subscribeToPayViaRequest,
  type AuthenticatedLnd,
  type GetInvoiceResult,
  type GetPaymentResult,
} from 'lightning'
import { DomainError } from '../../domain/error.js'
import type { Time } from '../../domain/intent.js'
import type { RailId } from '../../domain/value.js'
import type { Rail } from '../../ports/rail.js'
import type { Contract, ContractTerms, Leg, Observation } from '../../domain/solution/leg.js'
import type { Link } from '../../domain/solution/link.js'
import type { Solution } from '../../domain/solution/solution.js'

export interface LightningSettings {
  readonly id: string
  /** Most we pay in routing fees for one payout, in sats. */
  readonly maxFee: number
  /**
   * Seconds a block takes, at the fastest and the slowest we plan for. Heights become times against us both ways:
   * a hold's deadline and an invoice's CLTV assume the fastest blocks, a payout's timeout cap the slowest.
   */
  readonly blockSeconds: { readonly fastest: number; readonly slowest: number }
}

const now = (): Time => Math.floor(Date.now() / 1000)

/** Held: the earliest held HTLC's timeout is when the payer gets it back. */
export const holdObservation = (
  invoice: Pick<GetInvoiceResult, 'is_canceled' | 'is_confirmed' | 'is_held' | 'payments'>,
  height: number,
  at: Time,
  fastestBlockSeconds: number,
): Observation => {
  if (invoice.is_canceled) return { state: 'returned' }
  if (invoice.is_confirmed) return { state: 'released' }
  const held = invoice.payments.filter((htlc) => htlc.is_held)
  if (!invoice.is_held || held.length === 0) return { state: 'absent' }
  const timeout = Math.min(...held.map((htlc) => htlc.timeout))
  const units = held.reduce((sum, htlc) => sum + BigInt(htlc.tokens), 0n)
  return { state: 'locked', units, deadline: at + (timeout - height) * fastestBlockSeconds }
}

export const paymentObservation = (
  payment: Pick<GetPaymentResult, 'is_confirmed' | 'is_failed' | 'payment'>,
): Observation => {
  if (payment.is_confirmed) return { state: 'released', secret: payment.payment!.secret }
  return payment.is_failed ? { state: 'returned' } : { state: 'locked' }
}

const hashOf = (link: Link): string => {
  if (link.kind !== 'hashlock') throw new DomainError('invalid', 'an invoice is bound by a hash')
  return link.hash
}

const field = (invoice: string, name: string): unknown => {
  try {
    return (bolt11.decode(invoice).sections.find((section) => section.name === name) as { value?: unknown })?.value
  } catch {
    return undefined
  }
}

// `lightning` rejects with `[code, reason, details]` tuples, not Errors.
const reason = (error: unknown): unknown => (Array.isArray(error) ? error[1] : undefined)

/** An in leg is a hold invoice of ours for the link's hash; an out leg pays the payee's invoice for the same hash. */
export class LightningRail implements Rail {
  readonly id: RailId

  constructor(
    private readonly settings: LightningSettings,
    private readonly lnd: AuthenticatedLnd,
  ) {
    this.id = settings.id
  }

  async contract(terms: ContractTerms, link: Link): Promise<Contract> {
    const hash = hashOf(link)
    const tokens = Number(terms.value.units)
    if (terms.direction === 'out') {
      const invoice = terms.payee?.invoice ?? ''
      if (field(invoice, 'payment_hash') !== hash || field(invoice, 'amount') !== `${terms.value.units * 1000n}`) {
        throw new DomainError('invalid', `leg ${terms.id}: the payee's invoice is not for the hash and the amount`)
      }
      return { definition: 'bolt11', arguments: { invoice } }
    }
    const cltv =
      terms.deadline === null
        ? {}
        : { cltv_delta: Math.ceil((terms.deadline - now()) / this.settings.blockSeconds.fastest) }
    const request = await createHodlInvoice({ lnd: this.lnd, id: hash, tokens, ...cltv }).then(
      ({ request }) => request,
      // Written before, by a quote that did not end in a save: take that one if it is for the same amount.
      async (error) => {
        const minted = await getInvoice({ lnd: this.lnd, id: hash }).catch(() => Promise.reject(error))
        if (minted.tokens !== tokens || minted.request === undefined) throw error
        return minted.request
      },
    )
    return { definition: 'bolt11', arguments: { invoice: request } }
  }

  async observe(leg: Leg, solution: Solution): Promise<Observation> {
    const id = hashOf(solution.link)
    if (leg.direction === 'in') {
      const [invoice, { current_block_height }] = await Promise.all([
        getInvoice({ lnd: this.lnd, id }),
        getHeight({ lnd: this.lnd }),
      ])
      return holdObservation(invoice, current_block_height, now(), this.settings.blockSeconds.fastest)
    }
    return getPayment({ lnd: this.lnd, id }).then(paymentObservation, (error) => {
      if (reason(error) === 'SentPaymentNotFound') return { state: 'absent' }
      throw error
    })
  }

  /** Returns once the payment is in flight: its outcome is for `observe`. */
  async open(leg: Leg, solution: Solution): Promise<string> {
    const id = hashOf(solution.link)
    if (leg.deadline === null) throw new DomainError('invalid', `leg ${leg.id}: a payout needs a deadline`)
    const { current_block_height } = await getHeight({ lnd: this.lnd })
    const sub = subscribeToPayViaRequest({
      lnd: this.lnd,
      request: leg.contract!.arguments.invoice!,
      max_fee: this.settings.maxFee,
      // Slow blocks must not hold our payment past the leg's deadline.
      max_timeout_height:
        current_block_height + Math.floor((leg.deadline - now()) / this.settings.blockSeconds.slowest),
    })
    return new Promise((resolve, reject) => {
      for (const event of ['paying', 'confirmed', 'failed']) sub.on(event, () => resolve(id))
      sub.on('error', reject)
    })
  }

  async collect(leg: Leg, solution: Solution): Promise<string> {
    const id = hashOf(solution.link)
    if (solution.secret === null) throw new DomainError('rule', `leg ${leg.id}: no secret to settle with`)
    await settleHodlInvoice({ lnd: this.lnd, secret: solution.secret }).catch(async (error) => {
      if (!(await getInvoice({ lnd: this.lnd, id })).is_confirmed) throw error
    })
    return id
  }

  /** An unclaimed payment fails back to us by itself. */
  async reclaim(_leg: Leg, solution: Solution): Promise<string> {
    return hashOf(solution.link)
  }
}
